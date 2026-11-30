import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindExecutionAuthority,
  createAttemptInStore,
  getAttempt,
  portfolioSnapshot,
  projectWorkSnapshot,
  recordReviewRound,
  registerProject,
  startTrackingAttempt,
  updateAttemptLifecycle,
  writeSettings,
} from "../src/state.js";
import {
  applyCleanup,
  boardSnapshot,
  checkStatus,
  cleanupPlan,
  formatBoard,
  handoffPullRequests,
  unfinishedWorkNotice,
} from "../src/board.js";

const DAY = 86_400_000;
const TOKEN = "test-board-capability-token-000001";
const HEAD_12 = "a".repeat(40);
const HEAD_13 = "b".repeat(40);
const OLD_HEAD = "c".repeat(40);
const BASE = "d".repeat(40);
const MERGE_10 = "e".repeat(40);

function setup() {
  process.env.DIRF_HOME = mkdtempSync(join(tmpdir(), "dirf-board-"));
  const root = mkdtempSync(join(tmpdir(), "dirf-board-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/repo.git"], { cwd: root });
  const { slug } = registerProject(root);
  bindExecutionAuthority(slug, TOKEN);
  return { root, slug };
}

function addAttempt(slug, name, { handoff, date = new Date(), start = true } = {}) {
  const attempt = createAttemptInStore(slug, name, date);
  writeFileSync(join(attempt.folder, "workflow.json"), JSON.stringify({ workflow: { phases: ["define", "build", "verify"] } }));
  const handoffPath = join(attempt.folder, "HANDOFF.md");
  writeFileSync(handoffPath, handoff || "## Exact next action\n\nRun the focused tests.\n");
  startTrackingAttempt(slug, attempt.id, date);
  if (start) updateAttemptLifecycle(slug, attempt.id, "start", {}, date);
  utimesSync(handoffPath, date, date);
  return getAttempt(slug, attempt.id);
}

function review(prNumber, head, findings = []) {
  const axes = ["spec", "correctness", "concurrency", "security", "data", "frontend", "testing", "standards"];
  return {
    schema_version: 2,
    target: { repository: "https://github.com/example/repo.git", pr_number: prNumber, base_sha: BASE, head_sha: head, mode: "full" },
    walkthrough: [{ area: "board", summary: "Board fixture", files: ["src/board.js"] }],
    axes: Object.fromEntries(axes.map((axis) => [axis, { status: "checked", evidence: `${axis} checked` }])),
    confidence: { quality: 92, evidence: 90 },
    findings,
    verification: [{ command: "npm test", status: "passed", result: "all tests passed" }],
    limitations: [],
    completion: { review_complete: true, required_checks: "passed", unresolved_threads: 0 },
  };
}

