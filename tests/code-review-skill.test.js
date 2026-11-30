import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/paths.js";
import { loadUnit, resolveGraph } from "../src/folders.js";
import {
  ReviewValidationError,
  assertReviewReady,
  deriveGrade,
  deriveVerdict,
  filesMissingFromWalkthrough,
  priorityCounts,
  readChangedFiles,
  renderReview,
  run,
  validateReview,
} from "../skills/code-review/scripts/review-report.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);

function artifact(overrides = {}) {
  return {
    schema_version: 2,
    target: { repository: "https://example.test/owner/repo.git", pr_number: 42, base_sha: SHA_A, head_sha: SHA_B, mode: "full" },
    walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: ["src/store.js"] }],
    axes: Object.fromEntries([
      "spec",
      "correctness",
      "concurrency",
      "security",
      "data",
      "frontend",
      "testing",
      "standards",
    ].map((axis) => [axis, { status: "checked", evidence: `${axis} was inspected` }])),
    confidence: { quality: 90, evidence: 90 },
    findings: [],
    verification: [{ command: "node --test", status: "passed", result: "12 tests passed" }],
    limitations: [],
    completion: { review_complete: true, required_checks: "passed", unresolved_threads: 0 },
    ...overrides,
  };
}

function gitContext(overrides = {}) {
  return {
    current_head: SHA_B,
    remote_pr_head: SHA_B,
    repository: "https://example.test/owner/repo.git",
    base_exists: true,
    base_is_ancestor: true,
    base_matches_merge_base: true,
    previous_head_exists: true,
    previous_head_is_ancestor: true,
    pr_state: "open",
    worktree_clean: true,
    merge_commit: SHA_A,
    merge_commit_is_ancestor: true,
    live_checks_passed: true,
    ...overrides,
  };
}

function finding(overrides = {}) {
  return {
    id: "P1-001",
    priority: "P1",
    confidence: 94,
    axis: "correctness",
    title: "Retry duplicates a committed write",
    file: "src/store.js",
    line: 73,
    body: "When the response is lost after commit, the retry uses a new key and duplicates the write. Preserve the original key.",
    evidence: ["A focused test reproduces the lost-response ordering"],
    ...overrides,
  };
}

function withFinding(review, item) {
  return {
    ...review,
    findings: [item],
    axes: {
      ...review.axes,
      [item.axis]: { status: "finding", evidence: item.id },
    },
  };
}

test("bundled code-review skill resolves its progressive disclosure files", () => {
  const folder = join(ROOT, "skills", "code-review");
  const unit = loadUnit(folder);
  assert.deepEqual(unit.meta.details, ["workflow.md", "findings-contract.md", "review-axes.md"]);
  assert.doesNotThrow(() => resolveGraph(folder, { allowedRoots: [join(ROOT, "skills")] }));
});

test("PR-review playbook binds the graded code-review contract", () => {
  const folder = join(ROOT, "playbooks", "pr-review");
  const unit = loadUnit(folder);
  assert.equal(unit.meta.description, unit.meta.config.description);
  assert.deepEqual(unit.meta.uses, ["../../skills/code-review"]);
  const graph = resolveGraph(folder, { allowedRoots: [join(ROOT, "playbooks"), join(ROOT, "skills")] });
  assert.ok(graph.some((entry) => entry.meta.name === "code-review"));
});

test("clean, well-evidenced review passes", () => {
  const review = artifact();
  assert.equal(validateReview(review), review);
  assert.equal(deriveVerdict(review), "PASS");
  assert.equal(assertReviewReady(review, gitContext()).ready, true);
});

