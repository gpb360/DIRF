import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// End to end: an attempt declares scope.paths before work starts, the opt-in
// PreToolUse edit guard denies edits outside the declared scope, unscoped or
// malformed scopes change nothing, and `dirf attempt scope --clear` removes
// the boundary. A scope written into the store by hand follows the same rule.

const CLI = join(process.cwd(), "src", "cli.js");
const TIMEOUT = 30_000;

function run(args, env, cwd, input) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", timeout: TIMEOUT, input, env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return result;
}

// A configured repository with an attempt that owns the checkout. The store
// and the repository are temporary; they are removed when the test ends.
function scopedAttemptRepo(t) {
  const home = mkdtempSync(join(tmpdir(), "dirf-scopeguard-home-"));
  const repo = mkdtempSync(join(tmpdir(), "dirf-scopeguard-repo-"));
  t.after(() => {
    // Remove the repository first: a junction in the store can point at it.
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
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

// Write a scope straight into the store, past the CLI and its validation.
function handWriteScope(env, repo, attempt, paths) {
  // `state which` prints the store's handoff path for this checkout; the
  // attempt records sit beside it.
  const which = run(["state", "which", "--path", repo], env, repo).stdout;
  const handoff = which.split(/\r?\n/).find((line) => line.startsWith("handoff: "));
  const record = join(handoff.slice("handoff: ".length), "..", "attempts", attempt.id, "attempt.json");
  const stored = JSON.parse(readFileSync(record, "utf8"));
  stored.scope = { paths };
  writeFileSync(record, JSON.stringify(stored, null, 2));
}

test("the guard allows an in-scope edit whose path is spelled with another drive-letter case", { skip: process.platform !== "win32" }, t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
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

test("the guard denies an edit through a junction to nowhere, because the write lands outside the checkout", { skip: process.platform !== "win32" }, t => {
  const { env, repo, attempt, home } = scopedAttemptRepo(t);
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  // The link's name sits inside the scope. Its target does not exist yet.
  symlinkSync(join(home, "not-created-yet"), join(repo, "src", "escape"), "junction");
  const denied = JSON.parse(guard(repo, env, join("src", "escape", "new.js"))).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /outside this checkout/);
});

test("the guard judges an edit made through a junction to the checkout by its real path", { skip: process.platform !== "win32" }, t => {
  const { env, repo, attempt, home } = scopedAttemptRepo(t);
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  const link = join(home, "junction-to-repo");
  symlinkSync(repo, link, "junction");
  assert.equal(guardSpelled(env, link, join(link, "src", "a.js")), "", "an in-scope edit through the junction passes");
  const denied = JSON.parse(guardSpelled(env, link, join(link, "package.json"))).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /declared scope/);
});

test("a declared scope lets the guard deny out-of-scope edits and allow in-scope ones", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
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

test("the declared scope is visible in attempt output and clear removes it", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
  run(["attempt", "scope", attempt.id, "--paths", "src/**", "--path", repo], env, repo);
  const shown = JSON.parse(run(["state", "get-attempt", attempt.id, "--path", repo, "--json"], env, repo).stdout);
  assert.deepEqual(shown.scope, { paths: ["src/**"] });

  const cleared = run(["attempt", "scope", attempt.id, "--clear", "--path", repo], env, repo);
  assert.equal(cleared.status, 0, cleared.stderr);
  const after = JSON.parse(run(["state", "get-attempt", attempt.id, "--path", repo, "--json"], env, repo).stdout);
  assert.equal(after.scope, null);
  assert.equal(guard(repo, env, "package.json"), "", "a cleared scope guards nothing extra");
});

test("a scope written by hand is normalized before the guard enforces it", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
  // The CLI would have stored these as `src` and `docs`.
  handWriteScope(env, repo, attempt, ["./src/", "docs\\"]);
  assert.deepEqual(scopeOf(env, repo, attempt), { paths: ["src", "docs"] }, "the boundary in force is shown, not the stored text");
  assert.equal(guard(repo, env, join("src", "a.js")), "", "an in-scope edit passes");
  assert.equal(guard(repo, env, join("docs", "deep", "x.md")), "");
  const denied = JSON.parse(guard(repo, env, "package.json")).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /declared scope/);
});

test("a stored pattern the CLI would refuse is no scope: the guard fails open", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
  handWriteScope(env, repo, attempt, ["src/**", "C:\\repo\\src\\**"]);
  assert.equal(scopeOf(env, repo, attempt), null, "no boundary is in force");
  assert.equal(guard(repo, env, "package.json"), "", "a pattern that can never match denies nothing");
  assert.equal(guard(repo, env, join("src", "a.js")), "");
});

test("a malformed stored scope is no scope: the guard fails open", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
  handWriteScope(env, repo, attempt, "src");
  assert.equal(guard(repo, env, "package.json"), "", "a scope that is not a path list enforces nothing");
  assert.equal(guard(repo, env, join("src", "a.js")), "");
});

test("attempt scope validates its input", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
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

test("a name that starts with a double dash is declared with a leading ./, and a comma in a name with ?", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
  const set = run(["attempt", "scope", attempt.id, "--paths", "./--weird,src/a?b.js", "--path", repo], env, repo);
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(scopeOf(env, repo, attempt), { paths: ["--weird", "src/a?b.js"] });
  assert.equal(guard(repo, env, join("--weird", "a.js")), "", "the double-dash name is in scope");
  assert.equal(guard(repo, env, join("src", "a,b.js")), "", "`?` stands for the comma in the file name");
  const usage = run(["attempt", "scope", attempt.id, "--path", repo], env, repo);
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /write \? for a comma inside a name/);
  assert.match(usage.stderr, /\.\/ before a name that starts with --/);
});

test("attempt scope stores patterns in one spelling and refuses the ones that can never match", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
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

test("attempt scope takes either --paths or --clear, never both", t => {
  const { env, repo, attempt } = scopedAttemptRepo(t);
  const both = run(["attempt", "scope", attempt.id, "--clear", "--paths", "src/**", "--path", repo], env, repo);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /not both/);
  assert.equal(scopeOf(env, repo, attempt), null, "nothing was written");
});