function writeReview(root, prNumber, body) {
  const dir = join(root, ".scratch", "dirf-review", `pr-${prNumber}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "review.json"), JSON.stringify(body));
}

// The files every fixture PR changes, all named in the fixture walkthrough.
const COVERED = () => ["src/board.js"];

const GREEN = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];

// A fake gh: canned PR lists, per-PR views, and a merge log.
function fakeGh(prs, { threads = [] } = {}) {
  const calls = [];
  const byNumber = new Map(prs.map((pr) => [pr.number, { ...pr }]));
  const gh = (args) => {
    calls.push(args);
    const [group, verb, ...rest] = args;
    if (group === "api" && verb === "graphql") {
      return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false } } } } } });
    }
    if (group !== "pr") throw new Error(`unexpected gh ${args.join(" ")}`);
    if (verb === "list") {
      const state = rest[rest.indexOf("--state") + 1];
      return JSON.stringify([...byNumber.values()].filter((pr) => state === "all" || pr.state === "OPEN"));
    }
    if (verb === "view") {
      const pr = byNumber.get(Number(rest[0]));
      if (!pr) throw Object.assign(new Error("not found"), { stderr: "no pull requests found" });
      return JSON.stringify(pr);
    }
    if (verb === "merge") {
      const pr = byNumber.get(Number(rest[0]));
      assert.deepEqual(rest.slice(1), ["--squash", "--match-head-commit", pr.headRefOid]);
      Object.assign(pr, { state: "MERGED", mergedAt: "2026-11-14T00:00:00Z", mergeCommit: { oid: "f".repeat(40) } });
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls };
}

function fixture() {
  const { root, slug } = setup();
  const now = new Date();
  const ready = addAttempt(slug, "ready-feature", { handoff: "## Work item\n\nready pr:12\n\n## Completed\n\n- Opened PR #12.\n\n## Exact next action\n\nMerge PR #12 after review.\n" });
  const shipped = addAttempt(slug, "shipped-feature", { handoff: "## Work item\n\nshipped pr:10\n\n## Completed\n\n- Opened https://github.com/example/repo/pull/10\n\n## Exact next action\n\nWait for merge.\n" });
  const done = addAttempt(slug, "done-by-handoff", { handoff: "## Exact next action\n\nDone.\n" });
  const stale = addAttempt(slug, "old-idea", { date: new Date(now.getTime() - 20 * DAY) });
  const planned = addAttempt(slug, "planned-only", { start: false });
  writeReview(root, 12, review(12, HEAD_12));
  recordReviewRound(slug, review(12, HEAD_12));
  writeReview(root, 13, review(13, OLD_HEAD));
  const mergedAt = new Date(now.getTime() + 1000).toISOString();
  const createdAt = mergedAt;
  const prs = [
    { number: 12, title: "Ready", state: "OPEN", url: "https://github.com/example/repo/pull/12", headRefName: "feat/ready", headRefOid: HEAD_12, baseRefOid: BASE, createdAt, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: GREEN, body: "" },
    { number: 13, title: "Old review", state: "OPEN", url: "https://github.com/example/repo/pull/13", headRefName: "feat/other", headRefOid: HEAD_13, baseRefOid: BASE, createdAt, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: GREEN, body: "" },
    { number: 10, title: "Shipped", state: "MERGED", url: "https://github.com/example/repo/pull/10", headRefName: "feat/shipped", createdAt, mergedAt, mergeCommit: { oid: MERGE_10 } },
  ];
  return { mergedAt, root, slug, now, ready, shipped, done, stale, planned, ...fakeGh(prs) };
}

test("checkStatus reads check runs and commit statuses", () => {
  assert.equal(checkStatus([]), "none");
  assert.equal(checkStatus(GREEN), "passing");
  assert.equal(checkStatus([...GREEN, { __typename: "CheckRun", status: "IN_PROGRESS" }]), "pending");
  assert.equal(checkStatus([...GREEN, { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }]), "failing");
  assert.equal(checkStatus([{ __typename: "StatusContext", state: "SUCCESS" }]), "passing");
  assert.equal(checkStatus([{ __typename: "StatusContext", state: "ERROR" }]), "failing");
});

test("handoffPullRequests reads PR forms and bare #N only on PR, merge, or review lines", () => {
  const numbers = handoffPullRequests("Opened PR #12 and https://github.com/o/r/pull/34.\nWork item: pr:56.\nIssue #78 is unrelated.\nMerge #82-#84 on pass.");
  assert.deepEqual([...numbers].sort((a, b) => a - b), [12, 34, 56, 82, 84]);
});

test("board lists open attempts with linked PRs, review at head, checks, and mergeability", () => {
  const f = fixture();
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  assert.equal(board.github.available, true);
  assert.deepEqual(board.attempts.map((a) => a.name).sort(), ["done-by-handoff", "old-idea", "planned-only", "ready-feature", "shipped-feature"]);
  const ready = board.attempts.find((a) => a.id === f.ready.id);
  assert.equal(ready.prs.length, 1);
  const pr = ready.prs[0];
  assert.equal(pr.number, 12);
  assert.equal(pr.review.at_current_head, true);
  assert.equal(pr.review.verdict, "PASS");
  assert.deepEqual(pr.review.confidence, { quality: 92, evidence: 90 });
  assert.equal(pr.checks, "passing");
  assert.equal(pr.mergeable, "MERGEABLE");
  assert.equal(pr.ready_to_merge, true);
  const stale = board.attempts.find((a) => a.id === f.stale.id);
  assert.equal(stale.stale, true);
  assert.ok(stale.idle_days >= 19);
  assert.equal(board.attempts.find((a) => a.id === f.ready.id).stale, false);
  assert.equal(board.attempts.find((a) => a.id === f.shipped.id).prs[0].state, "MERGED");
  assert.equal(board.attempts.find((a) => a.id === f.done.id).next_action_done, true);
  // PR 13 is claimed by nobody and its review names an older head.
  assert.equal(board.unlinked_prs.length, 1);
  assert.equal(board.unlinked_prs[0].review.at_current_head, false);
  assert.equal(board.unlinked_prs[0].ready_to_merge, false);
  assert.match(board.unlinked_prs[0].not_ready.join(","), /not at the current head/);
  const text = formatBoard(board);
  assert.match(text, /READY PR #12 · review PASS q92\/e90 @head · checks passing · mergeable/);
  assert.match(text, /STALE \d+d\s+old-idea/);
});

test("a fix-now finding or failing checks keep a PR out of the merge list", () => {
  const f = fixture();
  const withFinding = review(12, HEAD_12, [{
    id: "F1", priority: "P2", title: "Broken", file: "src/board.js", line: 1, axis: "correctness",
    origin: "introduced", confidence: 90, body: "It breaks.", evidence: ["src/board.js:1"],
  }]);
  withFinding.axes.correctness.status = "finding";
  writeReview(f.root, 12, withFinding);
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  const pr = board.attempts.find((a) => a.id === f.ready.id).prs[0];
  assert.equal(pr.ready_to_merge, false);
  assert.match(pr.not_ready.join(","), /1 fix-now finding/);
  assert.equal(cleanupPlan(board).some((action) => action.kind === "merge"), false);
});

test("a CONDITIONAL review with no findings does not qualify for merge", () => {
  const f = fixture();
  const weak = review(12, HEAD_12);
  weak.confidence = { quality: 20, evidence: 10 };
  weak.completion.unresolved_threads = 4;
  writeReview(f.root, 12, weak);
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  const pr = board.attempts.find((a) => a.id === f.ready.id).prs[0];
  assert.equal(pr.review.verdict, "CONDITIONAL");
  assert.equal(pr.review.blocking_findings, 0);
  assert.equal(pr.ready_to_merge, false);
  assert.match(pr.not_ready.join(","), /review CONDITIONAL/);
  assert.equal(cleanupPlan(board).some((action) => action.kind === "merge"), false);
});

test("only a full v2 review of this repository at the PR merge base qualifies for merge", () => {
  const cases = [
    ["incremental", (r) => { r.target.mode = "incremental"; r.target.previous_head_sha = OLD_HEAD; }, /review mode is incremental, not full/],
    ["other repository", (r) => { r.target.repository = "https://github.com/someone/else.git"; }, /different repository/],
    ["pre-existing follow-up", (r) => {
      r.findings = [{ id: "F1", priority: "P3", title: "Old nit", file: "src/board.js", line: 1, axis: "standards", origin: "pre_existing", base_evidence: "present at base", confidence: 90, body: "Old.", evidence: ["src/board.js:1"] }];
      r.axes.standards.status = "finding";
    }, /1 open finding/],
  ];
  for (const [label, mutate, reason] of cases) {
    const f = fixture();
    const body = review(12, HEAD_12);
    mutate(body);
    writeReview(f.root, 12, body);
    const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
    const pr = board.attempts.find((a) => a.id === f.ready.id).prs[0];
    assert.equal(pr.ready_to_merge, false, label);
    assert.match(pr.not_ready.join(","), reason, label);
  }
  const f = fixture();
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => OLD_HEAD, changedFiles: COVERED });
  assert.match(board.attempts.find((a) => a.id === f.ready.id).prs[0].not_ready.join(","), /base does not match/);
});

test("a PR the handoff only mentions as a dependency is not the attempt's shipped work", () => {
  const { root, slug } = setup();
  const now = new Date();
  const attempt = addAttempt(slug, "dependent", { handoff: "## Exact next action\n\nWait for PR #50 to merge, then start the build.\n" });
  const before = new Date(now.getTime() - DAY).toISOString();
  const after = new Date(now.getTime() + 1000).toISOString();
  // PR 50 was opened before the attempt and merged after it: a dependency.
  const { gh } = fakeGh([{ number: 50, title: "Dependency", state: "MERGED", url: "u", headRefName: "feat/api", createdAt: before, mergedAt: after, mergeCommit: { oid: MERGE_10 } }]);
  const board = boardSnapshot(slug, { checkout: root, gh, now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  const pr = board.attempts.find((a) => a.id === attempt.id).prs[0];
  assert.equal(pr.link, "handoff");
  assert.equal(cleanupPlan(board).some((action) => action.kind === "close"), false);
});

test("a dependency PR opened after the attempt started still is not shipped work", () => {
  const { root, slug } = setup();
  const now = new Date();
  const attempt = addAttempt(slug, "consumer", { handoff: "## Completed\n\n- Created the branch; pushed fixes.\n\n## Blockers\n\nWaiting on the open PR #20 from the API team.\n\n## Exact next action\n\nWait for PR #20 to merge, then open our PR.\n" });
  const later = new Date(now.getTime() + 1000).toISOString();
  const { gh } = fakeGh([{ number: 20, title: "Parallel dependency", state: "MERGED", url: "u", headRefName: "feat/api", createdAt: later, mergedAt: later, mergeCommit: { oid: MERGE_10 } }]);
  const board = boardSnapshot(slug, { checkout: root, gh, now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  assert.equal(board.attempts.find((a) => a.id === attempt.id).prs[0].link, "handoff");
  assert.equal(cleanupPlan(board).some((action) => action.kind === "close"), false);
});

test("a review with no clean ledger round does not qualify for merge", () => {
  const { root, slug } = setup();
  const now = new Date();
  const attempt = addAttempt(slug, "unrecorded", { handoff: "## Work item\n\nunrecorded pr:30\n" });
  writeReview(root, 30, review(30, HEAD_12));
  const { gh } = fakeGh([{ number: 30, title: "Unrecorded", state: "OPEN", url: "u", headRefName: "feat/x", headRefOid: HEAD_12, baseRefOid: BASE, createdAt: now.toISOString(), isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: GREEN, body: "" }]);
  const pr = boardSnapshot(slug, { checkout: root, gh, now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }).attempts.find((a) => a.id === attempt.id).prs[0];
  assert.equal(pr.review.ledger_ready, false);
  assert.equal(pr.ready_to_merge, false);
  assert.match(pr.not_ready.join(","), /no clean review round recorded/);
});

test("a walkthrough that leaves out a changed file, or unreadable changed files, keeps a PR out of the merge list", () => {
  for (const [label, changedFiles, reason] of [
    ["missing file", () => ["src/board.js", "src/cli.js"], /1 changed file\(s\) not in the review walkthrough/],
    ["unreadable list", () => null, /changed files could not be/],
  ]) {
    const f = fixture();
    const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles });
    const pr = board.attempts.find((a) => a.id === f.ready.id).prs[0];
    assert.equal(pr.ready_to_merge, false, label);
    assert.match(pr.not_ready.join(","), reason, label);
    assert.equal(cleanupPlan(board).some((action) => action.kind === "merge"), false, label);
  }
});

test("cleanup does not merge when the changed files outgrow the walkthrough or cannot be read", async () => {
  for (const changedFiles of [() => ["src/board.js", "README.md"], () => null]) {
    const f = fixture();
    const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
    assert.equal(actions[0].kind, "merge");
    const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles, mergeBase: () => BASE, gh: f.gh, yes: true, log: () => {} });
    assert.equal(result.result, "skipped");
    assert.equal(f.calls.some((args) => args[1] === "merge"), false);
  }
});

test("changed files that collide under normalization keep a PR out of the merge list and skip cleanup", async () => {
  // `src/a.js` and `src\a.js` are two files on a POSIX checkout; the coverage
  // check refuses rather than let one walkthrough entry cover both.
  const colliding = () => ["src/board.js", "src\\board.js"];
  const f = fixture();
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: colliding });
  const pr = board.attempts.find((a) => a.id === f.ready.id).prs[0];
  assert.equal(pr.ready_to_merge, false);
  assert.match(pr.not_ready.join(","), /changed files could not be/);
  assert.equal(pr.review.walkthrough_missing_files, null);
  assert.equal(cleanupPlan(board).some((action) => action.kind === "merge"), false);
  // The apply-time re-check refuses a colliding list too.
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  assert.equal(actions[0].kind, "merge");
  const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles: colliding, mergeBase: () => BASE, gh: f.gh, yes: true, log: () => {} });
  assert.equal(result.result, "skipped");
  assert.equal(f.calls.some((args) => args[1] === "merge"), false);
});

test("board and cleanup read the changed files from the checkout, keeping a leading space", async () => {
  const { root, slug } = setup();
  const now = new Date();
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("commit", "--allow-empty", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "board.js"), "x\n");
  writeFileSync(join(root, " lead.md"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const attempt = addAttempt(slug, "spaced", { handoff: "## Work item\n\nspaced pr:40\n" });
  const body = review(40, head);
  body.target.base_sha = base;
  writeReview(root, 40, body);
  recordReviewRound(slug, body);
  const { gh, calls } = fakeGh([{ number: 40, title: "Spaced", state: "OPEN", url: "u", headRefName: "feat/spaced", headRefOid: head, baseRefOid: base, createdAt: now.toISOString(), isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: GREEN, body: "" }]);
  const prOf = () => boardSnapshot(slug, { checkout: root, gh, now, requireOrigin: false }).attempts.find((a) => a.id === attempt.id).prs[0];
  const missing = prOf();
  assert.equal(missing.ready_to_merge, false);
  assert.deepEqual(missing.review.walkthrough_missing_files, [" lead.md"]);
  body.walkthrough[0].files.push(" lead.md");
  writeReview(root, 40, body);
  assert.equal(prOf().ready_to_merge, true);
  const actions = cleanupPlan(boardSnapshot(slug, { checkout: root, gh, now, requireOrigin: false }));
  const [result] = await applyCleanup(slug, actions.filter((action) => action.kind === "merge"), { checkout: root, gh, yes: true, log: () => {} });
  assert.equal(result.result, "merged");
  assert.equal(calls.some((args) => args[1] === "merge"), true);
});

test("an unresolved review conversation stops the merge at apply time", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  const { gh: openThreads, calls } = fakeGh([{ number: 12, state: "OPEN", headRefOid: HEAD_12, baseRefOid: BASE, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: GREEN }], { threads: [{ isResolved: false }] });
  const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles: COVERED, mergeBase: () => BASE, gh: openThreads, yes: true, log: () => {} });
  assert.equal(result.result, "skipped");
  assert.equal(calls.some((args) => args[1] === "merge"), false);
});

test("handoffPullRequestLinks marks only the Work item PR strong; prose mentions stay weak", async () => {
  const { handoffPullRequestLinks } = await import("../src/board.js");
  const links = handoffPullRequestLinks("## Work item\n\npr:7\n\n## Completed\n\n- Opened PR #8.\n- Pushed https://github.com/o/r/pull/9\n\n## Exact next action\n\nWait for PR #10 to merge.\n");
  assert.deepEqual(Object.fromEntries(links), { 7: "strong", 8: "handoff", 9: "handoff", 10: "handoff" });
  // Dependency prose that reads like ownership must never become shipped work.
  for (const prose of [
    "Blocker: Waiting on the open PR #20 from the API team.",
    "Blocked: waiting on the open PR #20 from the API team to merge.",
    "Created the branch; waiting for PR #20 to merge.",
    "Pushed fixes, then blocked on PR #20 merging.",
    "Next: open our PR once PR #20 merges.",
  ]) {
    const handoff = `## Work item\n\nconsumer\n\n## Blockers\n\n${prose}\n`;
    assert.deepEqual(Object.fromEntries(handoffPullRequestLinks(handoff)), { 20: "handoff" }, prose);
  }
});