test("readiness verifies an already-merged PR against GitHub and the live base branch", () => {
  const reviewPath = join(mkdtempSync(join(tmpdir(), "dirf-merged-review-")), "review.json");
  writeFileSync(reviewPath, JSON.stringify(artifact()));
  const outputByCommand = new Map([
    ["ls-remote --exit-code origin refs/pull/42/head", `${SHA_B}\trefs/pull/42/head`],
    ["ls-remote origin refs/pull/42/merge", ""],
    ["rev-parse HEAD", SHA_B],
    ["ls-remote origin refs/heads/main", `${SHA_C}\trefs/tags/refs/heads/main\n${SHA_D}\trefs/heads/main`],
    [`rev-list --parents -n 1 ${SHA_C}`, `${SHA_C} ${SHA_A} ${SHA_B}`],
    [`merge-base ${SHA_A} ${SHA_B}`, SHA_A],
    ["remote get-url origin", "https://example.test/owner/repo.git"],
  ]);
  const succeeds = new Set([
    `cat-file -e ${SHA_C}^{commit}`,
    `cat-file -e ${SHA_D}^{commit}`,
    `cat-file -e ${SHA_A}^{commit}`,
    `merge-base --is-ancestor ${SHA_A} ${SHA_A}`,
    `merge-base --is-ancestor ${SHA_A} ${SHA_B}`,
    `merge-base --is-ancestor ${SHA_C} ${SHA_D}`,
    "check-ref-format refs/heads/main",
  ]);
  const mergedPr = {
    state: "MERGED",
    mergedAt: "2026-09-02T20:15:23Z",
    headRefOid: SHA_B,
    baseRefOid: SHA_A,
    baseRefName: "main",
    mergeCommit: { oid: SHA_C },
  };
  let liveStateCalls = 0;
  const io = {
    gitOutput: (args) => {
      const command = args.join(" ");
      if (!outputByCommand.has(command)) throw new Error(`Unexpected git command: ${command}`);
      return outputByCommand.get(command);
    },
    gitSucceeds: (args) => succeeds.has(args.join(" ")),
    gitRun: () => {
      throw new Error("all required commits should already exist in this fixture");
    },
    pullRequest: () => mergedPr,
    liveGithubState: () => {
      liveStateCalls += 1;
      throw new Error("live checks must not run on the merged path");
    },
  };
  assert.match(
    run(["ready", reviewPath], io),
    new RegExp(`Verified: the review matches merged PR #42 at ${SHA_B.slice(0, 12)} with merge commit ${SHA_C.slice(0, 12)}`),
  );
  assert.equal(liveStateCalls, 0, "merged-PR verification must not consult live check runs");

  const advancedBase = "e".repeat(40);
  const advancedIo = {
    ...io,
    gitOutput: (args) => {
      const command = args.join(" ");
      if (command === `rev-list --parents -n 1 ${SHA_C}`) return `${SHA_C} ${advancedBase} ${SHA_B}`;
      if (command === `merge-base ${advancedBase} ${SHA_B}`) return SHA_A;
      return io.gitOutput(args);
    },
    gitSucceeds: (args) => args.join(" ") === `merge-base --is-ancestor ${SHA_A} ${advancedBase}` || io.gitSucceeds(args),
  };
  assert.match(run(["ready", reviewPath], advancedIo), /Verified: the review matches merged PR/);
  assert.throws(
    () => run(["ready", reviewPath], { ...advancedIo, gitSucceeds: io.gitSucceeds }),
    /reported pull-request base is not an ancestor/i,
  );
  assert.throws(
    () => run(["ready", reviewPath], {
      ...advancedIo,
      gitOutput: (args) => args.join(" ") === `merge-base ${advancedBase} ${SHA_B}` ? advancedBase : advancedIo.gitOutput(args),
    }),
    /review base/i,
  );

  assert.throws(
    () => run(["ready", reviewPath], {
      ...io,
      pullRequest: () => ({ ...mergedPr, state: "CLOSED", mergedAt: null }),
    }),
    /does not report it as merged/i,
  );

  assert.throws(
    () => run(["ready", reviewPath], {
      ...io,
      gitOutput: (args) => {
        const command = args.join(" ");
        if (command === "ls-remote origin refs/heads/main") return "";
        return io.gitOutput(args);
      },
    }),
    /could not read the merged pull request's live base branch/i,
  );

  assert.throws(
    () => run(["ready", reviewPath], {
      ...io,
      pullRequest: () => ({ ...mergedPr, headRefOid: SHA_D }),
    }),
    /could not validate GitHub's merged pull-request metadata/i,
  );

  assert.throws(
    () => run(["ready", reviewPath], {
      ...io,
      gitOutput: (args) => {
        const command = args.join(" ");
        if (command === `rev-list --parents -n 1 ${SHA_C}`) return `${SHA_C} ${SHA_A}`;
        return io.gitOutput(args);
      },
    }),
    /against its reported base and head/i,
  );

  const wrongParents = new Map(outputByCommand);
  wrongParents.set(`rev-list --parents -n 1 ${SHA_C}`, `${SHA_C} ${SHA_A} ${SHA_D}`);
  assert.throws(
    () => run(["ready", reviewPath], {
      ...io,
      gitOutput: (args) => wrongParents.get(args.join(" ")) ?? io.gitOutput(args),
    }),
    /against its reported base and head/i,
  );

  const unreachable = new Set(succeeds);
  unreachable.delete(`merge-base --is-ancestor ${SHA_C} ${SHA_D}`);
  assert.throws(
    () => run(["ready", reviewPath], {
      ...io,
      gitSucceeds: (args) => unreachable.has(args.join(" ")),
    }),
    /not present on the live base branch/i,
  );
});

