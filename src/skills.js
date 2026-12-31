// Agnostic skill discovery + resolver. Node built-ins only.
//
// The kit never hardcodes skills. This module scans the host environment for
// installed skill folders (there can be several), builds an index of what's
// actually present, and resolves the curated registry references against it.
//
// A referenced skill that isn't installed is normally flagged "recommended".
// Explicit human routers fail closed later in flow assembly when one of their
// declared model dependencies is unavailable; partially running a named router
// would misrepresent the workflow the user selected.
//
// Discovery is broadened to fix blind spots from the parent repo:
//   - read SKILL.md first, fall back to skill.json then README.md frontmatter
//     (catches skills like ui-ux-pro-max that ship no SKILL.md)
//   - scan ~/.zcode/.../skills roots too (catches skills like superpowers)
import { readFileSync, readdirSync, statSync, realpathSync, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { loadJson, SKILLS, ROOT, isMaterializedCopy } from "./paths.js";
import { loadUnit } from "./folders.js";
import { legacyStoreHome, storeHome } from "./state.js";

// Home roots (resolved at call time). By default only the running host's own
// roots are scanned: `.agents/skills` (shared by Claude and Codex) plus the
// host's root. Another host's copy of a same-name skill can differ, and
// binding it gives the agent instructions its host never loaded. An unknown
// host keeps the three host roots. Scope "all" adds every root and the zcode
// cache, whose versioned plugin dirs nest skills, so it recurses.
// Order matters: a later root wins a name clash, so the host root is last.
const HOST_HOME_ROOTS = {
  claude: [".agents/skills", ".claude/skills"],
  codex: [".agents/skills", ".codex/skills"],
};
const ZCODE_CACHE = ".zcode/cli/plugins/cache";
const HOST_ROOT_NAMES = [".agents/skills", ".codex/skills", ".claude/skills"];
const PROJECT_ROOT_NAMES = [...HOST_ROOT_NAMES, "skills"];

// Candidate files inside a skill folder, in priority order.
const SKILL_FILES = ["SKILL.md", "skill.json", "README.md"];
const FM_RE = /^([A-Za-z0-9_-]+):\s*(.*)$/;

export const SKILL_STATUS = Object.freeze({
  installed: "installed",
  incomplete: "incomplete",
  recommended: "recommended",
  fallback: "fallback",
  missing: "missing",
});
export const SNAPSHOT_SKILL_STATUSES = Object.freeze([
  SKILL_STATUS.installed,
  SKILL_STATUS.incomplete,
  SKILL_STATUS.recommended,
  SKILL_STATUS.fallback,
]);

export function skillIsIncomplete(skill) {
  return typeof skill === "string"
    ? skill === SKILL_STATUS.incomplete
    : skill?.readiness === SKILL_STATUS.incomplete || skill?.status === SKILL_STATUS.incomplete;
}

export function missingSkillFiles(skill) {
  return Array.isArray(skill?.missing_files) ? skill.missing_files : [];
}

// The kit ships zero installed skills. Anything under the kit's own skills/
// folder is a bundled fallback — never part of the host's installed index.
const BUNDLED_DIR = join(ROOT, "skills");

// Same contract for agents: the kit's agents/ folder is a bundled fallback
// roster, never part of the host's installed index.
const BUNDLED_AGENTS_DIR = join(ROOT, "agents");
const AGENT_ROOT_NAMES = [".agents/agents", ".codex/agents", ".claude/agents"];

export function detectSkillHost(env = process.env) {
  // Session-scoped markers only, matching `attempt observe` host detection.
  const named = String(env.DIRF_HARNESS || "").toLowerCase();
  if (named === "claude" || named === "claude-code") return "claude";
  if (named === "codex") return "codex";
  if (env.CODEX_THREAD_ID) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  return null;
}

function scanOptions({ home = homedir(), host = detectSkillHost(), scope = process.env.DIRF_SKILLS_SCOPE } = {}) {
  if (scope !== undefined && scope !== "" && scope !== "host" && scope !== "all") {
    throw new Error(`skills scope must be "host" or "all", got "${scope}"`);
  }
  return { home, host, scope: scope || "host" };
}

function homeRootNames(host, scope) {
  const own = HOST_HOME_ROOTS[host] || HOST_ROOT_NAMES;
  if (scope !== "all") return own;
  const others = HOST_ROOT_NAMES.filter((name) => !own.includes(name));
  return [...others, ZCODE_CACHE, ...own];
}

function projectRootNames(host) {
  // Same host-last order as the home roots, so the host's project copy wins.
  // The plain skills/ folder comes first: it holds sources, not host installs.
  const own = HOST_HOME_ROOTS[host] || HOST_ROOT_NAMES;
  return ["skills", ...HOST_ROOT_NAMES.filter((name) => !own.includes(name)), ...own];
}

function skillRoots(projectRoot, { home, host, scope }) {
  // Return all skill scan roots that exist on disk, lowest priority first.
  // projectRoot null/undefined defaults to ROOT (the kit's own roots). A given
  // projectRoot also gets its nested <root>/X/skills folders, right after the
  // plain skills/ folder: they hold sources too, so the host's copy beats them.
  const nested = projectRoot ? findSkillFolders(projectRoot) : [];
  if (!projectRoot) projectRoot = ROOT;
  const roots = [];
  for (const name of homeRootNames(host, scope)) {
    const candidate = join(home, name);
    if (isDir(candidate)) roots.push(candidate);
  }
  for (const name of projectRootNames(host)) {
    const candidate = join(projectRoot, name);
    if (samePath(candidate, BUNDLED_DIR)) continue;
    if (isDir(candidate)) roots.push(candidate);
    if (name === "skills") roots.push(...nested);
  }
  return roots;
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function samePath(a, b) {
  // Path identity that survives Windows drive-letter case and separator
  // differences — a raw string compare would let the kit's own bundled
  // folders slip into the installed index when --path is spelled differently.
  const norm = (p) => {
    const n = String(p).replace(/\\/g, "/");
    return process.platform === "win32" ? n.toLowerCase() : n;
  };
  return norm(a) === norm(b);
}

function parseFrontmatter(text) {
  // Tolerant YAML-ish frontmatter parser (no dependency).
  const fields = {};
  if (!text.startsWith("---")) return fields;
  const end = text.indexOf("\n---", 4);
  if (end === -1) return fields;
  const lines = text.slice(4, end).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    const m = FM_RE.exec(line);
    if (!m) continue;
    const value = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    if (/^[|>][+-]?$/.test(value)) {
      // Normalize folded/literal blocks without treating indented prose
      // (including colons) as more metadata fields. Dropping non-description
      // blocks would silently empty routing vocabulary such as a multi-line
      // summary; list-shaped fields keep one comma-separated entry per line.
      const parts = [];
      while (i + 1 < lines.length && (!lines[i + 1].trim() || /^\s/.test(lines[i + 1]))) {
        parts.push(lines[++i].trim());
      }
      fields[m[1]] = m[1] === "description"
        ? parts.join(" ").replace(/\s+/g, " ").trim()
        : parts.filter(Boolean).join(", ").replace(/\s+/g, " ").trim();
    } else {
      fields[m[1]] = value;
    }
  }
  return fields;
}

function readSkillFile(path) {
  // Read a skill definition file. Returns [name, fieldsObj, bodyLineCount, body].
  // body excludes the frontmatter, so body_lines/body_chars measure the actual
  // instructions — the 500-line lint and the token budget then mean what they
  // say (L4).
  let text;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return ["", {}, 0, ""];
  }
  if (path.endsWith(".json")) {
    try {
      const data = JSON.parse(text);
      if (data && typeof data === "object") return [String(data.name || basenameDir(path)), data, 0, ""];
    } catch {
      /* fall through */
    }
    return ["", {}, 0, ""];
  }
  const fm = parseFrontmatter(text);
  // A required_files declaration the tolerant parser cannot read (block YAML
  // under metadata:, or an indented list) would silently bypass fail-closed
  // readiness. Flag it so lint surfaces the unreadable declaration instead.
  const fmEnd = text.startsWith("---") ? text.indexOf("\n---", 4) : -1;
  if (fmEnd !== -1 && /(^|\n)\s*required_files\s*:/.test(text.slice(4, fmEnd)) && !requiredFilesMetadata(fm).length) {
    fm.required_files_unreadable = true;
  }
  const body = stripFrontmatter(text);
  return [fm.name || basenameDir(path), fm, body.split(/\r?\n/).length, body];
}