test("a merged PR that predates the attempt is context, not shipped work", () => {
  const { root, slug } = setup();
  const now = new Date();
  const attempt = addAttempt(slug, "builds-on-old-work", { handoff: "## Objective\n\nBuilds on PR #10 (already merged).\n" });
  const { gh } = fakeGh([{ number: 10, title: "Old", state: "MERGED", url: "u", headRefName: "feat/old", mergedAt: "2020-01-01T00:00:00Z", mergeCommit: { oid: MERGE_10 } }]);
  const board = boardSnapshot(slug, { checkout: root, gh, now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  assert.deepEqual(board.attempts.find((a) => a.id === attempt.id).prs, []);
  assert.equal(cleanupPlan(board).some((action) => action.kind === "close"), false);
});

test("a review rewritten after the snapshot stops the merge", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  const failing = review(12, HEAD_12);
  failing.verification[0].status = "failed";
  writeReview(f.root, 12, failing);
  const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles: COVERED, mergeBase: () => BASE, gh: f.gh, yes: true, log: () => {} });
  assert.equal(result.result, "skipped");
  assert.equal(f.calls.some((args) => args[1] === "merge"), false);
});

test("cleanup still merges a review whose base matches the PR merge base", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  assert.equal(actions[0].kind, "merge");
  const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles: COVERED, mergeBase: () => BASE, gh: f.gh, yes: true, log: () => {} });
  assert.equal(result.result, "merged");
  assert.equal(f.calls.some((args) => args[1] === "merge"), true);
});