test("readiness fails when issues remain or the checkout differs from the reviewed commit", () => {
  assert.throws(
    () => assertReviewReady(withFinding(artifact(), finding({ id: "P2-001", priority: "P2" })), gitContext()),
    /1 review issue remains/i,
  );
  assert.throws(
    () => assertReviewReady(artifact(), gitContext({ current_head: "c".repeat(40) })),
    /checkout commit differs/i,
  );
  assert.throws(
    () => assertReviewReady(artifact({ completion: { review_complete: true, required_checks: "pending", unresolved_threads: 0 } }), gitContext()),
    /checks have not all passed/i,
  );
});

test("readiness preserves legacy dirty checkout, mergeability and stale base gates", () => {
  for (const worktree_clean of [false, undefined]) {
    assert.throws(() => assertReviewReady(artifact(), gitContext({ worktree_clean })), /uncommitted files|clean state/);
  }
  for (const merge_commit of ["", undefined, "unknown"]) {
    assert.throws(() => assertReviewReady(artifact(), gitContext({ merge_commit })), /live merge commit/);
  }
  assert.throws(() => assertReviewReady(artifact(), gitContext({ merge_commit_is_ancestor: false })), /live merge commit/);
  assert.throws(() => assertReviewReady(artifact(), gitContext({ base_matches_merge_base: false })), /review base/);
});

test("open PR readiness reads worktree state and rejects missing or stale merge refs", () => {
  const reviewPath = join(mkdtempSync(join(tmpdir(), "dirf-open-review-")), "review.json");
  writeFileSync(reviewPath, JSON.stringify(artifact()));
  const outputs = new Map([
    ["ls-remote --exit-code origin refs/pull/42/head", `${SHA_B}\trefs/pull/42/head`],
    ["ls-remote origin refs/pull/42/merge", `${SHA_C}\trefs/pull/42/merge`],
    ["rev-parse HEAD", SHA_B],
    [`rev-list --parents -n 1 ${SHA_C}`, `${SHA_C} ${SHA_A} ${SHA_B}`],
    [`merge-base ${SHA_A} ${SHA_B}`, SHA_A],
    ["remote get-url origin", artifact().target.repository],
    ["status --porcelain --untracked-files=all", ""],
    [`diff --name-only -z ${SHA_A}...${SHA_B}`, "src/store.js\0"],
  ]);
  const io = {
    gitOutput: (args) => {
      const command = args.join(" ");
      assert.ok(outputs.has(command), `unexpected git command: ${command}`);
      return outputs.get(command);
    },
    gitSucceeds: () => true,
    pullRequest: () => ({ state: "OPEN" }),
    liveGithubState: () => ({ live_checks_passed: true, live_unresolved_threads: 0 }),
  };
  assert.match(run(["ready", reviewPath], io), /^Ready:/);
  for (const status of [" M src/store.js", "M  src/store.js", "?? scratch.txt", "UU src/store.js"]) {
    outputs.set("status --porcelain --untracked-files=all", status);
    assert.throws(() => run(["ready", reviewPath], io), /uncommitted files/);
  }
  outputs.set("status --porcelain --untracked-files=all", "");
  outputs.set(`merge-base ${SHA_A} ${SHA_B}`, SHA_D);
  assert.throws(() => run(["ready", reviewPath], io), /review base/);
  outputs.set(`merge-base ${SHA_A} ${SHA_B}`, SHA_A);
  outputs.set(`rev-list --parents -n 1 ${SHA_C}`, `${SHA_C} ${SHA_A} ${SHA_D}`);
  assert.throws(() => run(["ready", reviewPath], io), /head against its live merge commit/);
  outputs.set("ls-remote origin refs/pull/42/merge", "");
  assert.throws(() => run(["ready", reviewPath], io), /no live merge ref/);
});

