import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI, HOME, git, run, reviewFor, roundsRepo, normalizedPath, registeredProject, subfolderAndWorktree, legacyRepo, hostRepo, ladderState } from "./helpers/cli-review-harness.js";

test("the store owns the review countdown for each pull request", () => {
  const work = mkdtempSync(join(tmpdir(), "dirf-rounds-"));
  git(work, ["init", "-q"]);
  git(work, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  assert.equal(run(work, ["state", "register"]).status, 0);
  const base = "a".repeat(40);
  const trigger = (char, target = {}) => {
    const body = reviewFor("https://github.com/owner/repo.git", base, char.repeat(40), 9);
    body.target = { ...body.target, ...target };
    body.findings = [{
      id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Keep the count",
      file: "change.txt", line: 1, body: "The count restarts after a review.", evidence: ["A fixture shows it"],
    }];
    body.axes.correctness = { status: "finding", evidence: "P2-001" };
    const path = join(work, ".git", "review.json");
    writeFileSync(path, JSON.stringify(body));
    return run(work, ["review", "trigger", path]);
  };
  const step = (result) => {
    assert.equal(result.status, 0, result.stderr);
    const { action, round, remaining } = JSON.parse(result.stdout);
    return { action, round, remaining };
  };
  const fix = "fix_and_update_same_pr";
  assert.deepEqual(step(trigger("b")), { action: fix, round: 1, remaining: 4 });
  assert.deepEqual(step(trigger("b")), { action: fix, round: 1, remaining: 4 }, "same commit keeps the round");
  assert.deepEqual(step(trigger("B")), { action: fix, round: 1, remaining: 4 }, "SHA case does not matter");
  assert.deepEqual(step(trigger("c", { round: 1 })), { action: fix, round: 2, remaining: 3 }, "file cannot reset");
  const limitChange = trigger("d", { max_rounds: 50 });
  assert.notEqual(limitChange.status, 0);
  assert.match(limitChange.stderr, /round limit/i);
  assert.deepEqual(step(trigger("d")), { action: "reconsider_approach", round: 3, remaining: 2 });
  const noChange = trigger("e");
  assert.notEqual(noChange.status, 0);
  assert.match(noChange.stderr, /approach_change/);
  assert.deepEqual(step(trigger("e", { approach_change: "Count in the store" })), { action: fix, round: 4, remaining: 1 });
  assert.deepEqual(step(trigger("f")), { action: "stop_for_person", round: 5, remaining: 0 });
  assert.deepEqual(step(trigger("0")), { action: "stop_for_person", round: 6, remaining: 0 });

  const noReason = run(work, ["review", "reset-rounds", "9"]);
  assert.notEqual(noReason.status, 0);
  assert.match(noReason.stderr, /--reason/);
  const reset = run(work, ["review", "reset-rounds", "9", "--reason", "Owner chose to continue"]);
  assert.equal(reset.status, 0, reset.stderr);
  assert.deepEqual(step(trigger("1")), { action: fix, round: 1, remaining: 4 });
});

test("each pull request and repository has its own count", () => {
  const { send, out } = roundsRepo();
  out(send(1, "b"));
  out(send(1, "c"));
  assert.equal(out(send(2, "b")).round, 1);
  const other = send(1, "d", { target: { repository: "https://github.com/owner/other.git" } });
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /does not match/i);
});

test("a review never registers a project, and every path shares one count", () => {
  const { work, send, out } = roundsRepo({ register: false });
  const { sub, worktree } = subfolderAndWorktree(work);
  for (const cwd of [work, sub, worktree]) {
    const refused = send(1, "b", { cwd });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /dirf state register/);
  }
  assert.equal(registeredProject(work), undefined);
  assert.equal(registeredProject(sub), undefined);
  assert.equal(registeredProject(worktree), undefined);

  assert.equal(run(work, ["state", "register"]).status, 0);
  assert.equal(out(send(1, "b", { cwd: sub })).round, 1);
  assert.equal(out(send(1, "b", { cwd: worktree })).round, 1);
  assert.equal(out(send(1, "c")).round, 2);
});

