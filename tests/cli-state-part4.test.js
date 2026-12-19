import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI, TIMEOUT, run, runRejectedProgress, runAsync, freshHome } from "./helpers/cli-state-harness.js";

test("dirf state which reports the current branch", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "branchwhich-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home });
  execFileSync("git", ["-C", main, "checkout", "-q", "-b", "feature/x"], { timeout: TIMEOUT });
  const out = run(["state", "which"], { DIRF_HOME: home }, main);
  assert.match(out, /branch: feature\/x/);
});

test("dirf resume composes project context and gives the active attempt precedence", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "resume-progress-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const built = JSON.parse(run([
    "build", "resume-progress", "verify canonical resume state", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));

  run([
    "record-progress", "Published PR 21", "--path", main,
    "--phase", "verify", "--next", "Review exact head before merge",
  ], { DIRF_HOME: home }, main);

  const brief = run(["resume", built.attempt.id, "--path", main], { DIRF_HOME: home }, main);
  assert.match(brief, /Stage: /);
  assert.match(brief, /Next: Review exact head before merge/);
  assert.match(brief, /Load workflow: /);
  assert.match(brief, /Load attempt handoff: /);
  assert.ok(brief.trim().split(/\r?\n/).length <= 10, brief);
  assert.doesNotMatch(brief, /Published PR 21|Project context:|Canonical project handoff|Project attempts/);
  const resumed = run(["resume", built.attempt.id, "--path", main, "--full"], { DIRF_HOME: home }, main);
  assert.match(resumed, /Project context:/);
  assert.match(resumed, /Published PR 21/);
  assert.match(resumed, /Review exact head before merge/);
  assert.match(resumed, /Attempt handoff \(active scoped context; takes precedence\):/);
  assert.match(resumed, /Canonical project handoff \(project fallback\):/);

  const resumedJson = JSON.parse(run([
    "resume", built.attempt.id, "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  assert.match(resumedJson.project_handoff, /Published PR 21/);
  assert.match(resumedJson.attempt_handoff, /verify canonical resume state/);
  assert.equal(resumedJson.project_brain.context.path, "docs/agents/domain/CONTEXT.md");
  assert.deepEqual(resumedJson.project_brain.resolution_order, [
    "project.config",
    "project.context",
    "active_attempt",
    "project.handoff",
    "project.attempts",
    "global_fallback",
  ]);
  assert.equal(resumedJson.project_brain.active_attempt.id, built.attempt.id);
  assert.match(resumedJson.resume_prompt, /active attempt takes precedence/i);
  assert.notEqual(resumedJson.project_handoff, resumedJson.attempt_handoff);
});

test("an older reviewed commit cannot replace or leak through canonical guidance", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "canonical-review-order-"));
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
  const oldReview = JSON.parse(run(["build", "old-review", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  const currentReview = JSON.parse(run(["build", "current-review", "review PR 21", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run([
    "record-progress", "Reviewed commit A", "--attempt", oldReview.id, "--path", main,
    "--next", "Ask to merge PR 21", "--work-item", "pr:21", "--review-revision", revisionA,
  ], { DIRF_HOME: home }, main);
  run([
    "record-progress", "Reviewed commit B and found a problem", "--attempt", currentReview.id, "--path", main,
    "--next", "Fix PR 21", "--work-item", "pr:21", "--review-revision", revisionB,
  ], { DIRF_HOME: home }, main);
  runRejectedProgress([
    "record-progress", "Old task wrote another checkpoint", "--attempt", oldReview.id, "--path", main,
    "--next", "Ask to merge PR 21",
  ], { DIRF_HOME: home }, main, "stale_review_revision");

  const canonical = run(["state", "read-handoff", "--path", main], { DIRF_HOME: home }, main);
  assert.match(canonical, /Fix PR 21/);
  assert.doesNotMatch(canonical, /Ask to merge PR 21/);
  const resumed = JSON.parse(run(["resume", currentReview.id, "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(resumed.attempt.needs_refresh, false);
  assert.match(resumed.project_handoff, /Fix PR 21/);
  assert.doesNotMatch(JSON.stringify(resumed), /Ask to merge PR 21/);
});

test("bounded active state compares a same-attempt canonical checkpoint without reading unrelated handoffs", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "bounded-no-reference-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const activeAttempt = JSON.parse(run([
    "build", "active-docs", "maintain local docs", "--path", main, "--json",
  ], { DIRF_HOME: home }, main)).attempt;
  run(["resume", activeAttempt.id, "--path", main], { DIRF_HOME: home }, main);
  const unrelated = JSON.parse(run([
    "build", "unrelated-history", "archive unrelated notes", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  const unrelatedHandoff = join(dirname(unrelated.workflow), "HANDOFF.md");
  rmSync(unrelatedHandoff);
  mkdirSync(unrelatedHandoff);

  const canonical = [
    "# DIRF Handoff", "", "## Attempt ID", "", activeAttempt.id, "", "## Update number", "", "2", "",
    "## Exact next action", "", "Use the newer canonical checkpoint", "",
  ].join("\n");
  const canonicalFile = join(main, "canonical-no-reference.md");
  writeFileSync(canonicalFile, canonical);
  run(["state", "write-handoff", "--file", canonicalFile, "--path", main], { DIRF_HOME: home }, main);

  const active = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  const canonicalPath = join(home, "projects", active.project, "HANDOFF.md");
  assert.equal(active.attempt.id, activeAttempt.id);
  assert.equal(active.attempt.needs_refresh, true);
  assert.equal(active.attempt.next_action, null);
  assert.equal(active.attempt.related_attempt_id, activeAttempt.id);
  assert.equal(active.attempt.related_handoff_path, canonicalPath);
  const resumed = spawnSync(process.execPath, [CLI, "resume", activeAttempt.id, "--path", main], {
    cwd: main, env: { ...process.env, DIRF_HOME: home }, encoding: "utf8", timeout: TIMEOUT,
  });
  assert.notEqual(resumed.status, 0);
  assert.match(resumed.stderr, /older information/);
  assert.ok(resumed.stderr.includes(canonicalPath));
  assert.doesNotMatch(resumed.stderr, /EISDIR/);
  assert.doesNotMatch(resumed.stdout, /Next:/);
});

test("record-progress rejects an attempt name shared by several attempts", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "duplicate-progress-name-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const older = JSON.parse(run([
    "build", "repeated", "first run", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  run(["build", "repeated", "second run", "--path", main, "--json"], { DIRF_HOME: home }, main);

  assert.throws(
    () => run([
      "record-progress", "must not guess", "--attempt", "repeated",
      "--path", main, "--next", "choose an id",
    ], { DIRF_HOME: home }, main),
    /attempt name.*ambiguous.*full attempt id/i,
  );
  run([
    "record-progress", "explicit id wins", "--attempt", older.attempt.id,
    "--path", main, "--next", "continue",
  ], { DIRF_HOME: home }, main);
});