test("open PR readiness requires every changed file in the walkthrough", () => {
  assert.equal(assertReviewReady(artifact(), gitContext({ changed_files: ["src/store.js"] })).ready, true);
  assert.throws(
    () => assertReviewReady(artifact(), gitContext({ changed_files: ["src/store.js", "tests/store.test.js"] })),
    /1 changed file is not in the review walkthrough: tests\/store\.test\.js\./,
  );
  const many = ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js", "g.js"];
  assert.throws(
    () => assertReviewReady(artifact(), gitContext({ changed_files: ["src/store.js", ...many] })),
    /7 changed files are not in the review walkthrough: a\.js, b\.js, c\.js, d\.js, e\.js and 2 more\./,
  );
  // A walkthrough path written with Windows separators names the same file.
  const windowsPaths = artifact({ walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: ["src\\store.js"] }] });
  assert.equal(assertReviewReady(windowsPaths, gitContext({ changed_files: ["src/store.js"] })).ready, true);
  // A walkthrough path written with a leading ./ names the same file too.
  const dotSlashPaths = artifact({ walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: ["./src/store.js"] }] });
  assert.equal(assertReviewReady(dotSlashPaths, gitContext({ changed_files: ["src/store.js"] })).ready, true);
  // Git could not list the files: that is not proof of coverage.
  assert.throws(() => assertReviewReady(artifact(), gitContext({ changed_files: null })), /could not read the files changed/i);
  // A merged PR keeps its historical proof.
  assert.doesNotThrow(() => assertReviewReady(artifact(), gitContext({
    pr_state: "merged", merge_commit: SHA_C, changed_files: ["src/store.js", "README.md"],
  })));
});

test("a changed file whose name contains a backslash is covered by either spelling", () => {
  // On a POSIX checkout a name may contain a literal backslash, and Git's -z
  // list reports it verbatim. The walkthrough may name it that way.
  const rawName = artifact({ walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: ["a\\b.js"] }] });
  assert.equal(assertReviewReady(rawName, gitContext({ changed_files: ["a\\b.js"] })).ready, true);
  // The normalized spelling names the same file while it stays unambiguous.
  const slashName = artifact({ walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: ["a/b.js"] }] });
  assert.equal(assertReviewReady(slashName, gitContext({ changed_files: ["a\\b.js"] })).ready, true);
  // The Windows-separator leniency for ordinary paths is unchanged.
  const windowsPaths = artifact({ walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: ["src\\store.js"] }] });
  assert.equal(assertReviewReady(windowsPaths, gitContext({ changed_files: ["src/store.js"] })).ready, true);
});

test("distinct changed files that collide under normalization refuse coverage", () => {
  // `a/b.js` and `a\b.js` are two files on a POSIX checkout. Normalization
  // cannot tell them apart, so one walkthrough entry would silently cover
  // both — the check refuses instead, even when the walkthrough lists both
  // spellings.
  const colliding = ["a/b.js", "a\\b.js"];
  const namingBoth = artifact({ walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: colliding }] });
  assert.throws(
    () => assertReviewReady(namingBoth, gitContext({ changed_files: colliding })),
    /Two changed files normalize to the same path \(a\/b\.js\): a\/b\.js and a\\b\.js\./,
  );
  // The matcher refuses the same way and names the remediation.
  assert.throws(() => filesMissingFromWalkthrough(namingBoth, colliding), /Rename one of the files\./);
});

