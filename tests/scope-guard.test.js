import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProject, storeProjectDir } from "../src/state.js";

// End to end: an attempt declares scope.paths before work starts, the opt-in
// PreToolUse edit guard denies edits outside the declared scope, unscoped or
// malformed scopes change nothing, and `dirf attempt scope --clear` removes
// the boundary.

const CLI = join(process.cwd(), "src", "cli.js");
const TIMEOUT = 30_000;

function run(args, env, cwd, input) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", timeout: TIMEOUT, input, env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return result;
}

function scopedAttemptRepo() {
  const home = mkdtempSync(join(tmpdir(), "dirf-scopeguard-home-"));
  const repo = mkdtempSync(join(tmpdir(), "dirf-scopeguard-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: repo, timeout: TIMEOUT });
  const env = { DIRF_HOME: home };
  assert.equal(run(["setup", repo], env, repo).status, 0);
  const attempt = JSON.parse(run(["build", "scoped", "stay in scope", "--path", repo, "--json"], env, repo).stdout).attempt;
  assert.equal(run(["resume", attempt.id, "--path", repo], env, repo).status, 0);
  return { env, repo, attempt, home };
}

function guard(repo, env, filePath) {
  const payload = JSON.stringify({ cwd: repo, tool_name: "Edit", tool_input: { file_path: join(repo, filePath) } });
  const out = run(["state", "guard", "--hook"], env, repo, payload);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

test("a declared scope lets the guard deny out-of-scope edits and allow in-scope ones", () => {
  const { env, repo, attempt } = scopedAttemptRepo();
  const set = run(["attempt", "scope", attempt.id, "--paths", "src/**,docs/**", "--path", repo], env, repo);
  assert.equal(set.status, 0, set.stderr);

  assert.equal(guard(repo, env, join("src", "a.js")), "", "in-scope edits pass silently");
  assert.equal(guard(repo, env, join("docs", "deep", "x.md")), "", "nested in-scope edits pass");
  const denied = guard(repo, env, "package.json");
  const decision = JSON.parse(denied).hookSpecificOutput;
  assert.equal(decision.permissionDecision, "deny");
  assert.match(decision.permissionDecisionReason, /declared scope/);
  assert.match(decision.permissionDecisionReason, /src\/\*\*/);
});

test("the declared scope is visible in attempt output and clear removes it", () => {
  const { env, repo, attempt } = scopedAttemptRepo();
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  const shown = JSON.parse(run(["state", "get-attempt", attempt.id, "--path", repo, "--json"], env, repo).stdout);
  assert.deepEqual(shown.scope, { paths: ["src/**"] });

  const cleared = run(["attempt", "scope", attempt.id, "--clear", "--path", repo], env, repo);
  assert.equal(cleared.status, 0, cleared.stderr);
  const after = JSON.parse(run(["state", "get-attempt", attempt.id, "--path", repo, "--json"], env, repo).stdout);
  assert.equal(after.scope, null);
  assert.equal(guard(repo, env, "package.json"), "", "a cleared scope guards nothing extra");
});

test("a malformed stored scope is no scope: the guard fails open", () => {
  const { env, repo, attempt, home } = scopedAttemptRepo();
  process.env.DIRF_HOME = home;
  const slug = resolveProject(repo).slug;
  const path = join(storeProjectDir(slug), "attempts", attempt.id, "attempt.json");
  const stored = JSON.parse(readFileSync(path, "utf8"));
  stored.scope = { paths: "src" };
  writeFileSync(path, JSON.stringify(stored, null, 2));
  assert.equal(guard(repo, env, "package.json"), "", "a scope that is not a path list enforces nothing");
  assert.equal(guard(repo, env, join("src", "a.js")), "");
});

test("attempt scope validates its input", () => {
  const { env, repo, attempt } = scopedAttemptRepo();
  const blank = run(["attempt", "scope", attempt.id, "--paths", ",,,", "--path", repo], env, repo);
  assert.notEqual(blank.status, 0);
  assert.match(blank.stderr, /--paths requires at least one non-empty path/);
  const unknown = run(["attempt", "scope", "no-such-attempt", "--paths", "src/**", "--path", repo], env, repo);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /No DIRF attempt/);
});
