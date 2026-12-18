import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

// The same edit, delivered from a working directory and path spelled
// differently from the canonical checkout.
function guardSpelled(env, cwd, filePath) {
  const payload = JSON.stringify({ cwd, tool_name: "Edit", tool_input: { file_path: filePath } });
  const out = run(["state", "guard", "--hook"], env, cwd, payload);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

function scopeOf(env, repo, attempt) {
  return JSON.parse(run(["state", "get-attempt", attempt.id, "--path", repo, "--json"], env, repo).stdout).scope;
}

test("the guard allows an in-scope edit whose path is spelled with another drive-letter case", { skip: process.platform !== "win32" }, t => {
  const { env, repo, attempt } = scopedAttemptRepo();
  if (!/^[a-zA-Z]:/.test(repo)) {
    t.skip("the temporary path is not on a drive letter");
    return;
  }
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  // Re-case the drive letter whichever way the temporary path spells it.
  const recased = /^[a-z]/.test(repo)
    ? repo.replace(/^[a-z]/, (letter) => letter.toUpperCase())
    : repo.replace(/^[A-Z]/, (letter) => letter.toLowerCase());
  assert.notEqual(recased, repo);
  // Ownership passes on the case-folded identity; the scope must not then
  // deny the same edit as outside the checkout.
  assert.equal(guardSpelled(env, recased, join(recased, "src", "a.js")), "");
  const denied = JSON.parse(guardSpelled(env, recased, join(recased, "package.json"))).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny", "the scope still applies to an out-of-scope edit");
});

test("the guard denies an edit through a junction to nowhere, because the write lands outside the checkout", { skip: process.platform !== "win32" }, () => {
  const { env, repo, attempt, home } = scopedAttemptRepo();
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  // The link's name sits inside the scope. Its target does not exist yet.
  symlinkSync(join(home, "not-created-yet"), join(repo, "src", "escape"), "junction");
  const denied = JSON.parse(guard(repo, env, join("src", "escape", "new.js"))).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /outside this checkout/);
});

test("the guard judges an edit made through a junction to the checkout by its real path", { skip: process.platform !== "win32" }, () => {
  const { env, repo, attempt, home } = scopedAttemptRepo();
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  const link = join(home, "junction-to-repo");
  symlinkSync(repo, link, "junction");
  assert.equal(guardSpelled(env, link, join(link, "src", "a.js")), "", "an in-scope edit through the junction passes");
  const denied = JSON.parse(guardSpelled(env, link, join(link, "package.json"))).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /declared scope/);
});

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
  // A --prefixed token after --paths is a mis-ordered flag (the documented
  // --clear invocation, misspelled), not a pattern. Storing it would arm a
  // scope that matches nothing and deny every edit.
  const flag = run(["attempt", "scope", attempt.id, "--paths", "--clear", "--path", repo], env, repo);
  assert.notEqual(flag.status, 0);
  assert.match(flag.stderr, /--paths requires a value/);
  assert.equal(scopeOf(env, repo, attempt), null, "nothing was written");
});

test("attempt scope stores patterns in one spelling and refuses the ones that can never match", () => {
  const { env, repo, attempt } = scopedAttemptRepo();
  // A trailing comma names nothing and is dropped; the rest are normalized.
  const set = run(["attempt", "scope", attempt.id, "--paths", "./src/**,docs\\ ,src/,", "--path", repo], env, repo);
  assert.equal(set.status, 0, set.stderr);
  const expected = { paths: ["src/**", "docs", "src"] };
  assert.deepEqual(scopeOf(env, repo, attempt), expected);

  // An absolute path, or one that leaves the checkout, could never match a
  // checkout-relative target: storing it would deny every edit.
  for (const [pattern, message] of [["C:\\repo\\src\\**", /must be relative to the checkout/], ["../other/**", /must stay inside the checkout/]]) {
    const refused = run(["attempt", "scope", attempt.id, "--paths", pattern, "--path", repo], env, repo);
    assert.notEqual(refused.status, 0, pattern);
    assert.match(refused.stderr, message);
  }
  assert.deepEqual(scopeOf(env, repo, attempt), expected, "a refused write leaves the stored scope as it was");
});

test("attempt scope takes either --paths or --clear, never both", () => {
  const { env, repo, attempt } = scopedAttemptRepo();
  const both = run(["attempt", "scope", attempt.id, "--clear", "--paths", "src/**", "--path", repo], env, repo);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /not both/);
  assert.equal(scopeOf(env, repo, attempt), null, "nothing was written");
});