test("dirf review ready reads the changed files from Git and names a file the walkthrough leaves out", () => {
  const reviewPath = join(mkdtempSync(join(tmpdir(), "dirf-coverage-review-")), "review.json");
  writeFileSync(reviewPath, JSON.stringify(artifact()));
  const outputs = new Map([
    ["ls-remote --exit-code origin refs/pull/42/head", `${SHA_B}\trefs/pull/42/head`],
    ["ls-remote origin refs/pull/42/merge", `${SHA_C}\trefs/pull/42/merge`],
    ["rev-parse HEAD", SHA_B],
    [`rev-list --parents -n 1 ${SHA_C}`, `${SHA_C} ${SHA_A} ${SHA_B}`],
    [`merge-base ${SHA_A} ${SHA_B}`, SHA_A],
    ["remote get-url origin", artifact().target.repository],
    ["status --porcelain --untracked-files=all", ""],
    [`diff --name-only -z ${SHA_A}...${SHA_B}`, "README.md\0src/store.js\0"],
  ]);
  const io = {
    gitOutput: (args) => {
      const command = args.join(" ");
      if (!outputs.has(command)) throw new Error(`unexpected git command: ${command}`);
      return outputs.get(command);
    },
    gitSucceeds: () => true,
    pullRequest: () => ({ state: "OPEN" }),
    liveGithubState: () => ({ live_checks_passed: true, live_unresolved_threads: 0 }),
  };
  assert.throws(() => run(["ready", reviewPath], io), /1 changed file is not in the review walkthrough: README\.md\./);
  outputs.set(`diff --name-only -z ${SHA_A}...${SHA_B}`, "src/store.js\0");
  assert.match(run(["ready", reviewPath], io), /^Ready:/);
  outputs.delete(`diff --name-only -z ${SHA_A}...${SHA_B}`);
  assert.throws(() => run(["ready", reviewPath], io), /could not read the files changed/i);
});

test("dirf review ready keeps a leading space in the first changed path", () => {
  const reviewPath = join(mkdtempSync(join(tmpdir(), "dirf-coverage-space-")), "review.json");
  writeFileSync(reviewPath, JSON.stringify(artifact({
    walkthrough: [{ area: "persistence", summary: "Changes the write boundary", files: [" notes.md", "src/store.js"] }],
  })));
  const outputs = new Map([
    ["ls-remote --exit-code origin refs/pull/42/head", `${SHA_B}\trefs/pull/42/head`],
    ["ls-remote origin refs/pull/42/merge", `${SHA_C}\trefs/pull/42/merge`],
    ["rev-parse HEAD", SHA_B],
    [`rev-list --parents -n 1 ${SHA_C}`, `${SHA_C} ${SHA_A} ${SHA_B}`],
    [`merge-base ${SHA_A} ${SHA_B}`, SHA_A],
    ["remote get-url origin", artifact().target.repository],
    ["status --porcelain --untracked-files=all", ""],
    [`diff --name-only -z ${SHA_A}...${SHA_B}`, " notes.md\0src/store.js\0"],
  ]);
  // Trims the way the real Git reader does unless the caller asks it not to.
  const io = {
    gitOutput: (args, { trim = true } = {}) => {
      const command = args.join(" ");
      if (!outputs.has(command)) throw new Error(`unexpected git command: ${command}`);
      return trim ? outputs.get(command).trim() : outputs.get(command);
    },
    gitSucceeds: () => true,
    pullRequest: () => ({ state: "OPEN" }),
    liveGithubState: () => ({ live_checks_passed: true, live_unresolved_threads: 0 }),
  };
  assert.match(run(["ready", reviewPath], io), /^Ready:/);
});