test("cleanup refuses a review whose base does not match the PR merge base, or a merge base Git cannot answer", async () => {
  // Between the snapshot and apply, the review file is rewritten at the same
  // head — which a re-recorded round accepts — with a narrower base; the
  // snapshot stays clean, so only the apply-time re-check can refuse.
  for (const [label, mutate, mergeBase] of [
    ["narrower base", (r) => { r.target.base_sha = OLD_HEAD; }, () => BASE],
    ["git cannot answer", () => {}, () => null],
  ]) {
    const f = fixture();
    const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
    assert.equal(actions[0].kind, "merge", label);
    const rewritten = review(12, HEAD_12);
    mutate(rewritten);
    writeReview(f.root, 12, rewritten);
    recordReviewRound(f.slug, rewritten);
    const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles: COVERED, mergeBase, gh: f.gh, yes: true, log: () => {} });
    assert.equal(result.result, "skipped", label);
    assert.equal(f.calls.some((args) => args[1] === "merge"), false, label);
  }
});

test("the walkthrough is still checked at apply time when the base matches", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  assert.equal(actions[0].kind, "merge");
  const rewritten = review(12, HEAD_12);
  rewritten.walkthrough = [{ area: "narrow", summary: "Names only a file outside the changed set", files: ["src/cli.js"] }];
  writeReview(f.root, 12, rewritten);
  recordReviewRound(f.slug, rewritten);
  const [result] = await applyCleanup(f.slug, actions.slice(0, 1), { checkout: f.root, changedFiles: COVERED, mergeBase: () => BASE, gh: f.gh, yes: true, log: () => {} });
  assert.equal(result.result, "skipped");
  assert.equal(f.calls.some((args) => args[1] === "merge"), false);
});

