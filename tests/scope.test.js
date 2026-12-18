import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredScopePaths, globToRegExp, normalizeScopePattern, scopeDecision } from "../src/scope.js";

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
  assert.deepEqual(declaredScopePaths({ scope: { paths: [" src/ ", "docs/**"] } }), ["src", "docs/**"], "entries are trimmed and normalized, as on write");
});

test("declaredScopePaths applies the write-time rule to a stored scope", () => {
  // A scope written by hand, past the CLI, is normalized before it is
  // enforced: the spellings the CLI folds mean the same boundary here.
  assert.deepEqual(declaredScopePaths({ scope: { paths: ["./src/", "docs\\"] } }), ["src", "docs"]);
  // One entry the write path would refuse voids the whole declaration.
  for (const paths of [["src/**", "C:\\repo\\src\\**"], ["../x/**"], ["/src/**"]]) {
    assert.equal(declaredScopePaths({ scope: { paths } }), null, JSON.stringify(paths));
  }
});

test("scopeDecision enforces a hand-written spelling as the CLI would have stored it", () => {
  const attempt = { id: "a1", scope: { paths: ["./src/"] } };
  assert.equal(scopeDecision(attempt, "E:/repo/src/a.js", "E:/repo").allowed, true, "a leading ./ and a trailing slash still name the src tree");
  // A pattern that can never match is no scope, not a boundary that denies
  // every edit.
  const dead = { id: "a1", scope: { paths: ["C:\\repo\\src\\**"] } };
  assert.equal(scopeDecision(dead, "E:/repo/package.json", "E:/repo").allowed, true);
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

// `platform` is an input, so both path rules are exercised on whatever
// machine runs the suite. CI is Linux; a developer may be on Windows.
test("scopeDecision judges Windows separators with the Windows path rules", () => {
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  assert.equal(scopeDecision(attempt, "E:\\repo\\src\\a.js", "E:\\repo", { platform: "win32" }).allowed, true, "windows paths match forward-slash globs");
  assert.equal(scopeDecision(attempt, "E:/repo/src/a.js", "E:\\repo", { platform: "win32" }).allowed, true, "either separator on either side");
  assert.equal(scopeDecision(attempt, "e:\\REPO\\src\\a.js", "E:/repo", { platform: "win32" }).allowed, true, "letter case does not turn an in-scope edit away");
});

test("scopeDecision folds letter case only where the file system ignores it", () => {
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  for (const platform of ["win32", "darwin"]) {
    // A hook path spelled with another case still names the same file.
    assert.equal(scopeDecision(attempt, "/Repo/SRC/a.js", "/repo", { platform }).allowed, true, platform);
    // A pattern in another case still covers the tree.
    assert.equal(scopeDecision({ ...attempt, scope: { paths: ["SRC/**"] } }, "/repo/src/a.js", "/repo", { platform }).allowed, true, platform);
  }
  // On a case-sensitive file system these are different paths.
  assert.equal(scopeDecision(attempt, "/Repo/src/a.js", "/repo", { platform: "linux" }).allowed, false, "another case of the checkout is outside it");
  assert.equal(scopeDecision(attempt, "/repo/SRC/a.js", "/repo", { platform: "linux" }).allowed, false, "another case of the scope is outside it");
});

test("scopeDecision treats a backslash as an ordinary character on POSIX", () => {
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  // POSIX resolves `src\x.js` to a root-level file name, not to `src/x.js`.
  assert.equal(scopeDecision(attempt, "/repo/src\\x.js", "/repo", { platform: "linux" }).allowed, false);
  assert.equal(scopeDecision(attempt, "/repo/src\\..\\package.json", "/repo", { platform: "linux" }).allowed, false);
  assert.equal(scopeDecision(attempt, "/repo/src/x.js", "/repo", { platform: "linux" }).allowed, true, "the host's own separator still separates");
});

test("scopeDecision follows a link to the checkout and judges the real path", t => {
  const home = mkdtempSync(join(tmpdir(), "dirf-scope-real-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const checkout = join(home, "Checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  const link = join(home, "link-to-checkout");
  symlinkSync(checkout, link, linkType);
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  // The hook names the file through the link, and the file does not exist yet.
  assert.equal(scopeDecision(attempt, join(link, "src", "new.js"), checkout).allowed, true);
  assert.equal(scopeDecision(attempt, join(link, "package.json"), checkout).allowed, false, "still judged against the scope");
  // A path that leaves the checkout through a link is outside it.
  const elsewhere = join(home, "elsewhere");
  mkdirSync(join(elsewhere, "src"), { recursive: true });
  symlinkSync(elsewhere, join(checkout, "src", "out"), linkType);
  const through = scopeDecision(attempt, join(checkout, "src", "out", "x.js"), checkout);
  assert.equal(through.allowed, false);
  assert.match(through.reason, /outside this checkout/);
});

test("scopeDecision judges a link to nowhere by where it points, not by its name", t => {
  const home = mkdtempSync(join(tmpdir(), "dirf-scope-dangling-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const checkout = join(home, "Checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  const attempt = { id: "a1", scope: { paths: ["src/**"] } };
  // None of the targets exist yet, so each link resolves to nothing. An edit
  // through one still lands at that target.
  symlinkSync(join(home, "outside"), join(checkout, "src", "escape"), linkType);
  const escaped = scopeDecision(attempt, join(checkout, "src", "escape", "new.js"), checkout);
  assert.equal(escaped.allowed, false);
  assert.match(escaped.reason, /outside this checkout/);
  symlinkSync(join(checkout, "docs"), join(checkout, "src", "tospec"), linkType);
  const outOfScope = scopeDecision(attempt, join(checkout, "src", "tospec", "new.md"), checkout);
  assert.equal(outOfScope.allowed, false, "a target inside the checkout but outside the scope");
  assert.match(outOfScope.reason, /outside the declared scope/);
  symlinkSync(join(checkout, "src", "real"), join(checkout, "src", "alias"), linkType);
  const inScope = scopeDecision(attempt, join(checkout, "src", "alias", "new.js"), checkout);
  assert.equal(inScope.allowed, true, "a target inside the scope is in scope");
});

test("normalizeScopePattern keeps the spellings that mean the same scope", () => {
  assert.equal(normalizeScopePattern("./src/**"), "src/**", "a leading ./ is dropped");
  assert.equal(normalizeScopePattern("src/"), "src", "a trailing slash is dropped");
  assert.equal(normalizeScopePattern("src\\**"), "src/**", "Windows separators are folded");
  assert.equal(normalizeScopePattern(" docs "), "docs", "trimmed");
  assert.equal(normalizeScopePattern("src//deep/."), "src/deep", "empty and . segments are dropped");
  assert.equal(normalizeScopePattern("**"), "**");
});

test("normalizeScopePattern refuses a pattern that can never match", () => {
  // `C:src` is drive-relative: it names a path on that drive, not in the checkout.
  for (const pattern of ["C:\\repo\\src\\**", "C:src\\**", "/src/**", "\\\\server\\share\\src", "c:"]) {
    assert.throws(() => normalizeScopePattern(pattern), /must be relative to the checkout/, pattern);
  }
  for (const pattern of ["..", "../other/**", "src/../a"]) {
    assert.throws(() => normalizeScopePattern(pattern), /must stay inside the checkout/, pattern);
  }
  for (const pattern of ["", "   ", "./", "."]) {
    assert.throws(() => normalizeScopePattern(pattern), /must name a path inside the checkout/, JSON.stringify(pattern));
  }
});