function stripFrontmatter(text) {
  // Everything after the closing frontmatter fence (trimmed, matching
  // parseUnitReadme); the full text when there is no fence.
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 4);
  if (end === -1) return text;
  return text.slice(end + 4).trim();
}

// Skill bodies name their dependencies in two ways: a backticked command
// ("Run a `/grilling` session.") or a direct Skill tool call ("Call the Skill
// tool twice, for "grilling" and "domain-modeling"."). Precise by construction:
// a name counts only as a backticked slash-command, or as the quoted argument
// list of an affirmative Skill tool call, so paths and prose never do. The
// index records them so `skills scan` can resolve referenced-but-absent
// skills — DIRF's agnostic promise extended from registries to bodies.
const QUOTED_SKILL = '(?:"[a-z0-9][a-z0-9-]*"|`[a-z0-9][a-z0-9-]*`)';
const SKILL_TOOL_CALL = new RegExp(
  `(\\b(?:[Nn]ot|NOT|[Nn]ever|NEVER|[Cc]annot|(?:[Dd]on|[Cc]an)[’']t)\\s+(?:ever\\s+)?)?\\b[Cc]alls?\\s+the\\s+Skill\\s+tool(?:\\s+(?:once|twice|\\w+\\s+times))?,?\\s+(?:with|for)\\s+` +
  `(${QUOTED_SKILL}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)${QUOTED_SKILL})*)`, "g");