test("readiness refuses a clean entry recorded for another repository", () => {
  const { work, send, out } = roundsRepo();
  out(send(1, "b", { clean: true }));
  const stateUrl = pathToFileURL(join(process.cwd(), "src", "state.js")).href;
  const probe = (repository) => {
    const review = reviewFor(repository, "a".repeat(40), "b".repeat(40), 1);
    const script = join(work, ".git", "probe.mjs");
    writeFileSync(script, `import { assertReviewRoundRecorded as a, deriveSlug as d } from ${JSON.stringify(stateUrl)};
a(d(process.cwd()), ${JSON.stringify(review)});`);
    return spawnSync(process.execPath, [script], { cwd: work, encoding: "utf8", env: { ...process.env, DIRF_HOME: HOME } });
  };
  assert.equal(probe("https://github.com/owner/repo.git").status, 0);
  const other = probe("https://github.com/owner/other.git");
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /dirf review trigger/);
});

test("a reset lets a moved repository continue", () => {
  const { work, send, out } = roundsRepo();
  out(send(1, "b"));
  const moved = "https://github.com/owner/renamed.git";
  git(work, ["remote", "set-url", "origin", moved]);
  const refused = send(1, "c", { target: { repository: moved } });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /reset-rounds/);
  assert.equal(run(work, ["review", "reset-rounds", "1", "--reason", "Repository renamed"]).status, 0);
  assert.equal(out(send(1, "c", { target: { repository: moved } })).round, 1);
});

test("reset-rounds needs an existing DIRF project", () => {
  const work = mkdtempSync(join(tmpdir(), "dirf-rounds-"));
  git(work, ["init", "-q"]);
  const reset = run(work, ["review", "reset-rounds", "1", "--reason", "Nothing here"]);
  assert.notEqual(reset.status, 0);
  assert.match(reset.stderr, /no DIRF project/);
});

test("dirf review loop refuses an unregistered checkout before it runs any command", () => {
  const work = mkdtempSync(join(tmpdir(), "dirf-review-loop-unregistered-"));
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  writeFileSync(join(work, "a.txt"), "a");
  git(work, ["add", "a.txt"]);
  git(work, ["commit", "-q", "-m", "a"]);
  const marker = join(work, "ran.txt").split("\\").join("/");
  const touch = `node -e "require('fs').writeFileSync('${marker}', 'x')"`;
  const result = run(work, ["review", "loop", "--pr", "1", "--reviewer", touch, "--fixer", touch, "--check", touch]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no DIRF project/);
  assert.equal(existsSync(marker), false);
});

test("dirf review next refuses a finished run after the checkout moved past it", () => {
  const work = hostRepo("dirf-review-host-finished-");
  assert.equal(run(work, ["review", "next", "--pr", "9", "--check", "false"]).status, 0);
  assert.equal(run(work, ["review", "record", "--pr", "9", "--step", "check-1", "--status", "failed"]).status, 1);
  assert.equal(JSON.parse(run(work, ["review", "next", "--pr", "9", "--json"]).stdout).report.outcome, "check_failed");
  git(work, ["commit", "-q", "--allow-empty", "-m", "moved"]);
  const moved = run(work, ["review", "next", "--pr", "9", "--json"]);
  assert.notEqual(moved.status, 0);
  assert.equal(moved.stdout, "");
  assert.match(moved.stderr, /moved .* outside the ladder.*--reset/s);
  assert.equal(JSON.parse(run(work, ["review", "next", "--pr", "9", "--reset", "--check", "true", "--json"]).stdout).action.kind, "check");
});

test("dirf review next refuses a --check that differs from the stored run", () => {
  const work = hostRepo("dirf-review-host-check-");
  assert.equal(run(work, ["review", "next", "--pr", "9"]).status, 0);
  const before = ladderState(work, 9);
  const added = run(work, ["review", "next", "--pr", "9", "--check", "npm test", "--json"]);
  assert.notEqual(added.status, 0);
  assert.equal(added.stdout, "");
  assert.match(added.stderr, /started without --check.*--reset --check "npm test"/s);
  assert.equal(ladderState(work, 9), before);
  // The same check, or none, continues the run; a new run with --reset takes the check.
  assert.equal(run(work, ["review", "next", "--pr", "9", "--reset", "--check", "true"]).status, 0);
  assert.equal(JSON.parse(run(work, ["review", "next", "--pr", "9", "--check", "true", "--json"]).stdout).action.kind, "check");
  assert.equal(JSON.parse(run(work, ["review", "next", "--pr", "9", "--json"]).stdout).action.kind, "check");
  const changed = run(work, ["review", "next", "--pr", "9", "--check", "false"]);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /started with --check "true"/);
});
