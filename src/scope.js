// Declared attempt scope: an optional per-attempt path boundary that the
// opt-in PreToolUse edit guard enforces. The scope is declared on the attempt
// record before work starts, so the boundary comes from DIRF state, not from
// task prose. Matching fails open: a malformed scope enforces nothing, the
// same rule cmdStateGuard applies to its own errors.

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

function pathMatches(path, pattern) {
  if (globToRegExp(pattern).test(path)) return true;
  // A wildcard-free pattern also covers everything under the named directory,
  // so `docs` means the docs tree, not just a file literally called docs.
  if (!WILDCARD_RE.test(pattern)) return path === pattern || path.startsWith(`${pattern}/`);
  return false;
}

// One decision for the guard: is this edit inside the attempt's declared
// scope? Paths are judged relative to the checkout and normalized to forward
// slashes before matching. No scope, or a malformed one, allows everything.
export function scopeDecision(attempt, filePath, checkoutRoot) {
  const patterns = declaredScopePaths(attempt);
  if (!patterns) return { allowed: true, reason: null };
  const relative = filePath
    ? filePath.replace(/\\/g, "/")
    : "";
  const checkout = checkoutRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  let target = relative.startsWith(`${checkout}/`) || relative === checkout
    ? relative.slice(checkout.length + 1)
    : null;
  if (target === null || target === "" || target.startsWith("../")) {
    return {
      allowed: false,
      reason: `edit target is outside this checkout while attempt ${attempt?.id || "?"} declares the scope (${patterns.join(", ")})`,
    };
  }
  if (patterns.some((pattern) => pathMatches(target, pattern))) return { allowed: true, reason: null };
  return {
    allowed: false,
    reason: `edit target "${target}" is outside the declared scope of attempt ${attempt?.id || "?"} (${patterns.join(", ")})`,
  };
}
