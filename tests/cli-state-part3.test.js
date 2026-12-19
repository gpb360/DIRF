import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI, TIMEOUT, run, runRejectedProgress, runAsync, freshHome } from "./helpers/cli-state-harness.js";

test("dirf state which resolves a registered project from a worktree", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "whichproj-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home });
  const wt = join(tmpdir(), `wt-${Date.now()}`);
  execFileSync("git", ["-C", main, "worktree", "add", "-q", wt], { timeout: TIMEOUT });
  const out = run(["state", "which"], { DIRF_HOME: home }, wt);
  assert.match(out, /whichproj-[a-z0-9]+-[0-9a-f]{8}/);
});

test("dirf state import-handoff --force promotes a local HANDOFF into the store", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "imph-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home });
  // Plant a local .dirf/HANDOFF.md that should be promoted.
  mkdirSync(join(main, ".dirf"), { recursive: true });
  const localMd = "# Promoted from local\n\nNewer content.\n";
  writeFileSync(join(main, ".dirf", "HANDOFF.md"), localMd);
  // Promote via the CLI with --force (skips the prompt).
  run(["state", "import-handoff", "--force"], { DIRF_HOME: home }, main);
  // The canonical store handoff now equals the promoted local content.
  const readBack = run(["state", "read-handoff"], { DIRF_HOME: home }, main);
  assert.equal(readBack, localMd);
});

