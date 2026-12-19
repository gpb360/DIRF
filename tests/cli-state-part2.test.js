import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI, TIMEOUT, run, runRejectedProgress, runAsync, freshHome } from "./helpers/cli-state-harness.js";

test("state and build JSON output is machine-readable", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "jsonproj-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const projects = JSON.parse(run(["state", "list", "--json"], { DIRF_HOME: home }, main));
  assert.equal(projects.length, 1);
  const built = JSON.parse(run(["build", "json-contract", "test JSON output", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(built.attempt.status, "planned");
  const attempts = JSON.parse(run(["state", "list-attempts", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(attempts[0].id, built.attempt.id);
});

test("dirf state migrate-cleanup removes backup dirs", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "mcp-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home });
  // plant a fake backup dir
  mkdirSync(join(main, ".dirf.migrating.20260101T000000000Z"));
  writeFileSync(join(main, ".dirf.migrating.20260101T000000000Z", "x"), "x");
  run(["state", "migrate-cleanup"], { DIRF_HOME: home }, main);
  const leftovers = readdirSync(main).filter((n) => n.startsWith(".dirf.migrating."));
  assert.equal(leftovers.length, 0);
});

test("serialized update order wins when same-revision timestamps disagree", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "same-revision-order-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const first = JSON.parse(run([
    "build", "first-review", "review PR 21", "--path", main, "--json",
  ], { DIRF_HOME: home }, main)).attempt;
  run(["resume", first.id, "--path", main], { DIRF_HOME: home }, main);
  const second = JSON.parse(run([
    "build", "second-review", "review PR 21 again", "--path", main, "--json",
  ], { DIRF_HOME: home }, main)).attempt;

  run([
    "record-progress", "The first review looked clear", "--attempt", first.id,
    "--path", main, "--next", "Ask to merge PR 21",
    "--work-item", "pr:21", "--review-revision", "a".repeat(40),
    "--timestamp", "2026-09-02T02:00:00.000Z",
  ], { DIRF_HOME: home }, main);
  run([
    "record-progress", "A second review found a problem", "--attempt", second.id,
    "--path", main, "--next", "Stop and fix PR 21",
    "--work-item", "pr:21", "--review-revision", "a".repeat(40),
    "--timestamp", "2026-09-02T01:00:00.000Z",
  ], { DIRF_HOME: home }, main);

  const state = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(state.attempt.needs_refresh, true);
  assert.equal(state.attempt.next_action, null);
  assert.equal(state.attempt.newer_attempt_id, second.id);
  assert.doesNotMatch(JSON.stringify(state), /Ask to merge PR 21/);
});

test("bounded active state keeps a newer canonical checkpoint when its attempt handoff is older", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "bounded-canonical-"));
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
  const activeAttempt = JSON.parse(run(["build", "active-a", "review PR 21 at A", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run(["resume", activeAttempt.id, "--path", main], { DIRF_HOME: home }, main);
  const relatedAttempt = JSON.parse(run(["build", "related-b", "review PR 21 at B", "--path", main, "--json"], { DIRF_HOME: home }, main)).attempt;
  run([
    "record-progress", "Stored related attempt at A", "--attempt", relatedAttempt.id, "--path", main,
    "--next", "Continue related A", "--work-item", "pr:21", "--review-revision", revisionA,
  ], { DIRF_HOME: home }, main);
  run([
    "record-progress", "Stored active attempt at A", "--attempt", activeAttempt.id, "--path", main,
    "--next", "Continue active A", "--work-item", "pr:21", "--review-revision", revisionA,
  ], { DIRF_HOME: home }, main);

  const canonical = [
    "# DIRF Handoff", "", "## Work item", "", "pr:21", "", "## Review revision", "", revisionB, "",
    "## Attempt ID", "", relatedAttempt.id, "", "## Update number", "", "3", "",
    "## Exact next action", "", "Fix the current B review", "",
  ].join("\n");
  const canonicalFile = join(main, "canonical-b.md");
  writeFileSync(canonicalFile, canonical);
  run(["state", "write-handoff", "--file", canonicalFile, "--path", main], { DIRF_HOME: home }, main);

  const active = JSON.parse(run(["state", "active", "--path", main, "--json"], { DIRF_HOME: home }, main));
  assert.equal(active.attempt.needs_refresh, true);
  assert.equal(active.attempt.next_action, null);
  assert.equal(active.attempt.related_task_relation, "candidate_newer");
  assert.equal(active.attempt.related_attempt_id, relatedAttempt.id);
});

test("dirf resume never composes attempts or context from another project", () => {
  const home = freshHome();
  const alphaProject = mkdtempSync(join(tmpdir(), "alpha-project-brain-"));
  const betaProject = mkdtempSync(join(tmpdir(), "beta-project-brain-"));
  for (const root of [alphaProject, betaProject]) {
    execFileSync("git", ["init", "-q"], { cwd: root, timeout: TIMEOUT });
    run(["setup", root], { DIRF_HOME: home }, root);
  }
  writeFileSync(join(alphaProject, "docs", "agents", "domain", "CONTEXT.md"), "alpha-only-context\n");
  writeFileSync(join(betaProject, "docs", "agents", "domain", "CONTEXT.md"), "beta-private-context\n");
  const storyAttempt = JSON.parse(run([
    "build", "alpha-lane", "alpha-only-task", "--path", alphaProject, "--json",
  ], { DIRF_HOME: home }, alphaProject));
  run(["build", "beta-lane", "beta-private-task", "--path", betaProject, "--json"], { DIRF_HOME: home }, betaProject);

  const resumed = JSON.parse(run([
    "resume", storyAttempt.attempt.id, "--path", alphaProject, "--json",
  ], { DIRF_HOME: home }, alphaProject));
  const brain = JSON.stringify(resumed.project_brain);
  assert.match(brain, /alpha-only-context/);
  assert.match(brain, /alpha-lane/);
  assert.doesNotMatch(brain, /beta-private-context/);
  assert.equal(resumed.project_brain.attempts.length, 1);
});

test("record-progress safely reclaims a stale lock after its owner exits", () => {
  const home = freshHome();
  const main = mkdtempSync(join(tmpdir(), "dead-progress-lock-"));
  execFileSync("git", ["init", "-q"], { cwd: main, timeout: TIMEOUT });
  run(["setup", main], { DIRF_HOME: home }, main);
  const built = JSON.parse(run([
    "build", "reclaim", "recover dead lock", "--path", main, "--json",
  ], { DIRF_HOME: home }, main));
  const [project] = JSON.parse(run(["state", "list", "--json"], { DIRF_HOME: home }, main));
  const lockPath = join(home, "projects", project.slug, ".record-progress.lock");
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.ok(Number.isInteger(exited.pid));
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
    pid: exited.pid,
    token: "dead-owner-token",
    created_at: new Date(Date.now() - 60_000).toISOString(),
  }));

  run([
    "record-progress", "reclaimed safely", "--attempt", built.attempt.id,
    "--path", main, "--next", "continue",
  ], { DIRF_HOME: home }, main);
  assert.equal(existsSync(lockPath), false);
});
