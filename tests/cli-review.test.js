import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI, HOME, git, run, reviewFor, roundsRepo, normalizedPath, registeredProject, subfolderAndWorktree, legacyRepo, hostRepo, ladderState } from "./helpers/cli-review-harness.js";

test("dirf review ready checks the local range and live pull-request commit", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-review-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  git(root, ["init", "--bare", "-q", origin]);
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  git(work, ["remote", "add", "origin", origin]);
  writeFileSync(join(work, "change.txt"), "base\n");
  git(work, ["add", "change.txt"]);
  git(work, ["commit", "-q", "-m", "base"]);
  const base = git(work, ["rev-parse", "HEAD"]);
  git(work, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  writeFileSync(join(work, "change.txt"), "head\n");
  git(work, ["commit", "-q", "-am", "head"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  git(work, ["push", "-q", "origin", "HEAD:refs/pull/1/head"]);
  const tree = git(work, ["rev-parse", "HEAD^{tree}"]);
  const merge = execFileSync("git", ["commit-tree", tree, "-p", base, "-p", head], {
    cwd: work, encoding: "utf8", input: "test merge\n",
  }).trim();
  git(work, ["push", "-q", "origin", `${merge}:refs/pull/1/merge`]);

  const reviewPath = join(root, "review.json");
  writeFileSync(reviewPath, JSON.stringify(reviewFor(pathToFileURL(origin).href, base, head)));
  const unrecorded = run(work, ["review", "ready", reviewPath]);
  assert.notEqual(unrecorded.status, 0);
  assert.match(unrecorded.stderr, /dirf review trigger/);
  assert.equal(run(work, ["state", "register"]).status, 0);
  const otherPath = join(root, "other.json");
  const repository = pathToFileURL(origin).href;
  const blocked = (body, message) => {
    writeFileSync(otherPath, JSON.stringify(body));
    assert.equal(run(work, ["review", "trigger", otherPath]).status, 0);
    const refused = run(work, ["review", "ready", reviewPath]);
    assert.notEqual(refused.status, 0, message);
    assert.match(refused.stderr, /dirf review trigger/, message);
  };
  blocked({
    ...reviewFor(repository, base, head),
    axes: { ...reviewFor(repository, base, head).axes, correctness: { status: "finding", evidence: "P2-001" } },
    findings: [{
      id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Keep the count",
      file: "change.txt", line: 1, body: "The count restarts after a review.", evidence: ["A fixture shows it"],
    }],
  }, "latest entry for this commit is not clean");
  blocked(reviewFor(repository, base, "e".repeat(40)), "latest clean entry is for another commit");
  const recorded = run(work, ["review", "trigger", reviewPath]);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(JSON.parse(recorded.stdout).action, "verify_merge_readiness");
  const ready = run(work, ["review", "ready", reviewPath]);
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /Ready: no review issues remain/);

  const newerHead = execFileSync("git", ["commit-tree", tree, "-p", head], {
    cwd: work, encoding: "utf8", input: "new PR head\n",
  }).trim();
  const newerMerge = execFileSync("git", ["commit-tree", tree, "-p", base, "-p", newerHead], {
    cwd: work, encoding: "utf8", input: "new test merge\n",
  }).trim();
  git(work, ["push", "-q", "origin", `${newerHead}:refs/pull/1/head`, `+${newerMerge}:refs/pull/1/merge`]);
  const stale = run(work, ["review", "ready", reviewPath]);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /pull-request commit changed/i);

  writeFileSync(reviewPath, JSON.stringify(reviewFor(pathToFileURL(origin).href, base, head, 2)));
  const wrongPr = run(work, ["review", "ready", reviewPath]);
  assert.notEqual(wrongPr.status, 0);
  assert.match(wrongPr.stderr, /could not read the live pull-request/i);
});

test("a re-review of an older commit keeps its round and blocks nothing", () => {
  const { send, out } = roundsRepo();
  out(send(1, "b"));
  assert.equal(out(send(1, "c", { clean: true })).round, 2);
  assert.equal(out(send(1, "b")).round, 2, "the output reports what the PR has spent");
  const again = out(send(1, "c", { clean: true }));
  assert.equal(again.round, 2);
  assert.equal(again.action, "verify_merge_readiness");
  assert.equal(out(send(1, "d")).round, 3);
});