test("board degrades when gh is unavailable", () => {
  const { slug, root } = setup();
  addAttempt(slug, "offline-work", { handoff: "## Exact next action\n\nPush PR #4.\n" });
  const gh = () => { throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }); };
  const board = boardSnapshot(slug, { checkout: root, gh, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  assert.equal(board.github.available, false);
  assert.equal(board.github.reason, "gh is not installed");
  assert.equal(board.attempts.length, 1);
  assert.equal(board.attempts[0].prs[0].state, null);
  assert.match(formatBoard(board), /GitHub: unavailable \(gh is not installed\)/);
  // Unknown PR state never proposes a close.
  assert.equal(cleanupPlan(board).some((action) => action.kind === "close"), false);
});

test("board skips gh when the checkout has no GitHub origin", () => {
  const { slug, root } = setup();
  addAttempt(slug, "local-only");
  execFileSync("git", ["remote", "remove", "origin"], { cwd: root });
  const gh = () => { throw new Error("gh must not run"); };
  const board = boardSnapshot(slug, { checkout: root, gh });
  assert.equal(board.github.available, false);
  assert.match(board.github.reason, /no GitHub origin/);
});

test("cleanup plan merges first, closes shipped and done attempts, and asks about stale ones", () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  assert.deepEqual(actions.map((a) => a.kind), ["merge", "close", "close", "close", "stale"]);
  assert.equal(actions[0].pr, 12);
  const byName = Object.fromEntries(actions.filter((a) => a.name).map((a) => [a.name, a]));
  assert.deepEqual(Object.keys(byName).sort(), ["done-by-handoff", "old-idea", "ready-feature", "shipped-feature"]);
  assert.deepEqual(byName["ready-feature"].requires_merge, [12]);
  assert.deepEqual(byName["shipped-feature"].prs, [10]);
  assert.equal(byName["old-idea"].kind, "stale");
});