function bodySkillRefs(body) {
  const text = body || "";
  const refs = [...text.matchAll(/`\/([a-z0-9][a-z0-9-]*)`/g)].map((match) => match[1]);
  for (const [, negated, list] of text.matchAll(SKILL_TOOL_CALL)) {
    if (!negated) refs.push(...[...list.matchAll(/["`]([a-z0-9-]+)["`]/g)].map((match) => match[1]));
  }
  return [...new Set(refs)].sort();
}

// Tolerant boolean for frontmatter flags (yes/no/on/off/1/0/true/false — the
// Claude Code convention). Returns undefined when absent or unparseable.
function parseBool(value) {
  if (value === undefined || value === null) return undefined;
  const v = String(value).trim().replace(/^(["'])(.*)\1$/, "$2").toLowerCase();
  if (["yes", "on", "1", "true"].includes(v)) return true;
  if (["no", "off", "0", "false"].includes(v)) return false;
  return undefined;
}

function metadataList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  const text = String(value || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item).trim()).filter(Boolean);
    } catch {
      // Fall through to the tolerant comma-separated form.
    }
  }
  return text.split(",").map((item) => item.trim()).filter(Boolean);
}

function requiredFilesMetadata(metadata) {
  if (!metadata || typeof metadata !== "object") return [];
  let nested = metadata.metadata;
  if (typeof nested === "string" && nested.trim().startsWith("{")) {
    try { nested = JSON.parse(nested); } catch { nested = null; }
  }
  const declared = nested && typeof nested === "object"
    ? nested.required_files
    : metadata.required_files;
  return metadataList(declared);
}

function skillResourceReadiness(folder, metadata) {
  const requiredFiles = requiredFilesMetadata(metadata)
    .map((file) => file.replace(/\\/g, "/"));
  if (!requiredFiles.length) return {};
  let realFolder;
  try { realFolder = realpathSync(folder); } catch { return { readiness: SKILL_STATUS.incomplete, required_files: requiredFiles, missing_files: requiredFiles }; }
  const missingFiles = requiredFiles.filter((file) => {
    if (isAbsolute(file)) return true;
    const candidate = resolve(folder, file);
    const fromFolder = relative(folder, candidate).replace(/\\/g, "/");
    if (fromFolder === ".." || fromFolder.startsWith("../") || isAbsolute(fromFolder)) return true;
    try {
      // Symlinks are resolved through realpathSync like any intermediate
      // directory: an in-folder link passes containment, an escaping one is
      // caught by the same check — no special final-component rule.
      const realCandidate = realpathSync(candidate);
      const realRelative = relative(realFolder, realCandidate).replace(/\\/g, "/");
      if (realRelative === ".." || realRelative.startsWith("../") || isAbsolute(realRelative)) return true;
      return !statSync(realCandidate).isFile();
    } catch { return true; }
  });
  return {
    readiness: missingFiles.length ? SKILL_STATUS.incomplete : "ready",
    required_files: requiredFiles,
    ...(missingFiles.length ? { missing_files: missingFiles } : {}),
  };
}

export function inspectSkillReadiness(entryPath, metadata) {
  if (!entryPath) return {};
  const resolvedMetadata = metadata ?? readSkillFile(entryPath)[1];
  return skillResourceReadiness(dirname(entryPath), resolvedMetadata);
}

function codexAllowsImplicitInvocation(folder) {
  const policyFile = join(folder, "agents", "openai.yaml");
  if (!existsSync(policyFile)) return undefined;
  let text;
  try {
    text = readFileSync(policyFile, "utf-8");
  } catch {
    return undefined;
  }
  let policyIndent;
  for (const line of text.split(/\r?\n/)) {
    const content = line.trim();
    if (!content || content.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (policyIndent === undefined) {
      if (/^policy:\s*(?:#.*)?$/.test(content)) policyIndent = indent;
      continue;
    }
    if (indent <= policyIndent) return undefined;
    const match = /^allow_implicit_invocation:\s*([^#]+?)(?:\s+#.*)?$/.exec(content);
    if (match) return parseBool(match[1]);
  }
  return undefined;
}

function skillInvocation(folder, metadata) {
  const claudeHumanOnly = parseBool(typeof metadata === "object" ? metadata["disable-model-invocation"] : undefined) === true;
  return claudeHumanOnly || codexAllowsImplicitInvocation(folder) === false ? "user" : "model";
}

function collectDisclosures(folder, indexFile) {
  // Progressive disclosure: co-located files one level deep next to a skill's
  // index file (tests.md, mocking.md, scripts/, templates/) are loaded on
  // demand. Index them so rendered sets can point at them lazily — unread
  // files cost zero tokens. Excludes the index file itself, and a human-facing
  // README.md when the skill is defined by SKILL.md/skill.json (L5).
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.name !== indexFile && !(indexFile !== "README.md" && entry.name === "README.md"))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
}

function basenameDir(path) {
  // parent folder name fallback for skill identity.
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 2] || "skill";
}

export function discover(projectRoot, { invokingRoot = gitRoot(process.cwd()), ...options } = {}) {
  // Scan all roots and return an index: { skillName: { path, file, ... } }.
  // projectRoot null/undefined defaults to ROOT. Scans:
  //   1. the host's home roots + project roots (skillRoots; options pick the
  //      home dir, host, and scope "host" or "all")
  //   2. any directory named `skills` under the project root (auto-detect, so
  //      projects with non-standard layouts like `audit-runtime/skills/` are
  //      found without configuration — the agnostic principle). skillRoots
  //      scans these right after the plain skills/ folder, before host roots
  //   3. the host skill roots of the repo the agent runs in, when --path
  //      targets another repo (the "home repo" pattern). These only fill
  //      names the target and user roots lack, so the target wins a clash.
  const index = {};
  for (const root of scanRoots(projectRoot, options)) scanRoot(root, index);
  const homeRepo = {};
  for (const root of invokingRepoRoots(projectRoot || ROOT, invokingRoot)) {
    scanFlat(root, homeRepo);
  }
  for (const [name, skill] of Object.entries(homeRepo)) {
    if (!(name in index)) index[name] = skill;
  }
  return index;
}

function scanRoots(projectRoot, options) {
  return skillRoots(projectRoot, scanOptions(options));
}

function scanRoot(root, index) {
  if (root.includes("cache")) scanRecursive(root, index);
  else scanFlat(root, index);
}

export function skillClashes(projectRoot, options = {}) {
  // Same-name skills whose files differ between scanned roots. Paths list the
  // copy discover() binds first. Identical copies are not a clash.
  const copies = {};
  for (const root of scanRoots(projectRoot, options)) {
    const one = {};
    scanRoot(root, one);
    for (const [name, skill] of Object.entries(one)) {
      let text = "";
      try { text = readFileSync(join(skill.path, skill.file), "utf-8"); } catch { /* unreadable: compare as empty */ }
      (copies[name] ||= []).push({ path: skill.path, text });
    }
  }
  const index = discover(projectRoot, { ...options, invokingRoot: null });
  const clashes = [];
  for (const [name, list] of Object.entries(copies)) {
    if (new Set(list.map((copy) => copy.text)).size < 2) continue;
    const winner = index[name]?.path;
    const paths = [...new Set(list.map((copy) => copy.path))];
    paths.sort((a, b) => Number(b === winner) - Number(a === winner));
    clashes.push({ name, paths });
  }
  return clashes.sort((a, b) => a.name.localeCompare(b.name));
}

function gitRoot(start) {
  // Nearest ancestor holding .git (directory or worktree file). No git spawn.
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function invokingRepoRoots(projectRoot, invokingRoot) {
  // Only host skill folders (not a plain skills/ dir, which may be a kit's
  // bundled fallbacks) of a repo other than the target.
  if (!invokingRoot || samePath(resolve(invokingRoot), resolve(projectRoot))) return [];
  if (samePath(resolve(invokingRoot), ROOT)) return [];
  return HOST_ROOT_NAMES
    .map((name) => join(invokingRoot, name))
    .filter(isDir);
}

function findSkillFolders(projectRoot) {
  // Auto-detect any directory named `skills` under the project root (one level
  // of parent nesting: <root>/X/skills; <root>/skills is a standard root). Returns absolute
  // paths. Skips node_modules, .git, and the standard roots skillRoots already
  // scanned in host order; scanning them again here would undo that order.
  const out = [];
  const standard = PROJECT_ROOT_NAMES.map((name) => join(projectRoot, name));
  const skip = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"]);
  let top;
  try {
    top = readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  // <root>/<dir>/skills
  for (const entry of top) {
    if (!entry.isDirectory() || skip.has(entry.name)) continue;
    const skillsDir = join(projectRoot, entry.name, "skills");
    if (standard.some((p) => samePath(p, skillsDir))) continue;
    if (!samePath(skillsDir, BUNDLED_DIR) && isDir(skillsDir)) out.push(skillsDir);
  }
  return out;
}

function scanFlat(root, index) {
  // non-recursive: each immediate subdir is a skill folder.
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const child of entries.sort()) {
    const dir = join(root, child);
    if (!isDir(dir)) continue;
    // A materialized copy is disposable. Binding to it would break after cleanup.
    if (isMaterializedCopy(dir)) continue;
    for (const fname of SKILL_FILES) {
      const target = join(dir, fname);
      if (existsSync(target)) {
        indexOne(target, index);
        break;
      }
    }
  }
}

function scanRecursive(root, index) {
  // recursive: find any SKILL.md / skill.json / README.md under the cache.
  const seen = new Set();
  const hit = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    indexOne(path, index);
  };
  for (const path of walkFiles(root)) {
    const base = path.replace(/\\/g, "/").split("/").pop();
    if (base === "SKILL.md" || base === "skill.json") hit(path);
    else if (base === "README.md") hit(path);
  }
}

function walkFiles(dir, out = []) {
  // recursive file list (built-in readdirSync recursive is {recursive:true} on Node 20+).
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!isMaterializedCopy(full)) walkFiles(full, out);
      }
      else if (e.isFile()) out.push(full);
    }
  } catch {
    /* permission errors etc — skip */
  }
  return out;
}

function indexOne(path, index) {
  const [name, fm, lineCount, body] = readSkillFile(path);
  if (!name) return;
  const desc = typeof fm === "object" ? fm.description || "" : "";
  // First found wins (SKILL.md priority order), but keep richer descriptions.
  const existing = index[name];
  if (existing && !desc) return;
  const normalized = path.replace(/\\/g, "/");
  const folder = normalized.replace(/\/[^/]+$/, "");
  const file = normalized.split("/").pop();
  // Claude and Codex declare human-only skills differently. Either declaration
  // keeps the skill out of automatic routing; absent flags keep the default.
  const invocation = skillInvocation(folder, fm);
  const capabilities = metadataList(typeof fm === "object" ? fm.capabilities : undefined);
  // Self-references (a skill's help text mentioning its own /name) are not
  // dependencies — drop them so the reference graph stays meaningful.
  const references = bodySkillRefs(body).filter((ref) => ref !== name);
  index[name] = {
    name,
    path: folder,
    file,
    description: desc,
    provider: providerForPath(normalized),
    invocation,
    disclosures: collectDisclosures(folder, file),
    body_lines: lineCount,
    body_chars: body.length,
    ...inspectSkillReadiness(path, fm),
    // Only emitted when present — plain skills keep their historical shape.
    ...(fm.required_files_unreadable ? { required_files_unreadable: true } : {}),
    ...(capabilities.length ? { capabilities } : {}),
    ...(references.length ? { references } : {}),
  };
}

export function discoverAgents(projectRoot) {
  // Scan the host for installed agent definitions, same contract as skill
  // discovery: home + project roots, first found wins, the kit's own bundled
  // agents/ folder is never part of the index.
  // Agent convention (Claude subagents et al.): flat *.md files with
  // name/description frontmatter directly under an agents root.
  if (!projectRoot) projectRoot = ROOT;
  const index = {};
  const home = homedir();
  const roots = [];
  for (const name of AGENT_ROOT_NAMES) roots.push(join(home, name));
  for (const name of AGENT_ROOT_NAMES) roots.push(join(projectRoot, name));
  const projectAgents = join(projectRoot, "agents");
  if (!samePath(projectAgents, BUNDLED_AGENTS_DIR)) roots.push(projectAgents);
  for (const root of roots) {
    if (!isDir(root)) continue;
    let entries;
    try { entries = readdirSync(root); } catch { continue; }
    for (const child of entries.sort()) {
      if (!child.endsWith(".md")) continue;
      // Documentation files inside an agents folder are not agents; without
      // this a doc-only agents/ dir yields phantom installed agents and
      // silently suppresses the "no agents on this host" question.
      if (/^(readme|index|agents|contributing|changelog)\.md$/i.test(child)) continue;
      const path = join(root, child).replace(/\\/g, "/");
      let fm;
      try { fm = parseFrontmatter(readFileSync(join(root, child), "utf-8")); } catch { continue; }
      if (!fm.name && !fm.description) continue;
      const name = fm.name || child.replace(/\.md$/, "");
      if (index[name]) continue;
      index[name] = { name, path, description: fm.description || "", tools: fm.tools || "", provider: providerForPath(path) };
    }
  }
  return index;
}

// Harness detection scans its own dot-folder set — .claude, .codex, .cursor,
// .zcode, .opencode — at both levels, project and global, so harness identity
// is discovered from what is actually installed, never assumed. It overlaps
// with the skill scan's roots but is not the same list: the skill scan also
// reads .agents/skills (and a plain skills/), and has no .cursor or .opencode
// roots. Sorted; callers decide how to join.
const HARNESS_FOLDER_NAMES = [
  [".claude", "claude"],
  [".codex", "codex"],
  [".cursor", "cursor"],
  [".zcode", "zcode"],
  [".opencode", "opencode"],
];
// .agents is deliberately absent: it is a shared convention several tools
// read, not a harness — naming it as one would put a folder where the record
// expects an identity.

export function detectHarnesses(projectRoot, home = homedir()) {
  const scan = (base) => HARNESS_FOLDER_NAMES
    .filter(([folder]) => isDir(join(base, folder)))
    .map(([, name]) => name)
    .sort();
  return { project: scan(projectRoot || ""), global: scan(home || "") };
}

export function providerForPath(path) {
  const normalized = String(path || "").replace(/\\/g, "/");
  const markers = [["/.agents/", "agents"], ["/.claude/", "claude"], ["/.codex/", "codex"], ["/.zcode/", "zcode"]];
  return markers.reduce((best, [marker, provider]) => {
    const index = normalized.lastIndexOf(marker);
    return index > best.index ? { index, provider } : best;
  }, { index: -1, provider: "project" }).provider;
}

// Mechanical, spec-level metadata linting (agentskills.io + Anthropic
// guidance). Read-only and warning-shaped: DIRF never fails on skill quality,
// it only surfaces what a host can fix. Every check is structural — no
// skill-specific knowledge, nothing opinionated about which skills to use.
export function lintSkillMetadata(entry) {
  const warnings = [];
  const name = entry?.name || "";
  const desc = entry?.description || "";
  if (!desc) {
    warnings.push("missing description — cannot be routed");
  } else {
    if (desc.length > 1024) warnings.push(`description is ${desc.length} chars (spec cap 1024)`);
    if (/^(i|we|you|my|our)\b/i.test(desc)) warnings.push("description reads first-person (write in third person)");
    if (/<[a-z][a-z0-9]*>/i.test(desc)) warnings.push("description contains XML tags");
  }
  const dir = String(entry?.path || "").replace(/\\/g, "/").split("/").pop();
  if (dir && dir !== name) warnings.push(`name "${name}" does not match parent directory "${dir}" (breaks installers' routing)`);
  if (entry?.body_lines && entry.body_lines > 500) warnings.push(`SKILL.md body is ${entry.body_lines} lines (keep under 500 — progressive disclosure)`);
  if (skillIsIncomplete(entry)) warnings.push(`missing required files: ${missingSkillFiles(entry).join(", ") || "unknown"}`);
  if (entry?.required_files_unreadable) {
    warnings.push("required_files is declared but cannot be read (block YAML is not parsed); use the single-line JSON form — metadata: {\"required_files\": [\"path\"]}");
  }
  return warnings;
}

// Progressive-disclosure economics, in tokens (rough: chars / 4). Only name +
// description are always loaded (the metadata tier); bodies cost tokens only
// when actually read. The savings figure is the measured upside of loading
// lazily instead of eagerly.
export function tokenBudget(index) {
  const skills = Object.values(index || {});
  const metadataTokens = Math.ceil(skills.reduce((sum, s) => sum + (s.name || "").length + (s.description || "").length, 0) / 4);
  const eagerTokens = Math.ceil(skills.reduce((sum, s) => sum + (s.body_chars || 0), 0) / 4);
  return {
    skills: skills.length,
    metadataTokens,
    eagerTokens,
    savings: eagerTokens > 0 ? Math.round((1 - metadataTokens / eagerTokens) * 100) : 0,
  };
}

export function bundledSkills() {
  // The kit's own skills/ folder, exposed ONLY as fallbacks for capabilities
  // the local install cannot cover. Folder units parsed via the DAG contract
  // so declared capabilities come through as real arrays.
  const index = {};
  if (!existsSync(BUNDLED_DIR)) return index;
  let entries;
  try { entries = readdirSync(BUNDLED_DIR, { withFileTypes: true }); } catch { return index; }
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const unit = loadUnit(join(BUNDLED_DIR, entry.name));
      if (unit.meta.kind !== "skill") continue;
      const readiness = skillResourceReadiness(unit.folder, unit.meta);
      index[unit.meta.name] = {
        name: unit.meta.name,
        path: unit.folder,
        description: unit.meta.description || "",
        capabilities: unit.meta.capabilities || [],
        // Bundled units declare dependencies as DAG edges, not in prose.
        ...(unit.meta.uses?.length ? { uses: unit.meta.uses.map((unitPath) => basename(unitPath)) } : {}),
        provider: "dirf",
        invocation: skillInvocation(unit.folder, unit.meta),
        body_lines: unit.body.split(/\r?\n/).length,
        ...readiness,
      };
    } catch { /* a malformed bundled unit is validate's problem, not discovery's */ }
  }
  return index;
}

export function loadRegistry() {
  return loadJson(SKILLS);
}

export function enrichDiscovered(discovered) {
  const registry = Object.fromEntries((loadRegistry().skills || []).map((skill) => [skill.name, skill]));
  return Object.fromEntries(Object.entries(discovered || {}).map(([name, item]) => [name, { ...registry[name], ...item }]));
}

export function loadTrustedSources(projectRoot) {
  // The host file moved from the default home location into the store root
  // without a migration. When the store root is overridden elsewhere and no
  // copy exists there yet, fall back to the legacy location so existing
  // trust keeps resolving.
  const hostPath = join(storeHome(), "trusted-sources.json");
  if (!existsSync(hostPath) && storeHome() !== legacyStoreHome()) {
    const legacyPath = join(legacyStoreHome(), "trusted-sources.json");
    if (existsSync(legacyPath)) return readTrustedSources(legacyPath, projectRoot);
  }
  return readTrustedSources(hostPath, projectRoot);
}

function readTrustedSources(hostPath, projectRoot) {
  const files = [{ path: hostPath, provider: "host" }];
  if (projectRoot) files.push({ path: join(projectRoot, ".dirf", "trusted-sources.json"), provider: "project" });
  const sources = [];
  for (const file of files) {
    try {
      const data = JSON.parse(readFileSync(file.path, "utf-8"));
      for (const source of data.sources || []) sources.push({ ...source, provider: file.provider });
    } catch { /* absent or invalid user configuration contributes nothing */ }
  }
  return sources;
}

export function resolveAgentSkills(agentName, agentSkillRefs, baselineSkillRefs, discovered) {
  // Resolve one agent's skills (its own refs + baseline) against the index.
  // Returns a de-duplicated list (preserving order), each:
  //   { name, status, summary, category, path? }
  // status is "installed" | "recommended".
  if (discovered === undefined) discovered = discover();
  const registry = {};
  for (const s of loadRegistry().skills || []) registry[s.name] = s;

  const seen = new Set();
  const out = [];
  for (const ref of [...(agentSkillRefs || []), ...(baselineSkillRefs || [])]) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const entry = registry[ref] || {};
    const installed = discovered[ref];
    const incomplete = skillIsIncomplete(installed);
    const item = {
      name: ref,
      status: incomplete ? SKILL_STATUS.incomplete : installed ? SKILL_STATUS.installed : SKILL_STATUS.recommended,
      summary: (installed ? installed.description || "" : "") || entry.summary,
      category: entry.category || "",
      ...(incomplete ? { missing_files: missingSkillFiles(installed) } : {}),
    };
    if (installed) item.provider = installed.provider || "project";
    out.push(item);
  }
  return out;
}
