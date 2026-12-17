import { test } from "node:test";
import assert from "node:assert/strict";
import { declaredScopePaths, globToRegExp, scopeDecision } from "../src/scope.js";

// Declared attempt scope: an optional per-attempt path boundary enforced by the
// opt-in edit guard. "Defined before the agent runs" comes from the attempt
// record, not from task prose. A malformed scope is no scope: the guard fails
// open, consistent with cmdStateGuard's own error rule.

test("globToRegExp anchors and translates the minimal glob grammar", () => {
  assert.ok(globToRegExp("src/*.js").test("src/a.js"), "* stays in one segment");
  assert.ok(!globToRegExp("src/*.js").test("src/a/b.js"), "* does not cross separators");
  assert.ok(globToRegExp("src/**/*.js").test("src/a.js"), "**/ also matches zero directories");
  assert.ok(globToRegExp("src/**/*.js").test("src/a/b.js"), "**/ crosses directories");
  assert.ok(globToRegExp("docs/**/*.md").test("docs/x/deep/y.md"));
  assert.ok(globToRegExp("a?c.js").test("abc.js"), "? matches one character");
  assert.ok(!globToRegExp("a?c.js").test("ac.js"));
  assert.ok(globToRegExp("src/**").test("src/anything/deep.txt"), "trailing ** matches everything below");
  assert.ok(!globToRegExp("a+(b).js").test("aaabbb.js"), "regex specials stay literal");
  assert.ok(globToRegExp("a+(b).js").test("a+(b).js"));
});

test("declaredScopePaths accepts only a non-empty array of non-empty strings", () => {
  assert.equal(declaredScopePaths({}), null, "no scope declared");
  assert.equal(declaredScopePaths({ scope: null }), null);
  assert.equal(declaredScopePaths({ scope: {} }), null, "paths absent");
  assert.equal(declaredScopePaths({ scope: { paths: [] } }), null, "empty paths declare nothing");
  assert.equal(declaredScopePaths({ scope: { paths: "src" } }), null, "a string is not a list");
  assert.equal(declaredScopePaths({ scope: { paths: ["src", ""] } }), null, "one bad entry voids the scope");
  assert.equal(declaredScopePaths({ scope: { paths: ["src", 42] } }), null, "a non-string voids the scope");
  assert.deepEqual(declaredScopePaths({ scope: { paths: [" src/ ", "docs/**"] } }), ["src/", "docs/**"], "entries are trimmed");
});

test("scopeDecision allows everything when no enforceable scope is declared", () => {
  const root = "E:/repo";
  assert.deepEqual(scopeDecision({ id: "a1" }, "E:/repo/src/a.js", root), { allowed: true, reason: null });
  assert.deepEqual(scopeDecision({ id: "a1", scope: { paths: [] } }, "E:/repo/src/a.js", root), { allowed: true, reason: null });
});

test("scopeDecision enforces wildcard and prefix patterns relative to the checkout", () => {
  const root = "E:/repo";
  const attempt = { id: "a1", scope: { paths: ["src/**", "docs"] } };
  assert.equal(scopeDecision(attempt, "E:/repo/src/a.js", root).allowed, true);
  assert.equal(scopeDecision(attempt, "E:/repo/src/deep/a.js", root).allowed, true);
  assert.equal(scopeDecision(attempt, "E:/repo/docs/x.md", root).allowed, true, "a wildcard-free pattern covers the directory tree");
  assert.equal(scopeDecision(attempt, "E:/repo/docs", root).allowed, true, "the directory itself is in scope");
  assert.equal(scopeDecision(attempt, "E:/repo/package.json", root).allowed, false);
  assert.equal(scopeDecision(attempt, "E:/repo/srcx/a.js", root).allowed, false, "a longer name is not the scoped directory");
});

test("scopeDecision denies paths that leave the checkout and names the scope on deny", () => {
  const root = "E:/repo";
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  const outside = scopeDecision(attempt, "E:/other/pkg.json", root);
  assert.equal(outside.allowed, false, "an edit outside the checkout can never be in scope");
  const denied = scopeDecision(attempt, "E:/repo/package.json", root);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /a1/);
  assert.match(denied.reason, /src\/\*\*/);
});

test("scopeDecision normalizes separators before matching", () => {
  const root = "E:\\repo";
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  assert.equal(scopeDecision(attempt, "E:\\repo\\src\\a.js", root).allowed, true, "windows paths match forward-slash globs");
});