test("dry run changes nothing; apply --yes merges with the reviewed head and closes as shipped", async () => {
  const f = fixture();
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  const actions = cleanupPlan(board);
  assert.equal(f.calls.some((args) => args[1] === "merge"), false);
  assert.equal(getAttempt(f.slug, f.shipped.id).status, "in_progress");

  const results = await applyCleanup(f.slug, actions, { checkout: f.root, changedFiles: COVERED, mergeBase: () => BASE, gh: f.gh, yes: true, log: () => {}, ask: async () => assert.fail("--yes must not ask") });
  assert.deepEqual(results.map((r) => r.result), ["merged", "closed", "closed", "closed", "kept"]);
  assert.equal(results.find((r) => r.kind === "stale").name, "old-idea");
  assert.equal(f.calls.filter((args) => args[1] === "merge").length, 1);

  const shipped = getAttempt(f.slug, f.shipped.id);
  assert.equal(shipped.status, "closed");
  assert.equal(shipped.outcome, "shipped");
  assert.equal(shipped.closure.verified_by, "gh");
  assert.deepEqual(shipped.closure.prs, [{ number: 10, url: "https://github.com/example/repo/pull/10", merge_commit: MERGE_10, merged_at: f.mergedAt }]);
  // No phase was pretended: no evidence, no gate records, phase unchanged.
  assert.equal(shipped.evidence, undefined);
  assert.equal(shipped.gates, undefined);
  assert.equal(shipped.current_phase, "define");
  assert.equal(getAttempt(f.slug, f.ready.id).closure.prs[0].merge_commit, "f".repeat(40));
  assert.equal(getAttempt(f.slug, f.done.id).closure.verified_by, "manual");
  assert.match(getAttempt(f.slug, f.done.id).closure.note, /next action: Done\./);
  assert.equal(getAttempt(f.slug, f.stale.id).status, "in_progress");
  assert.equal(getAttempt(f.slug, f.planned.id).status, "planned");
});

