// Declared attempt scope: an optional per-attempt path boundary that the
// opt-in PreToolUse edit guard enforces. The scope is declared on the attempt
// record before work starts, so the boundary comes from DIRF state, not from
// task prose. Matching fails open: a malformed scope enforces nothing, the
// same rule cmdStateGuard applies to its own errors.

import { realpathSync } from "node:fs";
import { isAbsolute, posix, win32 } from "node:path";

const WILDCARD_RE = /[*?]/;
const REGEX_SPECIAL_RE = /[.*+?^${}()|[\]\\]/;

// The minimal glob grammar: `*` stays inside one path segment, `?` matches one
// character, `**` crosses segments. `**/` also matches zero directories, so
// `src/**/*.js` covers `src/a.js` and `src/a/b.js`. Everything else is literal.
export function globToRegExp(glob) {
  let pattern = "";
  let i = 0;
  while (i < glob.length) {
    const char = glob[i];
    if (char === "*") {
      let j = i;
      while (glob[j] === "*") j++;
      if (j - i >= 2) {
        if (glob[j] === "/") { pattern += "(?:.*/)?"; i = j + 1; }
        else { pattern += ".*"; i = j; }
      } else { pattern += "[^/]*"; i++; }
    } else if (char === "?") {
      pattern += "[^/]";
      i++;
    } else {
      pattern += char.replace(REGEX_SPECIAL_RE, "\\$&");
      i++;
    }
  }
  return new RegExp(`^${pattern}$`);
}

// A scope enforces only when it is a non-empty list of non-empty strings. One
// bad entry voids the whole declaration: half-enforced boundaries are worse
// than none. Entries come back trimmed.
export function declaredScopePaths(attempt) {
  const paths = attempt?.scope?.paths;
  if (!Array.isArray(paths) || !paths.length) return null;
  const trimmed = paths.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
  if (trimmed.some((entry) => !entry)) return null;
  return trimmed;
}

// A scope pattern names a path relative to the checkout, with forward slashes.
// Normalize the spellings that mean the same thing (`./src/**`, `src\**`,
// `src/`), and refuse the ones that can never match a relative target: an
// absolute path, or `..` leaving the checkout. A stored pattern like that
// denies every edit while looking enforced.
export function normalizeScopePattern(pattern) {
  const text = String(pattern).trim();
  const unified = text.replace(/\\/g, "/").replace(/\/+$/, "");
  if (isAbsolute(text) || /^[a-zA-Z]:($|\/)/.test(unified) || unified.startsWith("/")) {
    throw new Error(`scope pattern ${JSON.stringify(text)} must be relative to the checkout`);
  }
  const segments = unified.split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length) throw new Error("scope pattern must name a path inside the checkout");
  if (segments.includes("..")) {
    throw new Error(`scope pattern ${JSON.stringify(text)} must stay inside the checkout`);
  }
  return segments.join("/");
}

function pathMatches(path, pattern, foldCase) {
  const target = foldCase ? path.toLowerCase() : path;
  const glob = foldCase ? pattern.toLowerCase() : pattern;
  if (globToRegExp(glob).test(target)) return true;
  // A wildcard-free pattern also covers everything under the named directory,
  // so `docs` means the docs tree, not just a file literally called docs.
  if (!WILDCARD_RE.test(glob)) return target === glob || target.startsWith(`${glob}/`);
  return false;
}

// The edit target may not exist yet, so resolve the real path of its nearest
// existing ancestor and append the segments below it. A path that no ancestor
// can resolve is used as given.
function realPath(path, paths) {
  let current = path;
  const tail = [];
  for (;;) {
    try { return paths.join(realpathSync(current), ...tail); } catch { /* not there yet */ }
    const parent = paths.dirname(current);
    if (parent === current) return path;
    tail.unshift(paths.basename(current));
    current = parent;
  }
}

// One decision for the guard: is this edit inside the attempt's declared
// scope? The target is judged relative to the checkout with host-aware path
// identity, the same rules ownership applies one step earlier: the real path,
// so a symlink or junction to the checkout is the checkout, with letter case
// folded only where the file system ignores it. A hook path spelled
// differently from git's canonical answer still names the same file. No
// scope, or a malformed one, allows everything. `platform` defaults to the
// host and exists so both path rules can be tested on any machine.
export function scopeDecision(attempt, filePath, checkoutRoot, { platform = process.platform } = {}) {
  const patterns = declaredScopePaths(attempt);
  if (!patterns) return { allowed: true, reason: null };
  const paths = platform === "win32" ? win32 : posix;
  const foldCase = platform === "win32" || platform === "darwin";
  const canonical = (path) => {
    const real = realPath(path, paths);
    return foldCase ? real.toLowerCase() : real;
  };
  let target = null;
  if (filePath) {
    // Only the host's own separator separates: on POSIX a backslash is an
    // ordinary character, so `src\x.js` is a root-level file, not `src/x.js`.
    const relativePath = paths.relative(canonical(checkoutRoot), canonical(filePath)).split(paths.sep).join("/");
    if (relativePath && !paths.isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith("../")) {
      target = relativePath;
    }
  }
  if (target === null) {
    return {
      allowed: false,
      reason: `edit target is outside this checkout while attempt ${attempt?.id || "?"} declares the scope (${patterns.join(", ")})`,
    };
  }
  if (patterns.some((pattern) => pathMatches(target, pattern, foldCase))) return { allowed: true, reason: null };
  return {
    allowed: false,
    reason: `edit target "${target}" is outside the declared scope of attempt ${attempt?.id || "?"} (${patterns.join(", ")})`,
  };
}