test("a stop stays in force until a person resets the rounds", () => {
  const { work, send, out } = roundsRepo();
  for (const char of ["b", "c"]) out(send(1, char));
  out(send(1, "d"));
  out(send(1, "e", { target: { approach_change: "Count in the store" } }));
  assert.equal(out(send(1, "f")).action, "stop_for_person");
  assert.equal(out(send(1, "0", { clean: true })).action, "verify_merge_readiness");
  const script = join(work, ".git", "probe.mjs");
  const stateUrl = pathToFileURL(join(process.cwd(), "src", "state.js")).href;
  const review = reviewFor("https://github.com/owner/repo.git", "a".repeat(40), "0".repeat(40), 1);
  writeFileSync(script, `import { assertReviewRoundRecorded as a, deriveSlug as d } from ${JSON.stringify(stateUrl)};
a(d(process.cwd()), ${JSON.stringify(review)});`);
  const probe = () => spawnSync(process.execPath, [script], { cwd: work, encoding: "utf8", env: { ...process.env, DIRF_HOME: HOME } });
  const stopped = probe();
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /stopped for a person/);
  assert.equal(run(work, ["review", "reset-rounds", "1", "--reason", "Owner accepted the result"]).status, 0);
  assert.equal(out(send(1, "0", { clean: true })).round, 1);
  const cleared = probe();
  assert.equal(cleared.status, 0, cleared.stderr);
});

test("an invalid review has no side effects", () => {
  const { work, send } = legacyRepo();
  const result = send(1, "b", { target: { mode: "sideways" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target\.mode/);
  assert.equal(registeredProject(work), undefined);
  assert.ok(existsSync(join(work, ".dirf", "HANDOFF.md")));
});

test("only a checkout of the reviewed repository can record a round", () => {
  const { send, out } = roundsRepo();
  assert.match(send(1, "b", { target: { repository: "https://github.com/someone/fork.git" } }).stderr, /does not match/i);
  out(send(1, "b"));
  const plain = mkdtempSync(join(tmpdir(), "dirf-plain-"));
  const result = send(1, "c", { cwd: plain });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Git checkout/);
  assert.equal(registeredProject(plain), undefined, "a refused directory is not registered");
});

test("a damaged rounds file names itself and stays closed", () => {
  const { send, out } = roundsRepo();
  out(send(77, "b"));
  const projects = join(HOME, "projects");
  const slug = readdirSync(projects).find((name) => {
    try { return readdirSync(join(projects, name, "reviews")).includes("pr-77.json"); } catch { return false; }
  });
  writeFileSync(join(projects, slug, "reviews", "pr-77.json"), "{");
  const result = send(77, "c");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /damaged.*pr-77\.json/s);
});