test("apply asks per item; no means skip, and a close waits for its merge", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  const asked = [];
  const answer = (question) => {
    asked.push(question);
    if (/PR #12/.test(question)) return "n";
    if (/shipped-feature/.test(question)) return "n";
    if (/done-by-handoff/.test(question)) return "y";
    if (/old-idea/.test(question)) return "a";
    return assert.fail(`unexpected question ${question}`);
  };
  const results = await applyCleanup(f.slug, actions, {
    checkout: f.root, changedFiles: COVERED, gh: f.gh, log: () => {}, authorityToken: TOKEN, ask: async (question) => answer(question),
  });
  const result = (name) => results.find((r) => r.name === name);
  // The ready-feature close needed PR 12, which was declined, so it never asked.
  assert.equal(asked.some((question) => /ready-feature/.test(question)), false);
  assert.equal(result("ready-feature").result, "skipped");
  assert.match(result("ready-feature").reason, /#12 did not merge/);
  assert.equal(results[0].result, "skipped");
  assert.equal(result("shipped-feature").result, "skipped");
  assert.equal(result("done-by-handoff").result, "closed");
  assert.equal(result("old-idea").result, "abandoned");
  assert.equal(f.calls.some((args) => args[1] === "merge"), false);
  assert.equal(getAttempt(f.slug, f.stale.id).status, "abandoned");
  assert.equal(getAttempt(f.slug, f.done.id).status, "closed");
});

test("abandon from cleanup still needs the orchestrator token", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }))
    .filter((action) => action.kind === "stale");
  const [result] = await applyCleanup(f.slug, actions, { checkout: f.root, changedFiles: COVERED, gh: f.gh, log: () => {}, ask: async () => "a" });
  assert.equal(result.result, "failed");
  assert.equal(getAttempt(f.slug, f.stale.id).status, "in_progress");
});