test("a missing update counter rebuilds from persisted handoffs", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "rebuild-update-order-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const correction = JSON.parse(run(["build", "correction", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const stale = JSON.parse(run(["build", "stale", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const revision = "a".repeat(40);
  run([
    "record-progress", "Initial correction", "--attempt", correction.id, "--path", main,
    "--next", "Stop and fix PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);
  run([
    "record-progress", "Stale review checkpoint", "--attempt", stale.id, "--path", main,
    "--next", "Ask to merge PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);
  const [project] = JSON.parse(run(["state", "list", "--json"], { DIRF_HOME: home }, main));
  rmSync(join(home, "projects", project.slug, ".progress-sequence"), { force: true });
  run([
    "record-progress", "Correction after counter recovery", "--attempt", correction.id, "--path", main,
    "--next", "Stop and fix PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);

  const staleDetail = JSON.parse(run(["state", "get-attempt", stale.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(staleDetail.needs_refresh, true);
  assert.equal(staleDetail.next_action, null);
  assert.doesNotMatch(JSON.stringify(staleDetail), /Ask to merge PR 21/);

  run([
    "record-progress", "Another stale checkpoint", "--attempt", stale.id, "--path", main,
    "--next", "Ask to merge PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);
  writeFileSync(join(home, "projects", project.slug, ".progress-sequence"), "0junk\n");
  run([
    "record-progress", "Correction after corrupt counter recovery", "--attempt", correction.id, "--path", main,
    "--next", "Stop and fix PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);
  const corruptRecovery = JSON.parse(run(["state", "get-attempt", stale.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(corruptRecovery.needs_refresh, true);
  assert.equal(corruptRecovery.next_action, null);
  assert.doesNotMatch(JSON.stringify(corruptRecovery), /Ask to merge PR 21/);

  run([
    "record-progress", "Stale checkpoint after corrupt recovery", "--attempt", stale.id, "--path", main,
    "--next", "Ask to merge PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);
  writeFileSync(join(home, "projects", project.slug, ".progress-sequence"), "1\n");
  run([
    "record-progress", "Correction after stale valid counter", "--attempt", correction.id, "--path", main,
    "--next", "Stop and fix PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { DIRF_HOME: home }, main);
  const staleValidRecovery = JSON.parse(run(["state", "get-attempt", stale.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(staleValidRecovery.needs_refresh, true);
  assert.equal(staleValidRecovery.next_action, null);
  assert.doesNotMatch(JSON.stringify(staleValidRecovery), /Ask to merge PR 21/);

  writeFileSync(join(home, "projects", project.slug, ".progress-sequence"), `${Number.MAX_SAFE_INTEGER}\n`);
  const overflow = spawnSync(process.execPath, [CLI,
    "record-progress", "Counter overflow must fail", "--attempt", correction.id, "--path", main,
    "--next", "Stop and fix PR 21", "--work-item", "pr:21", "--review-revision", revision,
  ], { cwd: main, encoding: "utf8", timeout: TIMEOUT, env: { ...process.env, DIRF_HOME: home } });
  assert.notEqual(overflow.status, 0);
  assert.match(overflow.stderr, /update counter is too large/i);
});

test("bounded active state compares an independent canonical checkpoint for the active attempt", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "bounded-same-attempt-canonical-"));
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
  const activeAttempt = JSON.parse(run(["build", "active-review", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run(["resume", activeAttempt.id, "--path", main], { DIRF_HOME: home }, main);
  run([
    "record-progress", "Stored active attempt at A", "--attempt", activeAttempt.id, "--path", main,
    "--next", "Merge stale A", "--work-item", "pr:21", "--review-revision", revisionA,
  ], { DIRF_HOME: home }, main);

  const canonical = [
    "# DIRF Handoff", "", "## Work item", "", "pr:21", "", "## Review revision", "", revisionB, "",
    "## Attempt ID", "", activeAttempt.id, "", "## Update number", "", "2", "",
    "## Exact next action", "", "Fix the current B review", "",
  ].join("\n");
  const canonicalFile = join(main, "canonical-b.md");
  writeFileSync(canonicalFile, canonical);
  run(["state", "write-handoff", "--file", canonicalFile, "--path", main], { DIRF_HOME: home }, main);

  const active = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  const canonicalPath = join(home, "projects", active.project, "HANDOFF.md");
  assert.equal(active.attempt.needs_refresh, true);
  assert.equal(active.attempt.next_action, null);
  assert.equal(active.attempt.related_task_relation, "candidate_newer");
  assert.equal(active.attempt.related_attempt_id, activeAttempt.id);
  assert.equal(active.attempt.newer_attempt_id, activeAttempt.id);
  assert.equal(active.attempt.related_handoff_path, canonicalPath);
  assert.equal(active.attempt.newer_handoff_path, canonicalPath);
  assert.doesNotMatch(JSON.stringify(active), /Merge stale A/);
});

test("record-progress requires an explicit attempt when several exist and preserves canonical precedence", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "multi-progress-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const older = JSON.parse(run([
    "build", "older", "work on the older attempt", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  const newer = JSON.parse(run([
    "build", "newer", "work on the newer attempt", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));

  const canonical = [
    "# DIRF Handoff", "", "## Objective", "", "Authoritative project state", "",
    "## Decisions and assumptions", "", "- preserve-canonical-sentinel", "",
    "## Exact next action", "", "Choose the active attempt explicitly", "",
  ].join("\n");
  const canonicalFile = join(main, "canonical-handoff.md");
  writeFileSync(canonicalFile, canonical);
  run(["state", "write-handoff", "--file", canonicalFile, "--path", main], { DIRF_HOME: home }, main);

  assert.throws(
    () => run(["record-progress", "ambiguous progress", "--path", main, "--next", "continue"], { DIRF_HOME: home }, main),
    /multiple attempts.*--attempt/i,
  );

  run([
    "record-progress", "progress belongs to older", "--attempt", older.attempt.id,
    "--path", main, "--next", "review older attempt",
  ], { DIRF_HOME: home }, main);

  const resumedOlder = JSON.parse(run([
    "resume", older.attempt.id, "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  run(["attempt", "block", older.attempt.id, "--reason", "switch attempts", "--path", main], { DIRF_HOME: home }, main);
  const resumedNewer = JSON.parse(run([
    "resume", newer.attempt.id, "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  assert.match(resumedOlder.project_handoff, /preserve-canonical-sentinel/);
  assert.match(resumedOlder.project_handoff, /progress belongs to older/);
  assert.match(resumedOlder.attempt_handoff, /work on the older attempt/);
  assert.match(resumedOlder.attempt_handoff, /progress belongs to older/);
  assert.doesNotMatch(resumedNewer.attempt_handoff, /progress belongs to older/);
});

test("concurrent progress updates keep canonical and attempt handoffs synchronized", async () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "concurrent-progress-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const built = JSON.parse(run([
    "build", "concurrent", "serialize progress writes", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  const env = { DIRF_HOME: home };
  const [first, second] = await Promise.all([
    runAsync(["record-progress", "first concurrent update", "--attempt", built.attempt.id, "--path", main, "--next", "continue"], env, main),
    runAsync(["record-progress", "second concurrent update", "--attempt", built.attempt.id, "--path", main, "--next", "continue"], env, main),
  ]);
  assert.equal(first.code, 0, first.stderr || first.stdout);
  assert.equal(second.code, 0, second.stderr || second.stdout);

  const resumed = JSON.parse(run([
    "resume", built.attempt.id, "--path", main, "--json",
  ], env, main));
  assert.match(resumed.project_handoff, /first concurrent update/);
  assert.match(resumed.project_handoff, /second concurrent update/);
  assert.match(resumed.attempt_handoff, /first concurrent update/);
  assert.match(resumed.attempt_handoff, /second concurrent update/);
  assert.notEqual(resumed.project_handoff, resumed.attempt_handoff);
});