test("readChangedFiles reads Git's NUL-separated list without trimming a path", () => {
  const repo = mkdtempSync(join(tmpdir(), "dirf-changed-files-"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  for (const name of [" lead.md", "b.js", "ü dir.js"]) writeFileSync(join(repo, name), "x\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "head");
  const head = git("rev-parse", "HEAD");
  assert.deepEqual(readChangedFiles(base, head, { cwd: repo }), [" lead.md", "b.js", "ü dir.js"]);
  assert.throws(() => readChangedFiles(base, "0".repeat(40), { cwd: repo }));
});

test("readiness rejects the wrong repository, invalid base, stale live PR, and failed verification", () => {
  assert.throws(() => assertReviewReady(artifact(), gitContext({ live_checks_passed: undefined })), /Live pull-request checks/);
  assert.throws(() => assertReviewReady(artifact(), gitContext({ live_checks_passed: undefined,
    pr_state: "merged", merge_commit: undefined, merge_commit_is_ancestor: false })), /Live pull-request checks|merged pull-request commit/);
  assert.doesNotThrow(() => assertReviewReady(artifact(), gitContext({ live_checks_passed: undefined,
    pr_state: "merged", merge_commit: "c".repeat(40), merge_commit_is_ancestor: true })));
  assert.throws(() => assertReviewReady(artifact(), gitContext({ repository: "https://example.test/other/repo.git" })), /different repository/i);
  assert.throws(() => assertReviewReady(artifact(), gitContext({ base_exists: false })), /review base/i);
  assert.throws(() => assertReviewReady(artifact(), gitContext({ base_matches_merge_base: false })), /review base/i);
  assert.throws(() => assertReviewReady(artifact(), gitContext({ remote_pr_head: "c".repeat(40) })), /commit changed/i);
  assert.throws(
    () => assertReviewReady(artifact({ verification: [{ command: "npm test", status: "failed", result: "12 tests failed" }] }), gitContext()),
    /checks have not all passed/i,
  );
  const incremental = artifact({
    target: { ...artifact().target, mode: "incremental", previous_head_sha: "c".repeat(40) },
  });
  assert.throws(
    () => assertReviewReady(incremental, gitContext()),
    /requires a full review/i,
  );
});

test("P0 and P1 findings fail while lower priorities are conditional", () => {
  assert.equal(deriveVerdict(withFinding(artifact(), finding())), "FAIL");
  assert.equal(deriveVerdict(withFinding(artifact(), finding({ id: "P2-001", priority: "P2" }))), "CONDITIONAL");
  assert.equal(deriveVerdict(withFinding(artifact(), finding({ id: "P3-001", priority: "P3" }))), "CONDITIONAL");
});

test("grades every review and exposes all four priority counts", () => {
  assert.equal(deriveGrade(artifact()), "A");
  assert.equal(deriveGrade(artifact({ confidence: { quality: 85, evidence: 80 } })), "B");
  assert.equal(deriveGrade(withFinding(artifact(), finding({ id: "P3-001", priority: "P3" }))), "C");
  assert.equal(deriveGrade(withFinding(artifact(), finding({ id: "P2-001", priority: "P2" }))), "D");
  assert.equal(deriveGrade(withFinding(artifact(), finding())), "F");
  assert.equal(deriveGrade(artifact({ verification: [{ command: "npm test", status: "failed", result: "failed" }] })), "C");
  assert.deepEqual(priorityCounts(withFinding(artifact(), finding({ id: "P2-001", priority: "P2" }))), {
    P0: 0, P1: 0, P2: 1, P3: 0,
  });
});

test("insufficient clean-review evidence cannot pass", () => {
  assert.equal(deriveVerdict(artifact({ confidence: { quality: 90, evidence: 79 } })), "CONDITIONAL");
  assert.equal(deriveVerdict(artifact({ confidence: { quality: 84, evidence: 90 } })), "CONDITIONAL");
  assert.equal(deriveVerdict(artifact({ limitations: ["Database verification was unavailable"] })), "CONDITIONAL");
});

test("completion and structured verification status are required", () => {
  assert.throws(
    () => validateReview(artifact({ completion: undefined })),
    /completion must be an object/i,
  );
  assert.throws(
    () => validateReview(artifact({ verification: [{ command: "npm test", result: "passed" }] })),
    /verification\[0\].*status/i,
  );
});

test("historical schema version 1 reviews remain readable but cannot authorize merge", () => {
  const legacy = artifact({
    schema_version: 1,
    target: { repository: "owner/repo", base_sha: SHA_A, head_sha: SHA_B, mode: "full" },
    verification: [{ command: "npm test", result: "passed" }],
    completion: undefined,
  });
  assert.doesNotThrow(() => validateReview(legacy));
  const rendered = renderReview(legacy);
  assert.match(rendered, /\*\*Gate:\*\* NOT APPLICABLE — historical report/);
  assert.match(rendered, /\*\*Grade:\*\* NOT APPLICABLE/);
  assert.match(rendered, /\*\*Definition of done:\*\* NOT APPLICABLE/);
  assert.doesNotMatch(rendered, /\*\*Definition of done:\*\* MET/);
  assert.throws(() => assertReviewReady(legacy, gitContext()), /schema version 2/i);
});

test("schema version 2 requires the documented canonical repository URL", () => {
  assert.doesNotThrow(() => validateReview(artifact({
    target: { ...artifact().target, repository: "https://github.com/owner/repository.git" },
  })));
  assert.throws(
    () => validateReview(artifact({ target: { ...artifact().target, repository: "owner/repository" } })),
    /canonical repository URL/i,
  );
});

test("validator rejects low-confidence and absolute-path comments", () => {
  const item = finding({ confidence: 79, file: "C:\\repo\\src\\store.js" });
  const review = withFinding(artifact(), item);
  assert.throws(
    () => validateReview(review),
    (error) => error instanceof ReviewValidationError
      && error.errors.some((message) => message.includes("confidence"))
      && error.errors.some((message) => message.includes("repository-relative")),
  );
});

test("renderer emits ordered, confidence-scored findings and an exact-head marker", () => {
  const review = artifact();
  const findings = [
    finding({ id: "P2-002", priority: "P2", confidence: 88, title: "Second finding", line: 90 }),
    finding(),
  ];
  review.findings = findings;
  review.axes.correctness = { status: "finding", evidence: findings.map(({ id }) => id).join(", ") };
  const rendered = renderReview(review);
  assert.match(rendered, /\*\*Gate:\*\* FAIL/);
  assert.match(rendered, /\*\*Grade:\*\* F/);
  assert.match(rendered, /\*\*Priority count:\*\* P0 0 · P1 1 · P2 1 · P3 0/);
  assert.match(rendered, /\*\*Definition of done:\*\* NOT MET/);
  assert.ok(rendered.indexOf("[P1]") < rendered.indexOf("[P2]"));
  assert.match(rendered, /94% confidence/);
  assert.match(rendered, new RegExp(`<!-- dirf-review:v2;head=${SHA_B};mode=full -->`));
});

test("clean render clearly marks the zero-finding definition of done", () => {
  const rendered = renderReview(artifact());
  assert.match(rendered, /\*\*Grade:\*\* A/);
  assert.match(rendered, /P0 0 · P1 0 · P2 0 · P3 0/);
  assert.match(rendered, /\*\*Definition of done:\*\* MET/);
});

test("a pre-existing P3 finding allows readiness and renders as follow-up; a pre-existing P1 blocks", () => {
  const old = (priority) => finding({
    id: `${priority}-PRE`, priority, origin: "pre_existing",
    base_evidence: `The same retry code exists at ${SHA_A}`,
  });
  const followUp = withFinding(artifact(), old("P3"));
  assert.equal(deriveVerdict(followUp), "PASS");
  assert.deepEqual(priorityCounts(followUp), { P0: 0, P1: 0, P2: 0, P3: 0 });
  assert.equal(assertReviewReady(followUp, gitContext()).ready, true);
  const rendered = renderReview(followUp);
  assert.match(rendered, /## Pre-existing findings for follow-up/);
  assert.match(rendered, /No actionable findings/);

  const severe = withFinding(artifact(), old("P1"));
  assert.equal(deriveVerdict(severe), "FAIL");
  assert.throws(() => assertReviewReady(severe, gitContext()), /review issue remains/);
});