test("a PR pushed after the board snapshot is not merged", async () => {
  const f = fixture();
  const actions = cleanupPlan(boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }));
  const pushed = (args) => args[1] === "view" && args[2] === "12" ? JSON.stringify({ state: "OPEN", headRefOid: "9".repeat(40), mergeable: "MERGEABLE", statusCheckRollup: GREEN }) : f.gh(args);
  const dependent = actions.filter((action) => action.kind === "merge" || action.requires_merge?.length);
  const results = await applyCleanup(f.slug, dependent, { checkout: f.root, changedFiles: COVERED, gh: pushed, yes: true, log: () => {} });
  assert.deepEqual(results.map((r) => [r.kind, r.result]), [["merge", "skipped"], ["close", "skipped"]]);
  assert.equal(f.calls.some((args) => args[1] === "merge"), false);
});

test("closed attempts count as finished work in project status and the portfolio", () => {
  const { slug } = setup();
  const attempt = addAttempt(slug, "shipped-work");
  assert.throws(() => updateAttemptLifecycle(slug, attempt.id, "close", { outcome: "shipped" }), /requires evidence/);
  assert.throws(() => updateAttemptLifecycle(slug, attempt.id, "close", { outcome: "abandoned", note: "x" }), /outcome must be one of/);
  updateAttemptLifecycle(slug, attempt.id, "close", { outcome: "shipped", prs: [7], commits: ["abc1234"] });
  const work = projectWorkSnapshot(slug);
  assert.equal(work.attempts[0].live_state, "shipped");
  assert.equal(work.attempts[0].outcome, "shipped");
  const project = portfolioSnapshot().projects.find((p) => p.slug === slug);
  assert.equal(project.attempts.closed, 1);
  assert.equal(project.status, "completed");
  assert.equal(boardSnapshot(slug, { gh: () => "[]", requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED }).attempts.length, 0);
  assert.throws(() => updateAttemptLifecycle(slug, attempt.id, "close", { outcome: "shipped", note: "again" }), /Only planned, in-progress, or blocked/);
  const reopened = updateAttemptLifecycle(slug, attempt.id, "reopen");
  assert.equal(reopened.status, "in_progress");
  assert.equal(reopened.closure, null);
});

test("stale_attempt_days is configurable", () => {
  const f = fixture();
  writeSettings({ stale_attempt_days: 30 });
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: f.gh, now: f.now, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  assert.equal(board.stale_attempt_days, 30);
  assert.equal(board.attempts.some((a) => a.stale), false);
  assert.throws(() => writeSettings({ stale_attempt_days: 0 }), /stale_attempt_days must be a positive integer/);
});

test("unfinished work notice lists the top items and points at board and cleanup", () => {
  const f = fixture();
  const notice = unfinishedWorkNotice(f.slug, { checkout: f.root, gh: f.gh, now: f.now, limit: 3, requireOrigin: false, mergeBase: () => BASE, changedFiles: COVERED });
  assert.match(notice, /Unfinished work in this project: 5 open attempt\(s\), 1 PR\(s\) passing review but not merged\./);
  assert.match(notice, /PR #12 ready to merge/);
  assert.match(notice, /… 3 more/);
  assert.match(notice, /dirf board · Close finished work: dirf cleanup/);
  // The notice makes one open-PR list call: no merged list, no per-PR lookups.
  const noticeCalls = f.calls.filter((args) => args[1] === "view" || args.includes("all"));
  assert.deepEqual(noticeCalls, []);
  const { slug } = setup();
  assert.equal(unfinishedWorkNotice(slug, { gh: () => "[]" }), null);
});