test("dirf review loop runs the Review Ladder through the store and reports once", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-review-loop-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  git(root, ["init", "--bare", "-q", origin]);
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  git(work, ["remote", "add", "origin", origin]);
  writeFileSync(join(work, "change.txt"), "base\n");
  git(work, ["add", "change.txt"]);
  git(work, ["commit", "-q", "-m", "base"]);
  const base = git(work, ["rev-parse", "HEAD"]);
  writeFileSync(join(work, "change.txt"), "head\n");
  git(work, ["commit", "-q", "-am", "head"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  assert.equal(run(work, ["state", "register"]).status, 0);

  // Reviewer: a finding on every commit except the fixed one.
  const template = reviewFor(pathToFileURL(origin).href, base, head, 3);
  const reviewer = join(root, "reviewer.mjs");
  writeFileSync(reviewer, `import { writeFileSync } from "node:fs";
const review = ${JSON.stringify(template)};
review.target.head_sha = process.env.DIRF_REVIEW_HEAD;
if (process.env.DIRF_REVIEW_STEP !== "4") {
  review.axes.correctness = { status: "finding", evidence: "P2-001" };
  review.findings = [{ id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Fix the text",
    file: "change.txt", line: 1, body: "The text is wrong. Write the fixed text.", evidence: ["change.txt says head"] }];
}
writeFileSync(process.env.DIRF_REVIEW_OUTPUT, JSON.stringify(review));
`);
  const fixer = join(root, "fixer.mjs");
  writeFileSync(fixer, `import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
if (JSON.parse(readFileSync(process.env.DIRF_REVIEW_REQUEST, "utf8")).action !== "fix_and_update_same_pr") process.exit(9);
writeFileSync("change.txt", "fixed");
execFileSync("git", ["commit", "-q", "-am", "fix"]);
`);
  const args = ["review", "loop", "--pr", "3", "--reviewer", `node "${reviewer}"`, "--fixer", `node "${fixer}"`, "--check", `node -e "process.exit(0)"`];
  const first = run(work, [...args, "--json"]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const report = JSON.parse(first.stdout);
  assert.equal(report.outcome, "qualified_after_fix");
  assert.deepEqual(report.steps.map(({ kind }) => kind), ["check", "review", "review", "review", "fix", "check", "review"]);
  assert.notEqual(report.head, head);
  assert.equal(git(work, ["status", "--porcelain"]), "");

  const second = run(work, args);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /The recorded review of this commit is qualified/);

  const failing = run(work, ["review", "loop", "--pr", "4", "--reviewer", `node "${reviewer}"`, "--fixer", `node "${fixer}"`, "--check", `node -e "console.log('lint failed'); process.exit(2)"`]);
  assert.equal(failing.status, 1);
  assert.match(failing.stdout, /A required check failed/);
  assert.match(failing.stdout, /lint failed/);
});

test("dirf review next refuses a checkout that moved outside the ladder", () => {
  const work = mkdtempSync(join(tmpdir(), "dirf-review-host-moved-"));
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  writeFileSync(join(work, "a.txt"), "a");
  git(work, ["add", "a.txt"]);
  git(work, ["commit", "-q", "-m", "a"]);
  assert.equal(run(work, ["state", "register"]).status, 0);
  assert.equal(run(work, ["review", "next", "--pr", "9"]).status, 0);
  git(work, ["commit", "-q", "--allow-empty", "-m", "moved"]);
  const moved = run(work, ["review", "next", "--pr", "9"]);
  assert.notEqual(moved.status, 0);
  assert.match(moved.stderr, /moved .* outside the ladder.*--reset/s);
  assert.equal(run(work, ["review", "next", "--pr", "9", "--reset"]).status, 0);
});

test("a retried review-3 record without --step is not applied to the fix step", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-review-host-retry-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  git(root, ["init", "--bare", "-q", origin]);
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  git(work, ["remote", "add", "origin", origin]);
  writeFileSync(join(work, "change.txt"), "base\n");
  git(work, ["add", "change.txt"]);
  git(work, ["commit", "-q", "-m", "base"]);
  const base = git(work, ["rev-parse", "HEAD"]);
  writeFileSync(join(work, "change.txt"), "head\n");
  git(work, ["commit", "-q", "-am", "head"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  assert.equal(run(work, ["state", "register"]).status, 0);
  let view = JSON.parse(run(work, ["review", "next", "--pr", "7", "--json"]).stdout);
  for (const stepNumber of [1, 2, 3]) {
    assert.equal(view.action.kind, "review");
    const review = reviewFor(pathToFileURL(origin).href, base, head, 7);
    review.axes.correctness = { status: "finding", evidence: "P2-001" };
    review.findings = [{ id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Fix the text",
      file: "change.txt", line: 1, body: "The text is wrong. Write the fixed text.", evidence: ["change.txt says head"] }];
    writeFileSync(view.action.write_to, JSON.stringify(review));
    const recorded = run(work, ["review", "record", "--pr", "7", "--step", String(stepNumber), "--json"]);
    assert.equal(recorded.status, 0, recorded.stderr);
    view = JSON.parse(recorded.stdout);
  }
  assert.equal(view.action.kind, "fix");
  const before = ladderState(work, 7);
  for (const args of [[], ["--step", "3"]]) {
    const retry = run(work, ["review", "record", "--pr", "7", ...args]);
    assert.notEqual(retry.status, 0, args.join(" "));
    assert.match(retry.stderr, /pending step (is )?fix/);
    assert.equal(ladderState(work, 7), before, "a retried record left the fix pending");
  }
  assert.equal(git(work, ["rev-parse", "HEAD"]), head);
  assert.equal(JSON.parse(run(work, ["review", "next", "--pr", "7", "--json"]).stdout).action.kind, "fix");
});

test("dirf review next keeps showing fixer_failed after a fixer committed and then failed", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-review-host-fixfail-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  git(root, ["init", "--bare", "-q", origin]);
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  git(work, ["remote", "add", "origin", origin]);
  writeFileSync(join(work, "change.txt"), "base\n");
  git(work, ["add", "change.txt"]);
  git(work, ["commit", "-q", "-m", "base"]);
  const base = git(work, ["rev-parse", "HEAD"]);
  writeFileSync(join(work, "change.txt"), "head\n");
  git(work, ["commit", "-q", "-am", "head"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  assert.equal(run(work, ["state", "register"]).status, 0);
  const step = (args) => JSON.parse(run(work, [...args, "--json"]).stdout);
  let view = step(["review", "next", "--pr", "6"]);
  while (view.action?.kind === "review") {
    const review = reviewFor(pathToFileURL(origin).href, base, head, 6);
    review.axes.correctness = { status: "finding", evidence: "P2-001" };
    review.findings = [{ id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Fix the text",
      file: "change.txt", line: 1, body: "The text is wrong.", evidence: ["change.txt says head"] }];
    writeFileSync(view.action.write_to, JSON.stringify(review));
    view = step(["review", "record", "--pr", "6", "--step", String(view.action.step)]);
  }
  assert.equal(view.action.kind, "fix");
  writeFileSync(join(work, "change.txt"), "half fixed\n");
  git(work, ["commit", "-q", "-am", "half fix"]);
  view = step(["review", "record", "--pr", "6", "--step", "fix", "--status", "failed"]);
  assert.equal(view.report.outcome, "fixer_failed");
  const again = run(work, ["review", "next", "--pr", "6", "--json"]);
  assert.equal(again.status, 1, again.stderr);
  assert.equal(JSON.parse(again.stdout).report.outcome, "fixer_failed");
});
