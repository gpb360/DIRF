import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI, TIMEOUT, run, runRejectedProgress, runAsync, freshHome } from "./helpers/cli-state-harness.js";

test("dirf state list is empty for a fresh home", () => {
  const out = run(["state", "list"], { DIRF_HOME: freshHome() });
  assert.match(out, /no projects registered|^\s*$/i);
});

test("dirf state write-handoff --file writes the canonical handoff", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "whproj2-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home });
  const md = "# From file\n\nPhase done.\n";
  const src = join(main, "new-handoff.md");
  writeFileSync(src, md);
  run(["state", "write-handoff", "--file", src], { DIRF_HOME: home }, main);
  const out = run(["state", "read-handoff"], { DIRF_HOME: home }, main);
  assert.equal(out, md);
});

test("a checkout claim refused by branch names the branch and how to recover", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "branch-claim-"));
  const linked = `${main}-linked`;
  const git = (args, cwd) => execFileSync("git", args, { cwd, timeout: TIMEOUT });
  git(["init", "-q"], main);
  git(["config", "user.email", "dirf@example.invalid"], main);
  git(["config", "user.name", "DIRF Test"], main);
  writeFileSync(join(main, "file.txt"), "A\n");
  git(["add", "file.txt"], main);
  git(["commit", "-qm", "A"], main);
  run(["setup", main], { DIRF_HOME: home }, main);
  git(["worktree", "add", "-q", "-b", "feature-x", linked], main);

  const owner = JSON.parse(run(["build", "owner", "fix a behavior", "--path", linked, "--json"], { DIRF_HOME: home }, linked)).attempt;
  run(["resume", owner.id, "--path", linked], { DIRF_HOME: home }, linked);
  // The owner's branch moves to another checkout, as after a merge-and-switch.
  git(["switch", "-q", "-c", "elsewhere"], linked);
  git(["switch", "-q", "feature-x"], main);

  const next = JSON.parse(run(["build", "next", "fix another behavior", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const refused = spawnSync(process.execPath, [CLI, "resume", next.id, "--path", main], {
    cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, new RegExp(`already governed by ${owner.id} \\(it owns branch feature-x, claimed in .+\\)`));
  assert.match(refused.stderr, new RegExp(`Switch this checkout to another branch, or close ${owner.id} if its work has shipped\\.`));
});

test("unavailable reviewed commits are called unverified instead of conflicting", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "unverified-reviews-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const reviewA = JSON.parse(run(["build", "review-a", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run(["resume", reviewA.id, "--path", main], { DIRF_HOME: home }, main);
  const reviewB = JSON.parse(run(["build", "review-b", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run([
    "record-progress", "Recorded unavailable A", "--attempt", reviewA.id, "--path", main,
    "--next", "Continue PR 21 from A", "--work-item", "pr:21", "--review-revision", "a".repeat(40),
  ], { DIRF_HOME: home }, main);
  runRejectedProgress([
    "record-progress", "Recorded unavailable B", "--attempt", reviewB.id, "--path", main,
    "--next", "Continue PR 21 from B", "--work-item", "pr:21", "--review-revision", "b".repeat(40),
  ], { DIRF_HOME: home }, main, "unverified_review_revision");

  const detail = JSON.parse(run(["state", "get-attempt", reviewA.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(detail.related_task_relation, "unknown");
  assert.equal(detail.related_task_requires_reconciliation, true);
  const result = spawnSync(process.execPath, [CLI, "resume", reviewA.id, "--path", main], {
    cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot tell whether this task.*matches the current PR version/i);
  assert.doesNotMatch(result.stderr, /conflicts with|newer task|older information/i);
  const hook = JSON.parse(run(["state", "active", "--path", main, "--hook"], { DIRF_HOME: home }, main));
  assert.match(hook.hookSpecificOutput.additionalContext, /cannot tell which task matches the current PR version/i);
  assert.doesNotMatch(hook.hookSpecificOutput.additionalContext, /conflicting reviewed commit/i);
});

test("an unavailable revision in one PR does not poison another PR list projection", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "isolated-review-graphs-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["config", "user.email", "dirf@example.invalid"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["config", "user.name", "DIRF Test"], { cwd: main, timeout: TIMEOUT });
  writeFileSync(join(main, "review.txt"), "A\n");
  execFileSync("git", ["add", "review.txt"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["commit", "-qm", "A"], { cwd: main, timeout: TIMEOUT });
  const revisionA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8", timeout: TIMEOUT }).trim();
  writeFileSync(join(main, "review.txt"), "B\n");
  execFileSync("git", ["commit", "-qam", "B"], { cwd: main, timeout: TIMEOUT });
  const revisionB = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8", timeout: TIMEOUT }).trim();
  run(["setup", main], { DIRF_HOME: home }, main);
  const validOld = JSON.parse(run(["build", "valid-old", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const validNew = JSON.parse(run(["build", "valid-new", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const missingA = JSON.parse(run(["build", "missing-a", "review PR 22", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const missingB = JSON.parse(run(["build", "missing-b", "review PR 22", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  for (const [attempt, workItem, revision, next] of [
    [validOld, "pr:21", revisionA, "Review PR 21 again"],
    [validNew, "pr:21", revisionB, "Continue current PR 21 review"],
    [missingA, "pr:22", "a".repeat(40), "Reconcile PR 22 A"],
    [missingB, "pr:22", "b".repeat(40), "Reconcile PR 22 B"],
  ]) {
    const args = [
      "record-progress", next, "--attempt", attempt.id, "--path", main,
      "--next", next, "--work-item", workItem, "--review-revision", revision,
    ];
    if (attempt.id === missingB.id) {
      runRejectedProgress(args, { DIRF_HOME: home }, main, "unverified_review_revision");
    } else {
      run(args, { DIRF_HOME: home }, main);
    }
  }

  const listed = JSON.parse(run(["state", "list-attempts", "--path", main, "--json"], { DIRF_HOME: home }, main));
  const oldList = listed.find(({ id }) => id === validOld.id);
  const newList = listed.find(({ id }) => id === validNew.id);
  assert.equal(oldList.related_task_relation, "candidate_newer");
  assert.equal(oldList.needs_refresh, true);
  assert.equal(newList.needs_refresh, false);
  const newDetail = JSON.parse(run(["state", "get-attempt", validNew.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(newDetail.needs_refresh, newList.needs_refresh);
  assert.equal(newDetail.related_task_relation, newList.related_task_relation);
});

test("record-progress never steals a stale-looking lock from a live owner", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "live-progress-lock-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const built = JSON.parse(run([
    "build", "locked", "respect lock ownership", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  const [project] = JSON.parse(run(["state", "list", "--json"], { DIRF_HOME: home }, main));
  const lockPath = join(home, "projects", project.slug, ".record-progress.lock");
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
    pid: process.pid,
    token: "live-owner-token",
    created_at: new Date(Date.now() - 60_000).toISOString(),
  }));

  assert.throws(
    () => run([
      "record-progress", "must wait", "--attempt", built.attempt.id,
      "--path", main, "--next", "retry",
    ], { DIRF_HOME: home }, main),
    /progress update is still running/i,
  );
  assert.equal(JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8")).token, "live-owner-token");
  rmSync(lockPath, { recursive: true, force: true });
});
