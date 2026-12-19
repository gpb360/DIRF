import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI, TIMEOUT, run, runRejectedProgress, runAsync, freshHome } from "./helpers/cli-state-harness.js";

test("dirf state which reports detached HEAD", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "detachwhich-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home });
  writeFileSync(join(main, "f.txt"), "x");
  execFileSync("git", ["-C", main, "add", "."], { timeout: TIMEOUT });
  execFileSync("git", ["-C", main, "commit", "-qm", "init"], { timeout: TIMEOUT, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  execFileSync("git", ["-C", main, "checkout", "-q", "--detach"], { timeout: TIMEOUT });
  const out = run(["state", "which"], { DIRF_HOME: home }, main);
  assert.match(out, /branch: \(detached HEAD\)/);
});

test("dirf state active keeps DIRF available and reuses the attempt claimed by this checkout", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "active-checkout-"));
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

  const unconfigured = JSON.parse(run(["state", "active", "--path", main, "--hook"], { DIRF_HOME: home }, main));
  assert.match(unconfigured.hookSpecificOutput.additionalContext, /not configured.*dirf setup/i);

  run(["setup", main], { DIRF_HOME: home }, main);

  const first = JSON.parse(run([
    "build", "first", "fix the first behavior", "--path", main, "--json",
  ], { DIRF_HOME: home }, main)).attempt;

  const idle = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(idle.state, "idle");
  assert.ok(idle.project, "idle still resolves the DIRF project");

  run(["resume", first.id, "--path", main], { DIRF_HOME: home }, main);
  const active = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(active.state, "active");
  assert.equal(active.attempt.id, first.id);
  assert.equal(active.attempt.responsibility_path.replaceAll("\\", "/").toLowerCase(), main.replaceAll("\\", "/").toLowerCase());
  assert.match(active.attempt.workflow_path, /README\.md$/);
  assert.match(active.attempt.handoff_path, /HANDOFF\.md$/);
  const stored = JSON.parse(run(["state", "get-attempt", first.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(stored.worktree_path, null, "responsibility must not create durable cleanup linkage");

  const hook = JSON.parse(run(["state", "active", "--path", main, "--hook"], { DIRF_HOME: home }, main));
  assert.equal(hook.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(hook.hookSpecificOutput.additionalContext, /DIRF already has work in this checkout/);
  assert.match(hook.hookSpecificOutput.additionalContext, new RegExp(first.id));
  assert.doesNotMatch(hook.hookSpecificOutput.additionalContext, /Project attempts|Canonical project handoff/);

  const second = JSON.parse(run([
    "build", "second", "fix the second behavior", "--path", main, "--json",
  ], { DIRF_HOME: home }, main)).attempt;

  run([
    "record-progress", "The first PR review looked clear", "--attempt", first.id,
    "--path", main, "--next", "Ask to merge PR 21",
    "--work-item", "pr:21", "--review-revision", revisionA,
    "--timestamp", "2026-09-02T01:00:00.000Z",
  ], { DIRF_HOME: home }, main);
  run([
    "record-progress", "A newer review found two issues", "--attempt", second.id,
    "--path", main, "--next", "Ask to merge PR 21",
    "--work-item", "pr:21", "--review-revision", revisionB,
    "--timestamp", "2026-09-02T01:05:00.000Z",
  ], { DIRF_HOME: home }, main);

  const stale = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(stale.attempt.id, first.id);
  assert.equal(stale.attempt.needs_refresh, true);
  assert.equal(stale.attempt.next_action, null, "DIRF must not repeat an old merge instruction");
  assert.match(stale.attempt.attention, /newer project work/i);
  assert.equal(stale.attempt.newer_attempt_id, second.id);
  assert.match(stale.attempt.newer_handoff_path, new RegExp(second.id));
  assert.doesNotMatch(JSON.stringify(stale), /Ask to merge PR 21/, "public state JSON must not leak the stale merge instruction");

  const staleDetail = JSON.parse(run(["state", "get-attempt", first.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(staleDetail.next_action, null, "all state views must suppress the stale next step");
  assert.doesNotMatch(JSON.stringify(staleDetail), /Ask to merge PR 21/, "attempt detail must not leak the stale merge instruction");

  runRejectedProgress([
    "record-progress", "The old review recorded a later unrelated checkpoint", "--attempt", first.id,
    "--path", main, "--next", "Ask to merge PR 21",
    "--work-item", "pr:21", "--review-revision", revisionA,
    "--timestamp", "2026-09-02T01:10:00.000Z",
  ], { DIRF_HOME: home }, main, "stale_review_revision");
  const firstAttemptHandoff = join(home, "projects", active.project, "attempts", first.id, "HANDOFF.md");
  assert.match(readFileSync(firstAttemptHandoff, "utf8"), /The old review recorded a later unrelated checkpoint/);
  const stillStale = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(stillStale.attempt.next_action, null, "an older reviewed commit cannot become current by writing a later checkpoint");

  const staleResume = spawnSync(process.execPath, [CLI, "resume", first.id, "--path", main], {
    cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home },
  });
  assert.notEqual(staleResume.status, 0);
  assert.match(staleResume.stderr, new RegExp(`older information.*${second.id}`, "i"));

  const duplicate = spawnSync(process.execPath, [CLI, "resume", second.id, "--path", main], {
    cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home },
  });
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, new RegExp(`already governed by ${first.id} \\(it owns .+\\)\\. Continue ${first.id} here`, "i"));

  run(["attempt", "block", first.id, "--reason", "waiting", "--path", main], { DIRF_HOME: home }, main);
  run([
    "record-progress", "Reconciled the old task to the reviewed commit", "--attempt", first.id,
    "--path", main, "--next", "No separate action",
    "--work-item", "pr:21", "--review-revision", revisionB,
    "--timestamp", "2026-09-02T01:11:00.000Z",
  ], { DIRF_HOME: home }, main);
  run([
    "record-progress", "Confirmed the second task owns the current review", "--attempt", second.id,
    "--path", main, "--next", "Continue PR 21 review",
    "--work-item", "pr:21", "--review-revision", revisionB,
    "--timestamp", "2026-09-02T01:12:00.000Z",
  ], { DIRF_HOME: home }, main);
  const available = JSON.parse(run(["state", "active", "--path", main, "--hook"], { DIRF_HOME: home }, main));
  assert.match(available.hookSpecificOutput.additionalContext, /DIRF is available.*no in-progress attempt is bound/i);

  run(["resume", second.id, "--path", main], { DIRF_HOME: home }, main);
  const third = JSON.parse(run([
    "build", "third", "fix the third behavior", "--path", main, "--json",
  ], { DIRF_HOME: home }, main)).attempt;
  run(["attempt", "start", third.id, "--path", main], { DIRF_HOME: home }, main);
  // Simulate a legacy/concurrent duplicate claim that bypassed the guarded resume path.
  const thirdStatePath = join(home, "projects", active.project, "attempts", third.id, "attempt.json");
  const thirdState = JSON.parse(readFileSync(thirdStatePath, "utf8"));
  writeFileSync(thirdStatePath, JSON.stringify({ ...thirdState, responsibility_path: main }, null, 2) + "\n");
  const conflict = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(conflict.state, "conflict");
  assert.deepEqual(conflict.attempts.map(({ id }) => id), [second.id, third.id]);
});

test("divergent reviewed commits are called conflicting instead of newer", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "conflicting-reviews-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["config", "user.email", "dirf@example.invalid"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["config", "user.name", "DIRF Test"], { cwd: main, timeout: TIMEOUT });
  writeFileSync(join(main, "review.txt"), "base\n");
  execFileSync("git", ["add", "review.txt"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: main, timeout: TIMEOUT });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8", timeout: TIMEOUT }).trim();
  writeFileSync(join(main, "review.txt"), "A\n");
  execFileSync("git", ["commit", "-qam", "A"], { cwd: main, timeout: TIMEOUT });
  const revisionA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8", timeout: TIMEOUT }).trim();
  execFileSync("git", ["checkout", "-q", "-b", "sibling", base], { cwd: main, timeout: TIMEOUT });
  writeFileSync(join(main, "review.txt"), "B\n");
  execFileSync("git", ["commit", "-qam", "B"], { cwd: main, timeout: TIMEOUT });
  const revisionB = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8", timeout: TIMEOUT }).trim();

  run(["setup", main], { DIRF_HOME: home }, main);
  const reviewA = JSON.parse(run(["build", "review-a", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const reviewB = JSON.parse(run(["build", "review-b", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run([
    "record-progress", "Reviewed sibling A", "--attempt", reviewA.id, "--path", main,
    "--next", "Continue PR 21 from A", "--work-item", "pr:21", "--review-revision", revisionA,
  ], { DIRF_HOME: home }, main);
  runRejectedProgress([
    "record-progress", "Reviewed sibling B", "--attempt", reviewB.id, "--path", main,
    "--next", "Continue PR 21 from B", "--work-item", "pr:21", "--review-revision", revisionB,
  ], { DIRF_HOME: home }, main, "conflicting_review_revision");

  for (const [current, other] of [[reviewA, reviewB], [reviewB, reviewA]]) {
    const result = spawnSync(process.execPath, [CLI, "resume", current.id, "--path", main], {
      cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`task ${other.id}.*different PR commits`, "i"));
    assert.doesNotMatch(result.stderr, /newer task|older information/i);
  }
  const detail = JSON.parse(run(["state", "get-attempt", reviewA.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(detail.related_task_relation, "conflict");
  assert.equal(detail.related_attempt_id, reviewB.id);
  assert.equal(detail.newer_attempt_id, null);
});

test("record-progress rejects an explicit empty CLI work item without mutation", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "empty-cli-work-item-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["config", "user.email", "dirf@example.invalid"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["config", "user.name", "DIRF Test"], { cwd: main, timeout: TIMEOUT });
  writeFileSync(join(main, "review.txt"), "A\n");
  execFileSync("git", ["add", "review.txt"], { cwd: main, timeout: TIMEOUT });
  execFileSync("git", ["commit", "-qm", "A"], { cwd: main, timeout: TIMEOUT });
  writeFileSync(join(main, "review.txt"), "B\n");
  execFileSync("git", ["commit", "-qam", "B"], { cwd: main, timeout: TIMEOUT });
  const revisionB = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8", timeout: TIMEOUT }).trim();

  run(["setup", main], { DIRF_HOME: home }, main);
  const built = JSON.parse(run(["build", "review", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main));
  run([
    "record-progress", "Store revision B", "--attempt", built.attempt.id, "--path", main,
    "--next", "Fix PR 21", "--work-item", "pr:21", "--review-revision", revisionB,
  ], { DIRF_HOME: home }, main);
  const [project] = JSON.parse(run(["state", "list", "--json"], { DIRF_HOME: home }, main));
  const projectDir = join(home, "projects", project.slug);
  const canonicalPath = join(projectDir, "HANDOFF.md");
  const attemptPath = join(dirname(built.workflow), "HANDOFF.md");
  const sequencePath = join(projectDir, ".progress-sequence");
  const before = [canonicalPath, attemptPath, sequencePath].map((path) => readFileSync(path, "utf8"));

  const rejected = spawnSync(process.execPath, [CLI,
    "record-progress", "Reject empty identity", "--attempt", built.attempt.id, "--path", main,
    "--next", "Keep current B", "--work-item", "", "--review-revision", revisionB,
  ], { cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home } });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /not recorded.*invalid_work_item/i);
  assert.deepEqual([canonicalPath, attemptPath, sequencePath].map((path) => readFileSync(path, "utf8")), before);
});

test("record-progress never seeds a missing canonical handoff from attempt content", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "missing-canonical-progress-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const built = JSON.parse(run([
    "build", "scoped", "attempt-only-secret-sentinel", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  const [project] = JSON.parse(run(["state", "list", "--json"], { DIRF_HOME: home }, main));
  const projectDir = join(home, "projects", project.slug);
  const canonicalPath = join(projectDir, "HANDOFF.md");
  const attemptPath = join(projectDir, "attempts", built.attempt.id, "HANDOFF.md");
  assert.match(readFileSync(attemptPath, "utf8"), /attempt-only-secret-sentinel/);
  rmSync(canonicalPath, { force: true });

  run([
    "record-progress", "canonical starts independently", "--attempt", built.attempt.id,
    "--path", main, "--next", "continue",
  ], { DIRF_HOME: home }, main);

  const canonical = readFileSync(canonicalPath, "utf8");
  assert.match(canonical, /canonical starts independently/);
  assert.doesNotMatch(canonical, /attempt-only-secret-sentinel/);
});
