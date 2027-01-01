// src/state.js — the ONLY module that reads/writes DIRF canonical state.
// Central store layout (under storeHome()):
//   projects.json            project registry
//   projects/<slug>/
//     config.json            canonical config
//     execution-authority.json  hashed harness capability
//     HANDOFF.md             canonical handoff
//     attempts/<id>/         per-run state (layout unchanged)
//
// Every disk-touching function resolves the store root from storeHome().
// storeHome() = process.env.DIRF_HOME || ~/.dirf  — enables isolated tests.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveGoverningArtifact, validateArtifactGraph, validatePlanDelta } from "./artifacts.js";
import { OBJECTIVE_PLACEHOLDER, addChangedFiles, compactProgressLists, historyEntries, mergeProgressHistory, parseCurrentHandoff, updateProgressSection, withoutTaskHandoff } from "./handoff-update.js";
import { normalizeScopePattern } from "./scope.js";
import { parseSummaryCursor, SUMMARY_PAGE_SIZE, validateRequirementMappingUpdate } from "./summary-validation.js";
// The review-json built-in check enforces the real review artifact schema —
// the one the pr-review playbook's declared validation (`dirf review ready
// review.json`) already enforces through this module. Verdicts are derived
// from findings/verification/confidence, never stored.
import { deriveVerdict, normalizeRepository } from "../skills/code-review/scripts/review-report.mjs";
import { ledgerAction, MAX_LOOP_ROUNDS } from "../skills/code-review/scripts/review-ledger.mjs";

const GIT_TIMEOUT = 30_000;
const LIVE_OBSERVATION_TTL_MS = 5 * 60_000;
const EXECUTION_STATUSES = new Set(["active", "idle", "unknown"]);
const CHILD_EXECUTION_STATUSES = new Set(["active", "idle", "blocked", "completed", "unknown"]);
const MAX_CHILD_EXECUTIONS = 64;

export function storeHome() {
  return process.env.DIRF_HOME || join(homedir(), ".dirf");
}

// The pre-DIRF_HOME location. Modules that need to read a file that may still
// live here (trusted sources moved into the store without a migration) take
// the path from this export — never from a homedir() join of their own, which
// the state-boundary release gate rejects outside state.js. DIRF_LEGACY_HOME
// overrides it the way DIRF_HOME overrides the store root, for isolated tests.
export function legacyStoreHome() {
  return process.env.DIRF_LEGACY_HOME || join(homedir(), ".dirf");
}

export function registryPath() {
  return join(storeHome(), "projects.json");
}

const EMPTY_REGISTRY = Object.freeze({ schema_version: 1, projects: {} });

export function readRegistry() {
  const path = registryPath();
  if (!existsSync(path)) return { ...EMPTY_REGISTRY, projects: {} };
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (data.schema_version !== 1) {
    throw new Error(`Unsupported DIRF project registry schema ${data.schema_version}`);
  }
  return { schema_version: 1, projects: data.projects || {} };
}

export function listProjects() {
  return Object.values(readRegistry().projects);
}

// Resolve git's common-dir for a path. Returns null if not a git repo.
// git rev-parse --git-common-dir can be relative (older git) — resolve it.
function gitCommonDir(targetPath) {
  try {
    let out = execFileSync("git", ["-C", targetPath, "rev-parse", "--git-common-dir"], {
      encoding: "utf8", timeout: GIT_TIMEOUT, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    if (!isAbsolute(out)) out = resolve(targetPath, out);
    return out;
  } catch {
    return null;
  }
}

// Common dir and checkout root from one git process. `--show-toplevel` fails
// outside a work tree (a bare repository, inside .git), and git then exits
// non-zero for the whole command, so that case asks for the common dir alone.
export function gitLocation(targetPath) {
  try {
    const [common, toplevel] = execFileSync("git", ["-C", targetPath, "rev-parse", "--git-common-dir", "--show-toplevel"], {
      encoding: "utf8", timeout: GIT_TIMEOUT, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/).map((line) => line.trim());
    if (common && toplevel) return { commonDir: isAbsolute(common) ? common : resolve(targetPath, common), toplevel };
  } catch { /* not a work tree: fall through */ }
  return { commonDir: gitCommonDir(targetPath), toplevel: null };
}

// The normalization contract (spec §4). MUST be deterministic and byte-stable.
// Order: normalize separators -> absolute -> strip trailing slash -> resolve symlinks
//        -> case-fold to lower case.
export function normalizeIdentityKey(rawKey) {
  let key = resolve(rawKey.replaceAll("\\", "/")); // 1. normalize separators before host path resolution
  key = key.replaceAll("\\", "/");              // 2. forward slashes
  key = key.replace(/\/+$/, "");                // 3. strip trailing slash(es)
  try { key = realpathSync(key).replaceAll("\\", "/"); } catch { /* not-yet-existing path: keep resolved form */ }
  key = key.replace(/\/+$/, "");                // strip again after realpath
  key = key.toLowerCase();                      // 4. case-fold (case-insensitive FS safety)
  return key;
}

// Identity key for a target path: git common-dir if git, else normalized abs path.
export function identityKeyForPath(targetPath) {
  return identityKeyFor(targetPath, gitCommonDir(targetPath));
}

// `common` is the git common dir already in hand, or null outside git.
function identityKeyFor(targetPath, common) {
  return normalizeIdentityKey(common || targetPath);
}

// Basename for the slug: main worktree's dir for git, cwd basename otherwise.
// NOTE: spec §4 requires the MAIN worktree's directory name so that a main tree
// and any of its worktrees produce the SAME basename (and therefore the SAME
// slug). The naive `git -C <path> rev-parse --show-toplevel` returns the path's
// OWN root (a worktree's root, not the main's), which would fork slugs. And
// `--git-dir <common> --show-toplevel` is unreliable on Windows (work-tree
// discovery walks up from CWD). The robust, byte-stable derivation is the
// parent of the common-dir: for the standard layout `git rev-parse
// --git-common-dir` resolves to `<main>/.git`, so `dirname(common)` IS the
// main worktree root — identical whether called from the main tree or a
// worktree.
function slugBasename(targetPath, common) {
  if (common) {
    const mainRoot = dirname(common);
    const name = basename(mainRoot.replace(/\\/g, "/"));
    if (name) return name;
  }
  return basename(targetPath.replace(/\\/g, "/"));
}

function safeBasename(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

// `commonDir` lets a caller that already asked git (gitLocation) skip a
// second process: a string, or null outside git. Left out, git is asked once.
export function deriveSlug(targetPath, { commonDir = gitCommonDir(targetPath) } = {}) {
  const key = identityKeyFor(targetPath, commonDir);
  const linked = Object.values(readRegistry().projects)
    .find((project) => project.linked_checkouts?.some((checkout) => checkout.git_common_dir === key));
  if (linked) return linked.slug;
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 8);
  return `${safeBasename(slugBasename(targetPath, commonDir))}-${hash}`;
}

function projectOwnsKey(project, key) {
  return project.git_common_dir === key
    || Boolean(project.linked_checkouts?.some((checkout) => checkout.git_common_dir === key));
}

function recordedMainPaths(project) {
  return [project.main_path, ...(project.linked_checkouts || []).map((checkout) => checkout.main_path)];
}

// A shared store records one checkout per machine. Git commands need the one
// that exists here; each other machine's path is absent on this one.
function localMainPath(project) {
  return recordedMainPaths(project).find((path) => path && existsSync(path)) || project.main_path;
}

// Join this machine's checkout to a project already in a shared store. Slugs
// hash an absolute path, so Windows and Linux clones can never derive one slug.
export function linkCheckout(slug, targetPath) {
  const registry = readRegistry();
  const project = registry.projects[slug];
  if (!project) throw new Error(`Unknown DIRF project ${slug}`);
  const key = identityKeyForPath(targetPath);
  const owner = Object.values(registry.projects).find((candidate) => projectOwnsKey(candidate, key));
  if (owner?.slug === slug) return { slug, isNew: false };
  if (owner) throw new Error(`${targetPath} already belongs to DIRF project ${owner.slug}`);
  const localCheckout = recordedMainPaths(project).find((path) => path && existsSync(path));
  if (localCheckout) throw new Error(`Project ${slug} already has a checkout on this machine: ${localCheckout}`);
  const common = gitCommonDir(targetPath);
  project.linked_checkouts = [...(project.linked_checkouts || []), {
    git_common_dir: key,
    main_path: portable(common ? dirname(common) : resolve(targetPath)),
    linked_at: nowIso(),
  }];
  writeRegistry(registry);
  return { slug, isNew: true };
}

// Atomic write: temp file + rename, same volume. Prevents corruption under
// concurrent writers (last-writer-wins, no merge — matches the snapshot model).
export function atomicWrite(filePath, contents) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.dirf-tmp-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, contents, "utf8");
  renameSync(tmp, filePath);
}

function storeSegment(value, label) {
  if (typeof value !== "string" || !value || value === "." || value === ".." || /[\0/\\]/.test(value)) {
    throw new Error(`Invalid ${label}: expected one safe path segment`);
  }
  return value;
}

export function storeProjectDir(slug) {
  return join(storeHome(), "projects", storeSegment(slug, "project slug"));
}

export function writeRegistry(registry) {
  atomicWrite(registryPath(), JSON.stringify(registry, null, 2) + "\n");
}

// Move a directory tree from `from` to `to`, working across volumes.
// renameSync cannot cross device boundaries on Windows (EXDEV) and on POSIX
// when source/dest are on different filesystems, so migration must copy then
// delete. Order matters for safety: copy fully first, then remove the source —
// if the copy fails partway, the source is intact and the destination is just
// partial (and the caller's !existsSync(to) guard or migrate-cleanup handles it).
// For single-file same-directory atomic writes, use atomicWrite (renameSync).
export function moveAcrossVolumes(from, to) {
  cpSync(from, to, { recursive: true });
  rmSync(from, { recursive: true, force: true });
}

function nowIso() { return new Date().toISOString(); }

export function getProject(slug) {
  return readRegistry().projects[slug] || null;
}

export function registerProject(targetPath) {
  const slug = deriveSlug(targetPath);
  const registry = readRegistry();
  const existing = registry.projects[slug];
  const isNew = !existing;
  const record = existing || {
    slug,
    name: basename(targetPath.replace(/\\/g, "/")),
    git_common_dir: identityKeyForPath(targetPath),
    main_path: resolve(targetPath).replaceAll("\\", "/"),
    created_at: nowIso(),
    last_seen: nowIso(),
  };
  record.last_seen = nowIso();
  registry.projects[slug] = record;
  writeRegistry(registry);
  mkdirSync(storeProjectDir(slug), { recursive: true });
  return { slug, isNew };
}

export function resolveProject(targetPath, { touch = true, migrate = true, commonDir } = {}) {
  const slug = deriveSlug(targetPath, commonDir === undefined ? {} : { commonDir });
  const registry = readRegistry();
  const existing = registry.projects[slug];
  if (existing) {
    // Conflict check: registered, but a local HANDOFF.md is newer than the store's.
    // Never silently overwrite — surface it with an instructive error (spec §7 contract).
    const localHandoff = join(targetPath, ".dirf", "HANDOFF.md");
    const storeHandoff = join(storeProjectDir(slug), "HANDOFF.md");
    if (existsSync(localHandoff) && existsSync(storeHandoff)) {
      const localMtime = statSync(localHandoff).mtimeMs;
      const storeMtime = statSync(storeHandoff).mtimeMs;
      if (localMtime > storeMtime) {
        throw new Error(
          `Local HANDOFF.md is newer than canonical for ${slug}. ` +
          `Run \`dirf state import-handoff\` to promote it (or \`dirf state import-handoff --force\` to skip this prompt). ` +
          `Refusing to proceed to avoid silent data loss.`
        );
      }
    }
    if (touch) {
      existing.last_seen = nowIso();
      registry.projects[slug] = existing;
      writeRegistry(registry);
    }
    return { slug };
  }
  // Not registered. If legacy per-target .dirf/ exists, migrate it.
  if (migrate && hasLegacyState(targetPath)) {
    migrateProject(targetPath, slug);
    return { slug };
  }
  return null;
}

const PROJECT_SLUG_RE = /^[a-z0-9.-]+-[0-9a-f]{8}$/;

// Resolve a registered project reference through one core path for every
// shell. Explicit CLI --slug values must be registered slugs; MCP-style
// references accept either a registered slug or a filesystem path.
export function resolveProjectReference(reference, { defaultPath = process.cwd(), explicitSlug = false, touch = true } = {}) {
  const value = reference === undefined || reference === null ? "" : String(reference);
  if (value) {
    const registered = getProject(value);
    if (registered) return registered.slug;
    if (explicitSlug || PROJECT_SLUG_RE.test(value)) throw new Error(`Unknown DIRF project ${value}`);
  }
  const target = resolve(value || defaultPath);
  const project = resolveProject(target, { touch });
  if (!project) throw new Error(`DIRF has no project registered for ${target}. Run: dirf setup "${target}"`);
  return project.slug;
}

function portable(p) { return p.replaceAll("\\", "/"); }

function slugifyName(value) {
  const result = String(value || "").trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!result) throw new Error("attempt name must contain alphanumeric characters");
  return result;
}

function timestampIso(now) {
  return now.toISOString().replace(/[-:]/g, "").replace(".", "");
}

export function storeAttemptDir(slug, attemptId) {
  return join(storeProjectDir(slug), "attempts", storeSegment(attemptId, "attempt id"));
}

// Files that many attempts share, saved once per distinct content. The folder
// name is a digest of the files, so an attempt keeps the exact version it links
// to when a later DIRF ships another one. A file changed by hand is restored.
export function saveSharedFiles(slug, kind, files) {
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
  const folder = join(storeProjectDir(slug), "shared", storeSegment(kind, "shared kind"), digest);
  for (const [name, text] of entries) {
    const path = join(folder, name);
    if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
    mkdirSync(dirname(path), { recursive: true });
    atomicWrite(path, text);
  }
  return folder;
}

const SKILL_BINDINGS_FILE = "skill-bindings.json";

export function readAttemptSkillBindings(slug, attemptId) {
  const attempt = getAttempt(slug, attemptId);
  const path = join(attempt.folder, SKILL_BINDINGS_FILE);
  if (!existsSync(path)) return [];
  const value = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(value.bindings) ? value.bindings : [];
}

export function writeAttemptSkillBindings(slug, attemptId, bindings) {
  const attempt = getAttempt(slug, attemptId);
  const path = join(attempt.folder, SKILL_BINDINGS_FILE);
  atomicWrite(path, JSON.stringify({ schema_version: 1, bindings }, null, 2) + "\n");
}

// Create an attempt inside the store. Mirrors project.js createAttempt semantics
// (timestamp id, collision suffix, attempt.json) but writes to the store.
export function createAttemptInStore(slug, name, now = new Date()) {
  const baseId = `${timestampIso(now)}-${slugifyName(name)}`;
  const attemptsRoot = join(storeProjectDir(slug), "attempts");
  mkdirSync(attemptsRoot, { recursive: true });
  let id, folder;
  for (let collision = 1; ; collision += 1) {
    id = collision === 1 ? baseId : `${baseId}-${String(collision).padStart(2, "0")}`;
    folder = storeAttemptDir(slug, id);
    try { mkdirSync(folder); break; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const relativePath = portable(join("attempts", id));
  const timestamp = now.toISOString();
  const attempt = {
    schema_version: 2,
    id,
    name,
    relativePath,
    created_at: timestamp,
    status: "planned",
    current_phase: null,
    worker: null,
    blocker: null,
    updated_at: timestamp,
    worktree_path: null,
  };
  atomicWrite(join(folder, "attempt.json"), JSON.stringify(attempt, null, 2) + "\n");
  return { ...attempt, folder };
}

export function listAttempts(slug) {
  recoverPendingProgress(slug);
  return readAttempts(slug);
}

// Summary queries must not replay a pending write or change lifecycle on read.
function readAttempts(slug) {
  const base = join(storeProjectDir(slug), "attempts");
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const folder = join(base, entry.name);
    const metadata = join(folder, "attempt.json");
    if (!existsSync(metadata)) return [];
    const attempt = JSON.parse(readFileSync(metadata, "utf8"));
    if (attempt.artifacts !== undefined) assertArtifactGraph(attempt.artifacts);
    return [{ ...attempt, tracked: attempt.schema_version >= 2 && Boolean(attempt.status), status: attempt.status || "historical", folder }];
  });
}

function getAttemptFromList(slug, attempts, idOrName) {
  const exact = attempts.find((a) => a.id === idOrName);
  if (exact) return exact;
  const wanted = slugifyName(idOrName);
  const matches = attempts.filter((a) => slugifyName(a.name) === wanted);
  if (!matches.length) throw new Error(`No DIRF attempt named ${JSON.stringify(idOrName)} for project ${slug}`);
  return matches.at(-1);
}

export function getAttempt(slug, idOrName) {
  return getAttemptFromList(slug, listAttempts(slug), idOrName);
}

function attemptMetadataPath(slug, id) {
  return join(storeAttemptDir(slug, id), "attempt.json");
}

function writeAttempt(slug, attempt) {
  const stored = { ...attempt };
  delete stored.folder;
  delete stored.tracked;
  atomicWrite(attemptMetadataPath(slug, stored.id), JSON.stringify(stored, null, 2) + "\n");
  return getAttempt(slug, stored.id);
}

function reviewRoundsPath(slug, prNumber) {
  return join(storeProjectDir(slug), "reviews", `pr-${prNumber}.json`);
}

function readReviewRounds(slug, prNumber) {
  const path = reviewRoundsPath(slug, prNumber);
  if (!existsSync(path)) return null;
  let ledger;
  try {
    ledger = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    ledger = null;
  }
  const validEntries = Array.isArray(ledger?.entries)
    && ledger.entries.every((entry) => entry && typeof entry === "object" && (entry.reset === true || Number.isInteger(entry.round)));
  if (!validEntries || (ledger.max_rounds !== undefined && !Number.isInteger(ledger.max_rounds))) {
    throw new Error(`The review rounds file is damaged: ${path}. Repair or delete it.`);
  }
  return ledger;
}

// Entries since the last reset. A reset starts a new count.
function currentReviewSegment(ledger) {
  return ledger.entries.slice(ledger.entries.findLastIndex((entry) => entry.reset === true) + 1);
}

// Review rounds belong to one registered project and the repository under
// review. A review never registers a project: the first registration decides
// the main checkout and blocks a later dirf state link, so it must be deliberate.
export function resolveReviewProject(targetPath, review) {
  ledgerAction(review); // Validates before anything else can happen.
  const gitOutput = (...args) => {
    try {
      return execFileSync("git", ["-C", targetPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  if (!gitOutput("rev-parse", "--git-common-dir")) throw new Error("dirf review trigger must run inside a Git checkout of the reviewed repository.");
  const origin = gitOutput("remote", "get-url", "origin");
  if (!origin || normalizeRepository(origin) !== normalizeRepository(review.target.repository)) {
    throw new Error(`This checkout's origin does not match the reviewed repository (${review.target.repository}). Fork checkouts are not supported yet.`);
  }
  // Migration registers the project too, so a review must not trigger it.
  const project = resolveProject(targetPath, { migrate: false });
  if (!project) throw new Error("This checkout has no DIRF project. Run dirf state register from the main checkout, or dirf state link for a shared store. If it holds legacy .dirf state, run dirf state which from the main checkout instead.");
  return project.slug;
}

// The store owns the review round for each PR. A review file cannot set it.
export function recordReviewRound(slug, review, now = new Date()) {
  ledgerAction(review); // Validates before anything is written.
  return withProgressLock(slug, () => {
    const prNumber = review.target.pr_number;
    const ledger = readReviewRounds(slug, prNumber) || { schema_version: 1, pr_number: prNumber, entries: [] };
    const repository = normalizeRepository(review.target.repository);
    if (ledger.repository && ledger.repository !== repository) {
      throw new Error(`PR #${prNumber} in this project belongs to ${ledger.repository}, a different repository from this review. If the repository moved, run dirf review reset-rounds.`);
    }
    ledger.repository = repository;
    const segment = currentReviewSegment(ledger);
    const fresh = segment.length === 0;
    if (fresh) ledger.max_rounds = review.target.max_rounds ?? ledger.max_rounds ?? MAX_LOOP_ROUNDS;
    else if (review.target.max_rounds !== undefined && review.target.max_rounds !== ledger.max_rounds) {
      throw new Error(`The round limit for PR #${prNumber} is ${ledger.max_rounds}. Run dirf review reset-rounds to change it.`);
    }
    const headSha = review.target.head_sha.toLowerCase();
    // A commit keeps its round for good. Only a commit not seen before advances the count.
    const seen = segment.findLast((entry) => entry.head_sha === headSha);
    const approachPending = segment.at(-1)?.approach_pending === true;
    if (!seen && approachPending && !review.target.approach_change) {
      throw new Error("The ledger required a new approach. Describe it in target.approach_change on this review.");
    }
    const highest = fresh ? 0 : Math.max(...segment.map((entry) => entry.round));
    const round = seen ? seen.round : highest + 1;
    // A re-review of an older commit keeps that commit's round, but the budget
    // is what the PR has already spent, so it cannot reopen the fix loop.
    const action = ledgerAction(review, { round: Math.max(round, highest), max_rounds: ledger.max_rounds });
    ledger.entries.push({
      head_sha: headSha,
      round,
      action: action.action,
      approach_pending: action.action === "reconsider_approach" || (Boolean(seen) && approachPending),
      at: now.toISOString(),
    });
    atomicWrite(reviewRoundsPath(slug, prNumber), JSON.stringify(ledger, null, 2) + "\n");
    return action;
  });
}

// Every ledger entry for one commit since the last reset, oldest first.
// Read-only: the review loop uses it to skip a commit that is already qualified.
export function recordedReviewEntries(slug, prNumber, headSha) {
  const ledger = readReviewRounds(slug, prNumber);
  if (!ledger) return [];
  const head = String(headSha || "").toLowerCase();
  return currentReviewSegment(ledger).filter((entry) => entry.head_sha === head);
}

export function resetReviewRounds(slug, prNumber, reason, now = new Date()) {
  if (!Number.isInteger(prNumber) || prNumber < 1) throw new Error("reset-rounds requires a pull-request number");
  if (typeof reason !== "string" || !reason.trim()) throw new Error("reset-rounds requires --reason");
  return withProgressLock(slug, () => {
    const ledger = readReviewRounds(slug, prNumber);
    if (!ledger) throw new Error(`DIRF has no review rounds for PR #${prNumber}.`);
    ledger.entries.push({ reset: true, reason: reason.trim(), at: now.toISOString() });
    delete ledger.repository;
    atomicWrite(reviewRoundsPath(slug, prNumber), JSON.stringify(ledger, null, 2) + "\n");
    return ledger;
  });
}

export function assertReviewRoundRecorded(slug, review) {
  const stored = readReviewRounds(slug, review.target.pr_number);
  const ledger = stored?.repository && stored.repository !== normalizeRepository(review.target.repository) ? null : stored;
  const segment = ledger ? currentReviewSegment(ledger) : [];
  const stopped = segment.find((entry) => entry.action === "stop_for_person");
  if (stopped) {
    throw new Error(`The review rounds stopped for a person at round ${stopped.round}. After that decision, run dirf review reset-rounds and dirf review trigger.`);
  }
  const last = segment.at(-1);
  if (!last || last.head_sha !== review.target.head_sha.toLowerCase() || last.action !== "verify_merge_readiness") {
    throw new Error("DIRF has no clean ledger entry for this commit. Run dirf review trigger on this review first.");
  }
}

function assertArtifactGraph(artifacts) {
  const result = validateArtifactGraph(artifacts);
  if (!result.valid) throw new Error(`Invalid artifact graph: ${result.errors.join("; ")}`);
}

function artifactContentPath(attempt, artifact) {
  const candidate = join(attempt.folder, ...artifact.path.split("/"));
  if (!existsSync(candidate)) throw new Error(`Artifact content does not exist: ${artifact.path}`);

  const attemptRoot = realpathSync(attempt.folder);
  const contentPath = realpathSync(candidate);
  const fromAttempt = relative(attemptRoot, contentPath);
  if (fromAttempt === "" || fromAttempt === ".." || fromAttempt.startsWith(`..${sep}`) || isAbsolute(fromAttempt)) {
    throw new Error(`Artifact content escapes the attempt folder: ${artifact.path}`);
  }
  if (!statSync(contentPath).isFile()) throw new Error(`Artifact content must be a regular file: ${artifact.path}`);
  return contentPath;
}

function artifactContentSha256(contentPath) {
  return createHash("sha256").update(readFileSync(contentPath)).digest("hex");
}

function assertArtifactContent(attempt, artifact, artifacts) {
  const contentPath = artifactContentPath(attempt, artifact);
  if (artifact.accepted_sha256) {
    const actual = artifactContentSha256(contentPath);
    if (actual !== artifact.accepted_sha256) {
      throw new Error(`Artifact content changed after acceptance: ${artifact.path}`);
    }
  }
  if (artifact.type !== "plan_delta") return;

  let value;
  try { value = JSON.parse(readFileSync(contentPath, "utf8")); }
  catch { throw new Error(`plan_delta artifact must contain valid JSON: ${artifact.path}`); }
  const result = validatePlanDelta(value, artifacts);
  if (!result.valid) throw new Error(`Invalid plan_delta artifact: ${result.errors.join("; ")}`);
  const plan = resolveGoverningArtifact(artifacts, "plan");
  if (plan) assertArtifactContent(attempt, plan, artifacts);
}

export function governingAttemptArtifact(attempt, requiredTypes) {
  const artifacts = attempt.artifacts || [];
  assertArtifactGraph(artifacts);
  const governing = resolveGoverningArtifact(artifacts, requiredTypes);
  if (!governing) return null;
  assertArtifactContent(attempt, governing, artifacts);
  return governing;
}

export function listAttemptArtifacts(slug, idOrName) {
  const attempt = getAttempt(slug, idOrName);
  const artifacts = attempt.artifacts || [];
  assertArtifactGraph(artifacts);
  return artifacts;
}

function recordAttemptArtifactLocked(slug, idOrName, artifact, now = new Date()) {
  const attempt = getAttempt(slug, idOrName);
  if (artifact?.accepted_at !== undefined || artifact?.accepted_sha256 !== undefined) {
    throw new Error("Record the artifact first and accept it separately");
  }
  const candidate = {
    id: artifact?.id,
    type: artifact?.type,
    path: artifact?.path,
    supersedes: artifact?.supersedes === undefined ? [] : artifact.supersedes,
    created_at: artifact?.created_at || now.toISOString(),
  };
  const artifacts = [...(attempt.artifacts || []), candidate];
  assertArtifactGraph(artifacts);
  assertArtifactContent(attempt, candidate, artifacts);
  return writeAttempt(slug, { ...attempt, artifacts, updated_at: now.toISOString() });
}

export function recordAttemptArtifact(slug, idOrName, artifact, now = new Date()) {
  return withProgressLock(slug, () => recordAttemptArtifactLocked(slug, idOrName, artifact, now));
}

function acceptAttemptArtifactLocked(slug, idOrName, artifactId, now = new Date()) {
  const attempt = getAttempt(slug, idOrName);
  const current = attempt.artifacts || [];
  assertArtifactGraph(current);
  const index = current.findIndex((artifact) => artifact.id === artifactId);
  if (index < 0) throw new Error(`No artifact ${JSON.stringify(artifactId)} in attempt ${attempt.id}`);
  if (current[index].accepted_at) {
    assertArtifactContent(attempt, current[index], current);
    return attempt;
  }

  assertArtifactContent(attempt, current[index], current);
  const acceptedSha256 = artifactContentSha256(artifactContentPath(attempt, current[index]));

  const artifacts = current.map((artifact, artifactIndex) => artifactIndex === index
    ? { ...artifact, accepted_at: now.toISOString(), accepted_sha256: acceptedSha256 }
    : artifact);
  assertArtifactGraph(artifacts);
  for (const artifact of artifacts) {
    if (artifact.id === artifactId || artifact.type === "plan_delta") {
      assertArtifactContent(attempt, artifact, artifacts);
    }
  }
  return writeAttempt(slug, { ...attempt, artifacts, updated_at: now.toISOString() });
}

export function acceptAttemptArtifact(slug, idOrName, artifactId, now = new Date()) {
  return withProgressLock(slug, () => acceptAttemptArtifactLocked(slug, idOrName, artifactId, now));
}

// Requirement identities are explicit plan data, never inferred from progress
// prose. A Markdown Requirements section uses an ID column in its table.
function markdownTableCells(line) {
  const cells = [];
  let cell = "";
  let slashes = 0;
  for (const char of line.trim()) {
    if (char === "|" && slashes % 2 === 0) { cells.push(cell); cell = ""; }
    else cell += char;
    slashes = char === "\\" ? slashes + 1 : 0;
  }
  cells.push(cell);
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "") cells.pop();
  return cells.map(value => value.trim());
}

function markdownTableStart(header, delimiter) {
  if (typeof delimiter !== "string" || !header.trim() || /^(?: {4}| {0,3}\t)/.test(header)
    || /^(?: {4}| {0,3}\t)/.test(delimiter) || !/(?:^|[^\\])(?:\\\\)*\|/.test(header + "\n" + delimiter)) return false;
  const columns = markdownTableCells(header);
  const separators = markdownTableCells(delimiter);
  return columns.length === separators.length && separators.length > 0 && separators.every(cell => /^:?-+:?$/.test(cell));
}

// CommonMark HTML blocks are opaque to Markdown until their closing delimiter
// (types 1–5) or a blank line (types 6–7). Generic tags cannot interrupt prose.
function rawHtmlBlockEnd(line, inParagraph) {
  if (/^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i.test(line)) return /<\/(?:pre|script|style|textarea)>/i;
  if (/^ {0,3}<!--/.test(line)) return /-->/;
  if (/^ {0,3}<\?/.test(line)) return /\?>/;
  if (/^ {0,3}<![A-Za-z]/.test(line)) return />/;
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/;
  if (/^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/?>|$)/i.test(line)) return /^[ \t]*$/;
  if (!inParagraph && /^ {0,3}(?:<(?!(?:pre|script|style|textarea)(?:[ \t/>]|$))[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/i.test(line)) return /^[ \t]*$/;
  return null;
}

function linkReferenceTitleEnd(readLine, index, text) {
  const opener = text[0];
  if (!['"', "'", "("].includes(opener)) return -1;
  const closer = opener === "(" ? ")" : opener;
  let position = 1;
  while (true) {
    for (; position < text.length; position++) {
      if (text[position] === "\\") { position++; continue; }
      if (text[position] === closer) return /^[ \t]*$/.test(text.slice(position + 1)) ? index : -1;
      if (opener === "(" && text[position] === "(") return -1;
    }
    text = readLine(++index);
    if (text === null || !text.trim()) return -1;
    position = 0;
  }
}

function linkReferenceDefinitionEnd(readLine, start) {
  let index = start;
  let header = readLine(index);
  if (header === null || !/^ {0,3}\[/.test(header)) return -1;
  let label;
  // Labels may wrap, but their source length is capped by Markdown's 999-character rule.
  while (!(label = /^ {0,3}\[((?:\\[\s\S]|[^\[\]\\]){1,999})\]:[ \t]*/.exec(header))) {
    const next = readLine(index + 1);
    if (header.length > 1005 || next === null || !next.trim()) return -1;
    header += "\n" + next;
    index++;
  }
  if (!label[1].trim()) return -1;
  let rest = header.slice(label[0].length);
  if (!rest) {
    const next = readLine(++index);
    if (next === null || !next.trim()) return -1;
    rest = next.trimStart();
  }
  const destination = /^(<(?:\\.|[^<>\r\n\\])*>|(?:\\[^\s]|[^\s<>\\]|\\(?=[ \t]|$))+)/.exec(rest)?.[0];
  if (!destination) return -1;
  let depth = 0;
  for (let position = 0; !destination.startsWith("<") && position < destination.length; position++) {
    const char = destination[position];
    if (char === "\\") { position++; continue; }
    if (char === "(") depth++;
    if (char === ")" && --depth < 0) return -1;
  }
  if (depth) return -1;
  const tail = rest.slice(destination.length);
  if (tail && !/^[ \t]/.test(tail)) return -1;
  if (tail.trim()) return linkReferenceTitleEnd(readLine, index, tail.trimStart());
  const title = readLine(index + 1)?.trimStart() || "";
  const titleEnd = linkReferenceTitleEnd(readLine, index + 1, title);
  // A malformed next-line title is separate prose; a same-line title is mandatory.
  return titleEnd >= 0 ? titleEnd : index;
}

function stripMarkdownQuote(line) {
  const marker = /^ {0,3}>/.exec(line)?.[0];
  if (!marker) return null;
  const rest = line.slice(marker.length);
  if (rest[0] === " ") return rest.slice(1);
  if (rest[0] === "\t") return " ".repeat(3 - marker.length % 4) + rest.slice(1);
  return rest;
}

function stripMarkdownColumns(line, width) {
  let column = 0, position = 0;
  while (position < line.length && column < width && /[ \t]/.test(line[position])) {
    column += line[position++] === "\t" ? 4 - column % 4 : 1;
  }
  return column < width ? null : " ".repeat(column - width) + line.slice(position);
}

function stripMarkdownContainers(line, containers) {
  if (line === null) return null;
  for (const item of containers) {
    line = item.kind === "quote" ? stripMarkdownQuote(line) : stripMarkdownColumns(line, item.width);
    if (line === null) break;
  }
  return line;
}

function markdownContainerLine(line, inParagraph, paragraphQuotes) {
  const containers = [];
  let quotes = 0, newParagraph = false;
  while (true) {
    const quote = stripMarkdownQuote(line);
    if (quote !== null) {
      if (++quotes > paragraphQuotes) { inParagraph = false; newParagraph = true; }
      containers.push({ kind: "quote" });
      line = quote;
      continue;
    }
    if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(line)) break;
    const list = /^ {0,3}(?:([-+*])|([0-9]{1,9})[.)])(?:([ \t]+)(.*)|$)/.exec(line);
    if (list && (!inParagraph || ((list[4] || "").trim() && (list[1] || list[2] === "1")))) {
      const padding = list[3] || "";
      const markerEnd = line.length - padding.length - (list[4] || "").length;
      let column = markerEnd;
      for (const char of padding) column += char === "\t" ? 4 - column % 4 : 1;
      const width = column - markerEnd;
      containers.push({ kind: "list", width: markerEnd + (width > 4 ? 1 : width || 1) });
      line = (width > 4 ? " ".repeat(width - 1) : "") + (list[4] || "");
      inParagraph = false;
      newParagraph = true;
      continue;
    }
    break;
  }
  return { line, containers, inParagraph, quotes, newParagraph };
}

// Only paragraph leaves can continue lazily across an omitted container marker.
function continuesMarkdownParagraph(line, inParagraph) {
  if (!line.trim() || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)
    || /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(line)
    || /^ {0,3}(?:`{3,}|~{3,})/.test(line)
    || (!inParagraph && /^(?: {4}| {0,3}\t)/.test(line))
    || rawHtmlBlockEnd(line, inParagraph)
    || (inParagraph && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line))) return false;
  return true;
}

function closingCodeSpan(text, start, ticks, lineEnd = null) {
  const rest = text.slice(start, lineEnd ?? text.length);
  // Inline spans may cross paragraph lines, but not a new Markdown block.
  const boundary = /\n(?:[ \t]*\n| {0,3}(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|<!--|>|(?:[-+*]|1[.)])\s))/.exec(rest);
  let content = boundary ? rest.slice(0, boundary.index) : rest;
  let offset = 0;
  const lines = content.split("\n");
  for (const [index, line] of lines.entries()) {
    if (offset && (rawHtmlBlockEnd(line, true) || markdownTableStart(line, lines[index + 1]))) {
      content = content.slice(0, offset - 1);
      break;
    }
    offset += line.length + 1;
  }
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length === ticks) return start + match.index + ticks;
  }
  return -1;
}

function planRequirementIds(attempt, plan) {
  const text = readFileSync(artifactContentPath(attempt, plan), "utf8");
  const lines = text.split(/\r?\n/);
  const markdown = lines.join("\n");
  const ids = [];
  let section = false;
  let idColumn = -1;
  let separator = false;
  let fence = null;
  let comment = false;
  let htmlEnd = null;
  let paragraph = false;
  let paragraphQuotes = 0;
  let table = null;
  let sourceOffset = 0;
  let codeEnd = -1;
  let referenceEnd = -1;
  for (const [lineIndex, rawLine] of lines.entries()) {
    const sourceStart = sourceOffset;
    sourceOffset += rawLine.length + 1;
    if (lineIndex <= referenceEnd) continue;
    if (htmlEnd) {
      if (htmlEnd.test(rawLine)) htmlEnd = null;
      continue;
    }
    const codePrefix = Math.max(0, Math.min(rawLine.length, codeEnd - sourceStart));
    const continuation = comment || codeEnd > sourceStart;
    if (!codePrefix && !comment && /^(?: {4}| {0,3}\t)/.test(rawLine)) { idColumn = -1; separator = false; table = null; continue; }
    const marker = !codePrefix && /^ {0,3}(`{3,}|~{3,})/.exec(rawLine)?.[1];
    if (fence || (!comment && marker)) {
      if (!fence) fence = marker;
      else if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^\s*(?:`+|~+)\s*$/.test(rawLine)) fence = null;
      idColumn = -1;
      separator = false;
      paragraph = false;
      table = null;
      continue;
    }
    const html = !codePrefix && !comment ? rawHtmlBlockEnd(rawLine, paragraph) : null;
    if (html) {
      htmlEnd = html.test(rawLine) ? null : html;
      idColumn = -1;
      separator = false;
      paragraph = false;
      table = null;
      continue;
    }
    const container = markdownContainerLine(rawLine, paragraph, paragraphQuotes);
    const readContainerLine = index => index === lineIndex ? container.line
      : stripMarkdownContainers(lines[index] ?? null, container.containers);
    if (table && lineIndex !== table.delimiter) {
      const candidate = stripMarkdownContainers(rawLine, table.containers);
      if (candidate === null || !continuesMarkdownParagraph(candidate, false)
        || markdownContainerLine(candidate, false, 0).containers.length) table = null;
    }
    if (!table && !codePrefix && !comment && markdownTableStart(container.line, readContainerLine(lineIndex + 1))) {
      table = { containers: container.containers, delimiter: lineIndex + 1 };
    }
    const reference = !codePrefix && !comment && !container.inParagraph && !table
      ? linkReferenceDefinitionEnd(readContainerLine, lineIndex) : -1;
    if (reference >= lineIndex) {
      referenceEnd = reference;
      idColumn = -1;
      separator = false;
      paragraph = false;
      continue;
    }
    // Comments are not rendered declarations. Keep columns intact so removing
    // hidden text cannot create a new heading or table; code stays literal.
    let line = " ".repeat(codePrefix);
    let position = codePrefix;
    const tokens = /\\[\\`<]|`+|<!--/g;
    while (position < rawLine.length) {
      if (comment) {
        const end = rawLine.indexOf("-->", position);
        const stop = end < 0 ? rawLine.length : end + 3;
        line += " ".repeat(stop - position);
        position = stop;
        comment = end < 0;
      } else {
        tokens.lastIndex = position;
        const token = tokens.exec(rawLine);
        if (!token) { line += rawLine.slice(position); break; }
        line += rawLine.slice(position, token.index);
        if (token[0][0] === "`") {
          const blockLine = /^ {0,3}(?:#{1,6}\s|\|)/.test(rawLine);
          const end = closingCodeSpan(markdown, sourceStart + tokens.lastIndex, token[0].length,
            blockLine ? sourceStart + rawLine.length : null);
          if (end > sourceStart + rawLine.length) {
            codeEnd = end;
            line += " ".repeat(rawLine.length - token.index);
            position = rawLine.length;
            continue;
          }
          if (end >= 0) {
            position = end - sourceStart;
            line += rawLine.slice(token.index, position);
            continue;
          }
        }
        comment = token[0] === "<!--";
        line += comment ? "    " : token[0];
        position = tokens.lastIndex;
      }
    }
    if (continuation || /^(?: {4}| {0,3}\t)/.test(line)) { idColumn = -1; separator = false; continue; }
    const previousParagraph = paragraph;
    paragraph = !table && continuesMarkdownParagraph(container.line, container.inParagraph);
    paragraphQuotes = paragraph ? container.quotes || (previousParagraph && !container.newParagraph ? paragraphQuotes : 0) : 0;
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(rawLine)) {
      section = /^ {0,3}#{1,6}[ \t]+Requirements(?:[ \t]+#+)?[ \t]*$/i.test(line);
      idColumn = -1;
      separator = false;
      paragraph = false;
      continue;
    }
    if (!section) continue;
    if (!rawLine.trim().startsWith("|") || !line.trim().startsWith("|")) { idColumn = -1; separator = false; continue; }
    const cells = markdownTableCells(line).map(value => value.replace(/^`|`$/g, ""));
    if (idColumn < 0) {
      idColumn = markdownTableStart(rawLine, lines[lineIndex + 1]) ? cells.findIndex(cell => cell === "ID" || cell === "Requirement ID") : -1;
      separator = idColumn >= 0;
      continue;
    }
    if (separator) {
      separator = false;
      continue;
    }
    const id = cells[idColumn];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id || "") || ids.includes(id)) {
      throw new Error("Accepted plan Requirements table must contain unique stable requirement IDs");
    }
    ids.push(id);
  }
  if (!ids.length) throw new Error("Accepted plan must declare an explicit Requirements table with an ID column before mapping updates");
  return ids;
}

function checkRequirementArtifact(attempt, ref, accepted) {
  const artifact = (attempt.artifacts || []).find(item => item.id === ref.artifact_id);
  if (!artifact) throw new Error(`Missing requirement artifact ${ref.artifact_id}`);
  assertArtifactContent(attempt, artifact, attempt.artifacts || []);
  const actual = artifactContentSha256(artifactContentPath(attempt, artifact));
  if (actual !== ref.sha256) throw new Error(`Requirement artifact digest changed: ${ref.artifact_id}`);
  if (accepted && (!artifact.accepted_at || artifact.accepted_sha256 !== actual)) {
    throw new Error(`Requirement artifact requires SHA-bound acceptance: ${ref.artifact_id}`);
  }
  return artifact;
}

function mappingHistoryPath(attempt, revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid requirement mapping revision");
  return join(attempt.folder, "requirement-history", `${revision}.json`);
}

function sameRecord(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

function sameArtifactReference(left, right) {
  return left?.artifact_id === right?.artifact_id && left?.sha256 === right?.sha256;
}

function nextRequirementMapping(attempt, current, update, context) {
  const entries = new Map();
  if (current && (current.revision !== context.mapping_revision || current.attempt_id !== attempt.id)) {
    throw new Error("Stored requirement mapping does not match its source revision");
  }
  if (current && sameArtifactReference(current.governing_plan, update.governing_plan)) {
    const previous = validateRequirementMappingUpdate({ schema_version: current.schema_version, attempt_id: current.attempt_id,
      governing_plan: current.governing_plan, expected_revision: context.mapping_revision, requirements: current.requirements }, context);
    if (!previous.valid) throw new Error(`Invalid stored requirement mapping: ${previous.errors.join("; ")}`);
    for (const entry of current.requirements) entries.set(entry.requirement_id, entry);
  }
  for (const entry of update.requirements) entries.set(entry.requirement_id, entry);
  return { schema_version: 1, attempt_id: attempt.id, revision: context.mapping_revision + 1,
    governing_plan: context.governing_plan, requirements: context.requirement_ids.filter(id => entries.has(id)).map(id => entries.get(id)) };
}

/** @param {import('./summary-contracts.js').RequirementMappingUpdate} update */
function prepareRequirementTransaction(attempt, update, checkpoint, replay = null) {
  if (!attempt) throw new Error("Requirement updates require an explicit attempt");
  const plan = governingAttemptArtifact(attempt, "plan");
  if (!plan?.accepted_sha256) throw new Error("Requirement updates require a SHA-bound governing accepted plan");
  const current = attempt.requirement_mapping || null;
  const currentRevision = current?.revision ?? 0;
  const baseRevision = replay ? replay.previous_revision : currentRevision;
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 0 || !Number.isSafeInteger(baseRevision) || baseRevision < 0) {
    throw new Error("Invalid stored requirement mapping revision");
  }
  const context = { attempt_id: attempt.id, governing_plan: { artifact_id: plan.id, sha256: plan.accepted_sha256 },
    requirement_ids: planRequirementIds(attempt, plan), mapping_revision: baseRevision };
  const checked = validateRequirementMappingUpdate(update, context);
  if (!checked.valid) throw new Error(`Invalid requirement update: ${checked.errors.join("; ")}`);
  if (!Number.isSafeInteger(baseRevision + 1)) throw new Error("Requirement mapping revision is too large");
  let transaction;
  if (replay) {
    if (replay.schema_version !== 1 || replay.mapping?.revision !== baseRevision + 1
      || !sameRecord(replay.update, update) || !sameRecord(replay.checkpoint, checkpoint)
      || ![baseRevision, baseRevision + 1].includes(currentRevision)
      || (currentRevision === baseRevision + 1 && !sameRecord(current, replay.mapping))) {
      throw new Error("Pending requirement update does not match its mapping revision");
    }
    const snapshot = validateRequirementMappingUpdate({ schema_version: replay.mapping.schema_version, attempt_id: replay.mapping.attempt_id,
      governing_plan: replay.mapping.governing_plan, expected_revision: baseRevision, requirements: replay.mapping.requirements }, context);
    if (!snapshot.valid) throw new Error(`Invalid pending requirement mapping: ${snapshot.errors.join("; ")}`);
    const previous = currentRevision === baseRevision ? current
      : baseRevision === 0 ? null : JSON.parse(readFileSync(mappingHistoryPath(attempt, baseRevision), "utf8")).mapping;
    if (!sameRecord(replay.mapping, nextRequirementMapping(attempt, previous, update, context))) {
      throw new Error("Pending requirement mapping does not match its explicit update");
    }
    transaction = replay;
  } else {
    const mapping = nextRequirementMapping(attempt, current, update, context);
    transaction = { schema_version: 1, previous_revision: baseRevision, update, checkpoint, mapping };
  }
  for (const entry of transaction.mapping.requirements) {
    if (entry.decision_ref) checkRequirementArtifact(attempt, entry.decision_ref, true);
    for (const proof of entry.proof_refs) {
      if (checkRequirementArtifact(attempt, proof, false).type !== "implementation_evidence") {
        throw new Error(`Requirement proof must reference implementation_evidence: ${proof.artifact_id}`);
      }
    }
  }
  // Detach caller-owned objects before persisting the exact recovery intent.
  const detached = JSON.parse(JSON.stringify(transaction));
  const historyPath = mappingHistoryPath(attempt, detached.mapping.revision);
  if (existsSync(historyPath) && readFileSync(historyPath, "utf8") !== JSON.stringify(detached, null, 2) + "\n") {
    throw new Error(`Requirement history revision already exists with different bytes: ${historyPath}`);
  }
  return detached;
}

function applyRequirementTransaction(slug, attemptId, transaction) {
  const attempt = getAttempt(slug, attemptId);
  const path = mappingHistoryPath(attempt, transaction.mapping.revision);
  const bytes = JSON.stringify(transaction, null, 2) + "\n";
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") !== bytes) throw new Error(`Requirement history revision already exists with different bytes: ${path}`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    atomicWrite(path, bytes);
  }
  if (!sameRecord(attempt.requirement_mapping, transaction.mapping)) {
    writeAttempt(slug, { ...attempt, requirement_mapping: transaction.mapping });
  }
}

// Verification is derived on read. Stored progress and work_state cannot grant
// acceptance, and changed/missing artifact bytes never retain a verified claim.
export function readRequirementMapping(slug, idOrName) {
  if (typeof idOrName !== "string" || !idOrName.trim()) throw new Error("A named attempt or exact attempt ID is required for a mapping read");
  const attempt = progressAttempt(slug, idOrName);
  return requirementMappingView(attempt);
}

function requirementMappingView(attempt) {
  const mapping = attempt.requirement_mapping;
  if (!mapping) return null;
  const warnings = [];
  let planValid = true;
  try {
    const plan = governingAttemptArtifact(attempt, "plan");
    if (!plan || plan.id !== mapping.governing_plan.artifact_id || plan.accepted_sha256 !== mapping.governing_plan.sha256) {
      throw new Error("Requirement mapping does not reference the current governing accepted plan");
    }
    if (!Number.isSafeInteger(mapping.revision) || mapping.revision < 1) throw new Error("Invalid stored requirement mapping revision");
    const checked = validateRequirementMappingUpdate({ schema_version: mapping.schema_version, attempt_id: mapping.attempt_id,
      governing_plan: mapping.governing_plan, expected_revision: mapping.revision, requirements: mapping.requirements },
    { attempt_id: attempt.id, governing_plan: { artifact_id: plan.id, sha256: plan.accepted_sha256 },
      requirement_ids: planRequirementIds(attempt, plan), mapping_revision: mapping.revision });
    if (!checked.valid) throw new Error(`Invalid stored requirement mapping: ${checked.errors.join("; ")}`);
  } catch (error) { planValid = false; warnings.push(error.message); }
  return { ...structuredClone(mapping), requirements: mapping.requirements.map(entry => {
    const evidenceWarnings = [];
    let verified = planValid && Boolean(entry.decision_ref) && entry.proof_refs.length > 0;
    if (entry.decision_ref) {
      try { checkRequirementArtifact(attempt, entry.decision_ref, true); }
      catch (error) { verified = false; evidenceWarnings.push(error.message); }
    }
    for (const ref of entry.proof_refs) {
      try {
        if (checkRequirementArtifact(attempt, ref, true).type !== "implementation_evidence") {
          throw new Error(`Requirement proof must reference implementation_evidence: ${ref.artifact_id}`);
        }
      } catch (error) { verified = false; evidenceWarnings.push(error.message); }
    }
    return { ...structuredClone(entry), verification: verified ? "verified" : "unverified", evidence_warnings: evidenceWarnings };
  }), warnings, history_ref: { attempt_id: attempt.id, path: "requirement-history/" } };
}

function summaryPage(items, cursor, attemptId, revision, collection, planRef) {
  const source = createHash("sha256").update(JSON.stringify({ plan: planRef, items })).digest("hex");
  const context = { attempt_id: attemptId, mapping_revision: revision, collection, source_sha256: source };
  let offset = 0;
  if (cursor !== undefined) {
    const result = parseSummaryCursor(cursor, context);
    if (!result.valid) throw new Error(`Invalid summary cursor: ${result.errors.join("; ")}`);
    offset = result.value.offset;
    if (offset % SUMMARY_PAGE_SIZE !== 0 || (offset > 0 && offset >= items.length)) {
      throw new Error("Invalid summary cursor: offset is outside the current page boundaries");
    }
  }
  const page = items.slice(offset, offset + SUMMARY_PAGE_SIZE);
  const nextOffset = offset + page.length;
  return { items: page, offset, limit: SUMMARY_PAGE_SIZE, total: items.length, omitted: items.length - page.length,
    next_cursor: nextOffset < items.length ? Buffer.from(JSON.stringify({ schema_version: 1, ...context,
      offset: nextOffset, limit: SUMMARY_PAGE_SIZE })).toString("base64url") : null };
}

function assertSummaryReadable(slug) {
  if (existsSync(pendingProgressPath(slug)) || existsSync(join(storeProjectDir(slug), ".record-progress.lock"))) {
    throw new Error("Summary unavailable while a progress write is pending or running. Recover that write through the existing progress operation, then retry.");
  }
}

function unacceptedPlanCandidates(attempt) {
  const artifacts = attempt.artifacts || [];
  const byId = new Map(artifacts.map(artifact => [artifact.id, artifact]));
  const superseded = new Set();
  const pending = artifacts.filter(artifact => artifact.type === "plan" && artifact.accepted_at)
    .flatMap(artifact => artifact.supersedes || []);
  while (pending.length) {
    const id = pending.pop();
    if (superseded.has(id)) continue;
    superseded.add(id);
    pending.push(...(byId.get(id)?.supersedes || []));
  }
  return artifacts.filter(artifact => artifact.type === "plan" && !artifact.accepted_at && !superseded.has(artifact.id));
}

// A blocker seen across this many accepted syncs without resolution is
// re-emitted with an escalation hint. Computed on read from the sync counter
// the block/reopen lifecycle maintains; no summary ever writes state.
const BLOCKER_ESCALATION_SYNCS = 3;

const DAY_MS = 86_400_000;

// The one definition of "when did this attempt last move": the newest of its
// updated_at, created_at, observed execution time, and handoff mtime. The
// board's idle days and the startup summaries' idle days both come from here,
// so the two surfaces cannot disagree about the same attempt. It reads both
// record shapes: the board's rows carry `execution` and `handoff_path`, while
// the startup summaries pass raw attempts, which store the observation as
// `current_execution` and know their handoff only through `folder`.
export function lastActivity(attempt) {
  let latest = 0;
  const execution = attempt.execution || attempt.current_execution;
  for (const value of [attempt.updated_at, attempt.created_at, execution?.observed_at]) {
    const parsed = typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
  }
  const handoffPath = attempt.handoff_path || (attempt.folder ? join(attempt.folder, "HANDOFF.md") : null);
  if (handoffPath) {
    try { latest = Math.max(latest, statSync(handoffPath).mtimeMs); } catch { /* removed since the snapshot */ }
  }
  return latest;
}

export function attemptIdleDays(attempt, now = new Date()) {
  const activity = lastActivity(attempt);
  return activity ? Math.max(0, Math.floor((now.getTime() - activity) / DAY_MS)) : null;
}

// Startup summaries name unresolved work. Naming without age hides the triage
// signal — how long the work has waited — so each returned row carries the
// idle days of the attempt it points at. The age is attached after paging:
// summaryPage hashes the rows it pages into the cursor, and a clock-derived
// field there would expire the cursor whenever an attempt crossed a day
// boundary, with the store unchanged.
function unresolvedWorkPage(items, attempts, cursor, attemptId, revision, planRef) {
  const page = summaryPage(items, cursor, attemptId, revision, "unresolved_work", planRef);
  const byId = new Map(attempts.map(attempt => [attempt.id, attempt]));
  return { ...page, items: page.items.map(item => {
    const attempt = byId.get(item.attempt_id);
    return attempt ? { ...item, idle_days: attemptIdleDays(attempt) } : item;
  }) };
}

function blockedWorkReferences(slug, attempts) {
  return attempts.filter(attempt => attempt.status === "blocked").map(attempt => {
    const reason = String(attempt.blocker || "Attempt is blocked. Read its details.");
    const syncs = Number.isInteger(attempt.blocked_syncs) && attempt.blocked_syncs > 0 ? attempt.blocked_syncs : 0;
    return { kind: "blocker", attempt_id: attempt.id,
      phase: attemptWorkflow(slug, attempt).phases.includes(attempt.current_phase) ? attempt.current_phase : null,
      requirement_id: null, summary: reason.length > 240 ? `${reason.slice(0, 220)}… Read details.` : reason,
      detail_ref: { attempt_id: attempt.id, path: "attempt.json" },
      ...(syncs >= BLOCKER_ESCALATION_SYNCS ? { escalated: true,
        escalation_hint: `Blocked across ${syncs} accepted syncs without resolution. Record a gate decision with a comment, or abandon with a reason.` } : {}) };
  });
}

/**
 * Read current meaning only. No claim, progress recovery, or lifecycle mutation.
 * @param {string} slug @param {string} idOrName
 * @param {import('./summary-contracts.js').SummaryQueryOptions} options
 * @returns {import('./summary-contracts.js').AttemptSummary}
 */
export function attemptSummary(slug, idOrName, options = {}) {
  if (typeof idOrName !== "string" || !idOrName.trim()) throw new Error("An explicit attempt identity is required for a summary");
  assertSummaryReadable(slug);
  const attempts = readAttempts(slug);
  const summary = summarizeAttempt(slug, idOrName, options, attempts);
  // Metadata changes invalidate the whole read rather than combining revisions.
  assertSummaryReadable(slug);
  if (!sameRecord(attempts, readAttempts(slug))) throw new Error("Summary source changed during the query. Retry from the first page.");
  return summary;
}

// The summary of one attempt from a list the caller already read. The caller
// owns the closing check that the list did not change during the query.
function summarizeAttempt(slug, idOrName, options, attempts) {
  if (typeof idOrName !== "string" || !idOrName.trim()) throw new Error("An explicit attempt identity is required for a summary");
  const attempt = resolveProgressAttempt(slug, idOrName, attempts);
  if (!["planned", "in_progress", "blocked", "abandoned", "done", "closed", "historical"].includes(attempt.status)) {
    throw new Error("Invalid stored attempt lifecycle state");
  }
  const detail = (path, id = attempt.id) => ({ attempt_id: id, path });
  const warnings = [];
  const warn = (code, message, requirementId = null, ref = detail("attempt.json")) => {
    warnings.push({ code, message, requirement_id: requirementId, detail_ref: ref });
  };
  const workflow = attemptWorkflow(slug, attempt);
  const phase = workflow.phases.includes(attempt.current_phase) ? attempt.current_phase : null;
  const handoff = readAttemptHandoffFile(slug, attempt.id) || "";
  const markdownPhase = parseCurrentHandoff(handoff).currentPhase;
  if ((attempt.current_phase && !phase) || (markdownPhase && markdownPhase !== phase)) {
    warn("phase_mismatch", "The lifecycle phase and legacy handoff or workflow disagree. The summary uses only a validated lifecycle phase.", null, detail("HANDOFF.md"));
  }
  const context = attemptContextState(slug, attempt.id, { attempts, attempt, bounded: true, readOnly: true });
  if (context.needs_refresh) {
    warn("related_checkpoint", context.attention, null, detail("HANDOFF.md", context.related_attempt_id));
  }
  let plan = null;
  try {
    plan = governingAttemptArtifact(attempt, "plan");
    if (plan && !plan.accepted_sha256) throw new Error("Governing plan has no SHA-bound acceptance");
  } catch (error) {
    plan = null;
    warn(/changed after acceptance/.test(error.message) ? "artifact_changed" : "evidence_unavailable", error.message);
  }
  const planRef = plan ? { artifact_id: plan.id, sha256: plan.accepted_sha256 } : null;
  const mapping = requirementMappingView(attempt);
  let requirements = [];
  if (!mapping) {
    warn("mapping_missing", "No explicit requirement mapping exists. Read the attempt detail without inferring acceptance from its prose.", null, detail("HANDOFF.md"));
  } else {
    for (const message of mapping.warnings) {
      warn(/changed after acceptance/.test(message) ? "artifact_changed" : "evidence_unavailable", message);
    }
    let ids = plan ? [] : mapping.requirements.map(entry => entry.requirement_id);
    if (plan) {
      try { ids = planRequirementIds(attempt, plan); }
      catch (error) { warn("evidence_unavailable", error.message); }
    }
    const currentSource = !plan || sameArtifactReference(planRef, mapping.governing_plan);
    const entries = new Map((currentSource ? mapping.requirements : []).map(entry => [entry.requirement_id, entry]));
    requirements = ids.map(id => {
      const entry = entries.get(id);
      let decisionValid = false;
      if (entry?.decision_ref) {
        try { checkRequirementArtifact(attempt, entry.decision_ref, true); decisionValid = true; }
        catch { /* The mapping view retains the precise evidence warning. */ }
      }
      return { source: { plan: planRef || mapping.governing_plan, requirement_id: id }, decision_ref: entry?.decision_ref || null,
        work_state: entry?.work_state || "planned", verification: entry?.verification || "unverified", proof_refs: entry?.proof_refs || [],
        detail_ref: detail(plan?.path || "attempt.json"), evidence_warnings: entry?.evidence_warnings || [], decision_valid: decisionValid };
    });
  }
  const unresolved = [];
  for (const candidate of unacceptedPlanCandidates(attempt)) {
    unresolved.push({ kind: "decision", attempt_id: attempt.id, phase, requirement_id: null,
      summary: `Plan ${candidate.id} is recorded but unaccepted.`, detail_ref: detail(candidate.path) });
  }
  for (const entry of requirements) {
    const base = { attempt_id: attempt.id, phase, requirement_id: entry.source.requirement_id, detail_ref: detail("attempt.json") };
    if (!entry.decision_valid) unresolved.push({ ...base, kind: "decision", summary: "Requirement decision has no valid accepted reference." });
    if (entry.work_state === "blocked") unresolved.push({ ...base, kind: "blocker", summary: "Requirement work is blocked. Read its current mapping." });
  }
  if (!["done", "closed", "abandoned", "historical"].includes(attempt.status)) {
    let gates;
    try { gates = attemptGateState(slug, attempt).gates; }
    catch (error) {
      warn("evidence_unavailable", error.message);
      gates = workflow.phases.filter(p => workflow.gates[p]?.kind === "decision").map(p => ({ phase: p, kind: "decision", status: "pending" }));
    }
    for (const gate of gates.filter(g => g.kind === "decision" && gateIsPending(g))) {
      unresolved.push({ kind: "decision", attempt_id: attempt.id, phase: gate.phase, requirement_id: null,
        summary: `Decision required for phase: ${gate.phase}`, detail_ref: detail("attempt.json") });
    }
  }
  unresolved.push(...blockedWorkReferences(slug, attempts));
  const revision = mapping?.revision || 0;
  const requirementPage = summaryPage(requirements, options.requirementsCursor, attempt.id, revision, "requirements", planRef);
  const unresolvedPage = unresolvedWorkPage(unresolved, attempts, options.unresolvedWorkCursor, attempt.id, revision, planRef);
  for (const entry of requirementPage.items) {
    for (const message of entry.evidence_warnings) {
      warn(/changed after acceptance/.test(message) ? "artifact_changed" : "evidence_unavailable", message, entry.source.requirement_id, detail("attempt.json"));
    }
  }
  const complete = Boolean(mapping && plan && requirements.length && requirements.every(entry => entry.verification === "verified"));
  if (mapping && !complete) warn("evidence_unavailable", "Some requirements have unverified evidence. Inspect their requirement pages.");
  return { schema_version: 1, attempt: { id: attempt.id, lifecycle_state: attempt.status, current_phase: phase }, governing_plan: planRef,
    mapping: { status: mapping ? "present" : "mapping_missing", revision: mapping ? revision : null, detail_ref: detail("attempt.json") },
    requirements: { ...requirementPage, items: requirementPage.items.map(({ evidence_warnings, decision_valid, ...entry }) => entry) },
    unresolved_work: unresolvedPage, evidence_completeness: complete ? "verified" : "unverified", warnings,
    next_action: context.next_action, history_ref: detail("HANDOFF.md") };
}

// Ownership and unresolved work are separate views. Idle/conflicting checkouts
// page project blockers without selecting an attempt as their summary source.
export function checkoutSummary(slug, checkout, options = {}) {
  assertSummaryReadable(slug);
  const attempts = readAttempts(slug);
  const responsibility = attemptResponsibility(slug, checkout, { attempts });
  // One read serves ownership and the summary; the check below covers both.
  const summary = responsibility.attempt ? summarizeAttempt(slug, responsibility.attempt.id, options, attempts) : null;
  const unresolvedWork = summary?.unresolved_work || unresolvedWorkPage(blockedWorkReferences(slug, attempts), attempts,
    options.unresolvedWorkCursor, slug, 0, null);
  assertSummaryReadable(slug);
  if (!sameRecord(attempts, readAttempts(slug))) throw new Error("Startup source changed during the query. Retry from the first page.");
  return { attempts, responsibility, summary, unresolved_work: unresolvedWork };
}

// Single workflow.json read for an already-loaded attempt. Projections pass
// the attempt they already hold so per-attempt work stays O(1) reads, not O(N)
// (every getAttempt lists the whole attempts tree).
export function attemptWorkflow(slug, attempt) {
  const workflowPath = join(attempt.folder, "workflow.json");
  if (!existsSync(workflowPath)) return { phases: [], gates: {} };
  const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
  return {
    phases: Array.isArray(workflow.workflow?.phases) ? workflow.workflow.phases.filter((phase) => typeof phase === "string" && phase) : [],
    gates: workflow.workflow?.gates && typeof workflow.workflow.gates === "object" && !Array.isArray(workflow.workflow.gates) ? workflow.workflow.gates : {},
  };
}

// Read the complete persisted assignment for one exact attempt id. Callers
// must never resolve names here: an MCP client can reconnect while several
// similarly named attempts exist, and assignment continuity must remain bound
// to the id it was originally given. Resolve the id before joining any path so
// traversal-like input is treated as an unknown id rather than a file path.
export function readAttemptAssignment(slug, attemptId) {
  if (typeof attemptId !== "string" || !attemptId.trim()) {
    throw new Error("An exact attempt id is required");
  }
  const attempt = listAttempts(slug).find((candidate) => candidate.id === attemptId);
  if (!attempt) {
    throw new Error(`No DIRF attempt with exact id ${JSON.stringify(attemptId)} for project ${slug}`);
  }
  const workflowPath = join(attempt.folder, "workflow.json");
  if (!existsSync(workflowPath)) {
    throw new Error(`Attempt ${attempt.id} has no workflow.json assignment`);
  }
  const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
  const handoff = readAttemptHandoffFile(slug, attempt.id);
  if (handoff === null) {
    throw new Error(`Attempt ${attempt.id} has no HANDOFF.md assignment`);
  }
  return {
    id: attempt.id,
    name: attempt.name,
    created_at: attempt.created_at,
    status: attempt.status,
    current_phase: attempt.current_phase || null,
    worker: attempt.worker || null,
    workflow,
    handoff,
  };
}

export function attemptPhases(slug, idOrName) {
  return attemptWorkflow(slug, getAttempt(slug, idOrName)).phases;
}

// ─── Gates and evidence ─────────────────────────────────────────────────────
// Playbooks declare per-phase gates (config.workflow.gates), flattened into the
// persisted workflow.json at selection time (same precedent as
// conditional_contract). Gate kinds:
//   verify   — the phase must be advanced past WITH a recorded evidence record;
//              it may also require an accepted implementation_evidence artifact
//   decision — the phase must be advanced past WITH an accepted gate record
//              (user-owned decision — see the Decision Ownership policy)
//   soft     — tracked only; advance allowed without a record unless --strict
// Records live on attempt.json: `gates[phase]` = {status: accepted|denied,
// comment, by, at} (deny requires a comment — revise-and-retry feedback) and
// `evidence[phase]` = {command, output, at}. Pending = absent (tri-state
// pending-as-absence — never "unknown"). Old attempts (no gates in their
// workflow.json) stay gate-free and behave exactly as before.

export function workflowGates(slug, idOrName) {
  return attemptWorkflow(slug, getAttempt(slug, idOrName)).gates;
}

// Deterministic audit derivation, recomputed from stored facts: an attempt is
// unaudited exactly when a gate that needs captured verification (a CLI-run
// exit-0 or a passed built-in check) carries none. Soft checks and plain
// decisions need none. Gateless workflows declare no verification contract and are never
// flagged. Derived on read — it cannot be edited into or out of existence.
// Accepts an already-loaded attempt (projections hold one) or an id/name —
// the same object-or-id contract as attemptGateState.
export function attemptAudit(slug, idOrAttempt) {
  const attempt = idOrAttempt !== null && typeof idOrAttempt === "object" ? idOrAttempt : getAttempt(slug, idOrAttempt);
  const gates = attemptWorkflow(slug, attempt).gates;
  const gated = Object.keys(gates).length > 0;
  if (!gated) return { gated: false, unaudited: false };
  const evidence = attempt.evidence || {};
  const unaudited = Object.entries(gates).some(([phase, gate]) => {
    if (gate.check) {
      const record = evidence[phase];
      return !(record?.mode === "builtin" && record.check === gate.check && record.ok === true);
    }
    if (!gateNeedsCapture(gate)) return false;
    const record = evidence[phase];
    return !(record?.exit !== undefined && record.exit === 0);
  });
  return { gated: true, unaudited };
}

// Built-in gate checks the CLI executes itself — no shell, no PATH, no typed
// evidence. Registry of check name → validator(attempt folder) returning
// { ok, output }.
export function runBuiltinCheck(slug, idOrName, check) {
  const attempt = getAttempt(slug, idOrName);
  const validators = {
    "review-json": validateAttemptReviewJson,
    "review-pass": validateAttemptReviewPass,
  };
  const validator = validators[check];
  if (!validator) throw new Error(`Unknown built-in check ${JSON.stringify(check)} — known: ${Object.keys(validators).join(", ")}`);
  return validator(join(attempt.folder));
}

// The pr-review playbook's verify gate: review.json must exist in the attempt
// folder, parse, and satisfy the real review-report schema (the exact
// validation `dirf review validate|ready review.json` performs — one schema,
// one enforcer). The verdict is derived by that schema's own rule, so a PASS
// can never carry findings: any published finding forces CONDITIONAL or FAIL,
// which replaces the old hand-rolled "closed disposition" list.
function validateAttemptReviewJson(attemptFolder) {
  const path = join(attemptFolder, "review.json");
  if (!existsSync(path)) return { ok: false, output: `review.json not found at ${path}` };
  let review;
  try {
    review = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { ok: false, output: `review.json is not valid JSON: ${error.message}` };
  }
  try {
    const verdict = deriveVerdict(review);
    return { ok: true, output: `review.json valid: verdict ${verdict}, ${review.findings.length} finding(s), ${review.verification.length} verification item(s)` };
  } catch (error) {
    return { ok: false, output: `review.json invalid: ${error.message}` };
  }
}

// For work that nobody watches: the review must also qualify, as
// `dirf review ready` requires. It does not ask GitHub for the latest commit.
function validateAttemptReviewPass(attemptFolder) {
  const result = validateAttemptReviewJson(attemptFolder);
  if (!result.ok) return result;
  const verdict = deriveVerdict(JSON.parse(readFileSync(join(attemptFolder, "review.json"), "utf8")));
  return verdict === "PASS" ? result : { ok: false, output: `review.json verdict is ${verdict}; this phase needs PASS. Fix the findings and review the new commit.` };
}

// Why a phase may not be advanced past yet, or null when it can.
function gateRequirement(gates, records, evidence, attempt, phase, strict = false) {
  const gate = gates[phase];
  if (!gate) return null;
  const kind = gate.kind || "verify";
  // A built-in check gate is satisfied only by the check the CLI itself ran
  // and recorded (--run text or shell evidence can never open it).
  if (gate.check) {
    const record = evidence[phase];
    if (!record || record.mode !== "builtin" || record.check !== gate.check || record.ok !== true) {
      return { kind, reason: `Phase "${phase}" requires its built-in check "${gate.check}" — the CLI records it automatically when the check passes; typed evidence cannot satisfy it` };
    }
    return null;
  }
  if (kind === "decision") {
    if (records[phase]?.status !== "accepted") {
      return { kind, reason: `Phase "${phase}" is a decision gate — record the decision first (dirf attempt gate ... accept|deny --comment "...")` };
    }
    const governing = gate.artifact_type ? governingAttemptArtifact(attempt, gate.artifact_type) : null;
    if (gate.artifact_type && !governing) {
      return { kind, reason: `Phase "${phase}" requires an accepted governing artifact of type "${gate.artifact_type}"` };
    }
    if (gate.artifact_type === "implementation_evidence" && !governing.accepted_sha256) {
      return { kind, reason: `Phase "${phase}" requires a SHA-bound accepted implementation_evidence artifact` };
    }
    const declared = String(gate.verify || "").trim();
    if (declared && !evidence[phase]) {
      return { kind, reason: `Phase "${phase}" also requires verification evidence — pass --run ${JSON.stringify(declared)} when advancing or completing it` };
    }
    if (declared && evidence[phase].command !== declared) {
      return { kind, reason: `Phase "${phase}" evidence command must match its declared verify command: ${JSON.stringify(declared)}` };
    }
    if (declared && evidence[phase].exit !== undefined && evidence[phase].exit !== 0) {
      return { kind, reason: `Phase "${phase}" recorded run exited ${evidence[phase].exit} — gates open only on exit 0` };
    }
    return null;
  }
  if (evidence[phase]) {
    const declared = String(gate.verify || "").trim();
    if (declared && evidence[phase].command !== declared) {
      return { kind, reason: `Phase "${phase}" evidence command must match its declared verify command: ${JSON.stringify(declared)}` };
    }
    if (evidence[phase].exit !== undefined && evidence[phase].exit !== 0) {
      return { kind, reason: `Phase "${phase}" recorded run exited ${evidence[phase].exit} — gates open only on exit 0` };
    }
    const governing = gate.artifact_type ? governingAttemptArtifact(attempt, gate.artifact_type) : null;
    if (gate.artifact_type && !governing) {
      return { kind, reason: `Phase "${phase}" requires an accepted governing artifact of type "${gate.artifact_type}"` };
    }
    if (gate.artifact_type === "implementation_evidence" && !governing.accepted_sha256) {
      return { kind, reason: `Phase "${phase}" requires a SHA-bound accepted implementation_evidence artifact` };
    }
    return null;
  }
  if (kind === "soft" && !strict) return null;
  return { kind, reason: `Phase "${phase}" is a ${kind} gate — pass --run "<command>" when advancing or completing it` };
}

// Whether completion needs a fact the CLI captured for this gate. Decision
// gates without declared verification are pure records, and soft gates are
// tracked only — --strict promotes them, as it does when advancing.
export function gateNeedsCapture(gate, strict = false) {
  const kind = gate.kind || "verify";
  if (gate.check) return true;
  if (kind === "soft") return strict;
  return kind !== "decision" || Boolean(String(gate.verify || "").trim());
}

// Whether `dirf attempt complete` would refuse these gates whatever the agent
// does next: a denied decision, or a crossed gate with no captured proof.
export function completionRefused(gates, currentPhase) {
  return gates.some((gate) => gate.status === "denied"
    || (gate.phase !== currentPhase && gateNeedsCapture(gate) && gate.run_exit === null && gate.check_ok === null));
}

// All gate declarations for an attempt with their current record status,
// resolved from an already-loaded attempt (one workflow read — projections
// must not re-lookup per gate).
// decision gates: pending (no record) / accepted / denied.
// verify gates: pending (no evidence) / satisfied (evidence recorded).
// soft gates: pending until reached / passed once crossed / satisfied when
// evidence was recorded. Accept/deny records are decisions only; a legacy
// accept record on a verify or soft gate never substitutes for evidence, while
// a legacy denial remains visible and is never rewritten as passed.
export function attemptGateState(slug, attempt) {
  const { phases, gates } = attemptWorkflow(slug, attempt);
  const records = attempt.gates || {};
  const evidence = attempt.evidence || {};
  const currentIndex = phases.indexOf(attempt.current_phase);
  return {
    phases,
    gates: phases.filter((phase) => gates[phase]).map((phase) => {
      const phaseIndex = phases.indexOf(phase);
      const record = records[phase] || null;
      const kind = gates[phase].kind || "verify";
      const declaredVerify = String(gates[phase].verify || "").trim();
      const phaseEvidenceRaw = evidence[phase] || null;
      // Built-in check gates are satisfied only by their own recorded check;
      // captured runs additionally require exit 0; legacy text stays compatible.
      const evidenceMatches = Boolean(phaseEvidenceRaw) && (
        gates[phase].check
          ? phaseEvidenceRaw.mode === "builtin" && phaseEvidenceRaw.check === gates[phase].check && phaseEvidenceRaw.ok === true
          : (phaseEvidenceRaw.exit === undefined || phaseEvidenceRaw.exit === 0) &&
            (!declaredVerify || phaseEvidenceRaw.command === declaredVerify)
      );
      const satisfied = kind !== "decision" && evidenceMatches;
      const crossedSoftGate = kind === "soft" && (
        attempt.status === "done" || (currentIndex >= 0 && phaseIndex < currentIndex)
      );
      const artifactType = gates[phase].artifact_type || null;
      const governingArtifact = artifactType ? governingAttemptArtifact(attempt, artifactType) : null;
      // Existence alone is not enough for implementation_evidence: a historical
      // accepted artifact without a digest cannot satisfy the binding contract,
      // so the gate must project as pending exactly when enforcement would block.
      const artifactPending = artifactType && record?.status !== "denied" &&
        (!governingArtifact || (artifactType === "implementation_evidence" && !governingArtifact.accepted_sha256));
      const decisionEvidencePending = kind === "decision" && record?.status === "accepted" && declaredVerify && !evidenceMatches;
      let status = "pending";
      if (kind === "decision" && record) status = record.status;
      if (record?.status === "denied") status = "denied";
      else if (satisfied) status = "satisfied";
      else if (crossedSoftGate) status = "passed";
      if (artifactPending || decisionEvidencePending) status = "pending";
      const phaseEvidence = evidence[phase] || null;
      return {
        phase,
        kind,
        verify: gates[phase].verify || null,
        ...(gates[phase].check ? { check: gates[phase].check } : {}),
        ...(artifactType ? { artifact_type: artifactType, artifact_id: governingArtifact?.id || null } : {}),
        status,
        comment: record?.comment || null,
        by: record?.by || null,
        recorded_by: record?.recorded_by || null,
        at: record?.at || null,
        // Deterministic verification facts: exit is present only when the CLI
        // itself ran the command; built-in checks record ok instead.
        run_exit: phaseEvidence && phaseEvidence.exit !== undefined ? phaseEvidence.exit : null,
        check_ok: phaseEvidence && phaseEvidence.mode === "builtin" ? phaseEvidence.ok === true : null,
      };
    }),
  };
}

export function attemptGates(slug, idOrName) {
  return attemptGateState(slug, getAttempt(slug, idOrName)).gates;
}

export function gateIsPending(gate) {
  return !["accepted", "satisfied", "passed"].includes(gate?.status);
}

// Gates that still block or await the current/future phase. Crossed soft gates
// are history unless a legacy denial must remain visible.
export function pendingGates(slug, idOrName) {
  return attemptGateState(slug, getAttempt(slug, idOrName)).gates
    .filter(gateIsPending);
}

// Recorded verification evidence per phase (replay-don't-rerun).
export function recordedEvidence(slug, idOrName) {
  return getAttempt(slug, idOrName).evidence || {};
}

export function readAttemptHandoff(slug, idOrName) {
  const attempt = getAttempt(slug, idOrName);
  return readAttemptHandoffFile(slug, attempt.id);
}

// Direct file read (no getAttempt lookup) — used by hot loops like
// portfolioSnapshot where the attempt objects are already in hand.
export function readAttemptHandoffFile(slug, attemptId) {
  const path = join(storeAttemptDir(slug, attemptId), "HANDOFF.md");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

// Completion evidence an attempt HANDOFF.md can carry. Two deliberately
// conservative signals: an explicit handoff status line, or a
// filled-in "## Completed" section (the workflow template writes that section
// with "(none yet)" as a placeholder, so an empty section is NOT evidence).
export function handoffHasCompletionEvidence(markdown) {
  if (!markdown) return false;
  if (/^##\s*Status:\s*Complete\.?\s*$/m.test(markdown)) return true;
  return /^##\s+Completed\b/m.test(markdown) && !/\(\s*none yet\s*\)/i.test(markdown);
}

// The status the store should REPORT for an attempt. Lifecycle states (done,
// in_progress, blocked) always win — they are authoritative. planned/historical
// attempts are upgraded to done when their handoff carries completion evidence
// (status_source distinguishes "handoff" from "lifecycle" so the view never
// lies about where a status came from). Reading is cheap (one tiny file per
// attempt) and the store itself is never mutated by this.
export function effectiveAttemptStatus(slug, attempt) {
  if (["done", "closed", "in_progress", "blocked", "abandoned"].includes(attempt.status)) {
    return { status: attempt.status, status_source: "lifecycle" };
  }
  // An unreadable gate (for example an accepted artifact edited or deleted
  // after acceptance) must never upgrade the attempt to done — degrade to the
  // lifecycle status instead of crashing read-only projections.
  let gatesCleared = true;
  try {
    gatesCleared = !attemptGateState(slug, attempt).gates.some(gateIsPending);
  } catch {
    gatesCleared = false;
  }
  if (handoffHasCompletionEvidence(readAttemptHandoffFile(slug, attempt.id)) && gatesCleared) {
    return { status: "done", status_source: "handoff" };
  }
  return { status: attempt.status, status_source: "lifecycle" };
}

function handoffNextAction(handoff) {
  if (!handoff) return null;
  const match = handoff.match(/^## Exact next action\s*\r?\n+([\s\S]*?)(?=^## |\s*$)/m);
  const value = match?.[1]?.trim();
  return value && !/^_\(.*\)_$/.test(value) ? value : null;
}

export function attemptNextAction(slug, idOrName) {
  return handoffNextAction(readAttemptHandoff(slug, idOrName));
}

function handoffUpdatedAt(markdown, path, parsed = parseCurrentHandoff(markdown)) {
  const recorded = Date.parse(parsed.lastUpdated || "");
  if (Number.isFinite(recorded)) return recorded;
  return existsSync(path) ? statSync(path).mtimeMs : 0;
}

function handoffWorkReferences(markdown) {
  const references = new Set();
  const current = parseCurrentHandoff(markdown);
  if (current.workItem) references.add(current.workItem.trim().toLowerCase());
  const legacyCurrentText = [current.objective, current.nextAction, current.currentPhase].filter(Boolean).join("\n");
  for (const match of legacyCurrentText.matchAll(/\bPR\s*#?\s*(\d+)\b/gi)) {
    references.add(`pr:${match[1]}`);
  }
  for (const match of legacyCurrentText.matchAll(/\/pull\/(\d+)\b/gi)) {
    references.add(`pr:${match[1]}`);
  }
  for (const match of legacyCurrentText.matchAll(/\b[\w.-]+\/[\w.-]+#(\d+)\b/gi)) references.add(`pr:${match[1]}`);
  if (/\b(?:pr|pull request|review|merge)\b/i.test(legacyCurrentText)) {
    for (const match of legacyCurrentText.matchAll(/(?:^|\s)#(\d+)\b/g)) references.add(`pr:${match[1]}`);
  }
  return references;
}

function revisionRelation(target, currentRevision, candidateRevision) {
  if (!/^[0-9a-f]{40}$/i.test(currentRevision || "") || !/^[0-9a-f]{40}$/i.test(candidateRevision || "")) return "unknown";
  if (currentRevision.toLowerCase() === candidateRevision.toLowerCase()) return "same";
  const commitExists = (revision) => {
    try {
      execFileSync("git", ["-C", target, "cat-file", "-e", `${revision}^{commit}`], {
        timeout: GIT_TIMEOUT, windowsHide: true, stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  };
  if (!commitExists(currentRevision) || !commitExists(candidateRevision)) return "unknown";
  const isAncestor = (older, newer) => {
    try {
      execFileSync("git", ["-C", target, "merge-base", "--is-ancestor", older, newer], {
        timeout: GIT_TIMEOUT, windowsHide: true, stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  };
  if (isAncestor(currentRevision, candidateRevision)) return "candidate_newer";
  if (isAncestor(candidateRevision, currentRevision)) return "current_newer";
  return "conflict";
}

function buildRevisionGraph(target, revisions) {
  if (revisions.length < 2) return new Map();
  try {
    const output = execFileSync("git", ["-C", target, "rev-list", "--parents", ...revisions], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 32 * 1024 * 1024,
    });
    return new Map(output.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [commit, ...parents] = line.trim().split(/\s+/).map((value) => value.toLowerCase());
      return [commit, parents];
    }));
  } catch {
    return null;
  }
}

function existingCommitRevisions(target, revisions) {
  if (!revisions.length) return new Set();
  try {
    const output = execFileSync("git", ["-C", target, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      encoding: "utf8",
      input: `${revisions.join("\n")}\n`,
      timeout: GIT_TIMEOUT,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    return new Set(output.trim().split(/\r?\n/).filter(Boolean).flatMap((line) => {
      const [object, type] = line.trim().split(/\s+/);
      return type === "commit" ? [object.toLowerCase()] : [];
    }));
  } catch {
    return new Set();
  }
}

function graphContainsAncestor(graph, ancestor, descendant) {
  if (!graph) return false;
  const wanted = ancestor.toLowerCase();
  const pending = [descendant.toLowerCase()];
  const visited = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (current === wanted) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(graph.get(current) || []));
  }
  return false;
}

// An attempt can become stale when another attempt records newer work for the
// same pull request. Keep the old handoff for audit history, but do not present
// its old next step as safe current guidance.
export function attemptContextState(slug, idOrName, options = {}) {
  const attempts = options.attempts || listAttempts(slug);
  const attempt = options.attempt?.id === idOrName
    ? options.attempt
    : getAttemptFromList(slug, attempts, idOrName);
  if (options.bounded) {
    // Keep startup output scoped to the active work item, but inspect other
    // attempt handoffs for that same item. A rejected canonical write can leave
    // newer or unverifiable work only in its attempt handoff; considering the
    // canonical snapshot alone would then expose stale next-step guidance.
    const entry = attemptContextEntry(slug, attempt);
    const repositoryPath = repositoryPathForAttempts(slug, attempts);
    const entries = [entry];
    const canonicalPath = join(storeProjectDir(slug), "HANDOFF.md");
    const canonical = (options.readOnly ? readProjectHandoffFile(slug) : readHandoff(slug)) || "";
    const canonicalParsed = parseCurrentHandoff(canonical);
    if (canonicalParsed.attemptId) {
      entries.push({
        id: canonicalParsed.attemptId,
        handoffPath: canonicalPath,
        nextAction: handoffNextAction(canonical),
        references: handoffWorkReferences(canonical),
        updatedAt: handoffUpdatedAt(canonical, canonicalPath, canonicalParsed),
        updateNumber: canonicalParsed.updateNumber,
        reviewRevision: canonicalParsed.reviewRevision,
      });
    }
    if (entry.references.size === 0) return contextForAttempt(entry, entries, repositoryPath);
    const { entries: allAttemptEntries } = attemptContextEntries(slug, attempts, entry);
    entries.unshift(...allAttemptEntries.filter((candidate) => candidate !== entry
      && [...entry.references].some((reference) => candidate.references.has(reference))));
    return contextForAttempt(entry, entries, repositoryPath);
  }
  const { entries, repositoryPath } = attemptContextEntries(slug, attempts);
  const entry = entries.find((candidate) => candidate.id === attempt.id);
  return contextForAttempt(entry, entries, repositoryPath);
}

function checkpointIsNewer(current, candidate) {
  if (candidate.updateNumber && current.updateNumber) return candidate.updateNumber > current.updateNumber;
  if (candidate.updateNumber) return true;
  if (current.updateNumber) return false;
  return candidate.updatedAt > current.updatedAt;
}

// A reviewed commit that already reached the remote default branch makes a
// pre-merge next step ("decide whether to merge") obsolete. Read local refs
// only: no fetch, and no guessed branch when origin/HEAD is not recorded.
function integratedReview(repositoryPath, revision) {
  if (!repositoryPath || !/^[0-9a-f]{40}$/i.test(revision || "")) return null;
  const ref = git(repositoryPath, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], { allowFailure: true });
  if (!ref) return null;
  const sha = revision.toLowerCase();
  if (git(repositoryPath, ["merge-base", sha, ref], { allowFailure: true }).toLowerCase() !== sha) return null;
  // It landed at the oldest first-parent commit that descends from it. The
  // descendant set uses the full graph: a PR branch that merged main after
  // review reaches the main line through a second parent. A revision that is
  // itself on the main line (fast-forward, or the tip) landed when committed.
  const descendants = new Set(git(repositoryPath, ["rev-list", "--ancestry-path", `${sha}..${ref}`], { allowFailure: true })
    .split(/\r?\n/).filter(Boolean));
  const mainLine = git(repositoryPath, ["log", "--first-parent", "--format=%H %P %ct", `${sha}..${ref}`], { allowFailure: true })
    .split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter(([commit]) => descendants.has(commit));
  const oldest = mainLine.at(-1);
  const landed = !oldest || oldest[1] === sha
    ? git(repositoryPath, ["log", "-1", "--format=%ct", sha], { allowFailure: true })
    : oldest.at(-1);
  const landedAt = Number(landed) * 1000;
  return landedAt > 0 ? { ref, revision: sha, landedAt } : null;
}

function contextForAttempt(entry, entries, repositoryPath, relationFor = revisionRelation, integrationFor = integratedReview) {
  const relations = new Map();
  const newerRelated = entries
    .filter((candidate) => candidate !== entry
      && (candidate.id === entry.id
        || [...entry.references].some((reference) => candidate.references.has(reference))))
    .map((candidate) => {
      const revision = candidate.reviewRevision || "";
      if (!relations.has(revision)) {
        relations.set(revision, relationFor(repositoryPath, entry.reviewRevision, candidate.reviewRevision));
      }
      const relation = relations.get(revision);
      return {
        ...candidate,
        relation,
        supersedes: relation === "candidate_newer"
          || relation === "conflict"
          || (relation === "unknown" && entry.reviewRevision && candidate.reviewRevision && entry.reviewRevision !== candidate.reviewRevision)
          || (["same", "unknown"].includes(relation) && checkpointIsNewer(entry, candidate)),
      };
    })
    .filter((candidate) => candidate.supersedes)
    .sort((left, right) => {
      const priority = (value) => value === "candidate_newer" ? 2 : value === "conflict" ? 1 : 0;
      return priority(right.relation) - priority(left.relation)
        || (right.updateNumber || 0) - (left.updateNumber || 0)
        || right.updatedAt - left.updatedAt;
    })[0] || null;

  const needsRefresh = Boolean(newerRelated);
  const conflict = newerRelated?.relation === "conflict";
  const unverifiedRevisions = newerRelated?.relation === "unknown"
    && entry.reviewRevision
    && newerRelated.reviewRevision
    && entry.reviewRevision !== newerRelated.reviewRevision;
  const requiresReconciliation = Boolean(conflict || unverifiedRevisions);
  // Related-task warnings take priority. Otherwise a checkpoint written before
  // its reviewed commit landed is guidance about a merge that already happened;
  // any later checkpoint is the owner's current word and is shown as recorded.
  const integrated = !needsRefresh && entry.reviewRevision
    ? integrationFor(repositoryPath, entry.reviewRevision)
    : null;
  const mergedSince = integrated && entry.updatedAt < integrated.landedAt ? integrated : null;
  return {
    needs_refresh: needsRefresh,
    next_action: needsRefresh || mergedSince ? null : entry.nextAction,
    review_integrated: mergedSince
      ? { ref: mergedSince.ref, revision: mergedSince.revision, landed_at: new Date(mergedSince.landedAt).toISOString() }
      : null,
    related_task_relation: newerRelated?.relation || null,
    related_task_requires_reconciliation: requiresReconciliation,
    related_attempt_id: newerRelated?.id || null,
    related_handoff_path: newerRelated?.handoffPath || null,
    newer_attempt_id: requiresReconciliation ? null : newerRelated?.id || null,
    newer_handoff_path: requiresReconciliation ? null : newerRelated?.handoffPath || null,
    attention: needsRefresh
      ? conflict
        ? "Two tasks point to different PR commits. Check the current PR commit, update the task that matches it, and stop or update the other task before continuing."
        : unverifiedRevisions
          ? "DIRF cannot tell which task matches the current PR version. Check or fetch the current PR commit, update the matching task, and stop or update the other task before continuing."
        : "Newer project work may have changed this task. Check the other review before continuing."
      : mergedSince
        ? `Reviewed commit ${mergedSince.revision.slice(0, 7)} is already in ${mergedSince.ref}. This task's next step was recorded before it landed.`
        : null,
  };
}

// Parse each handoff once so list views do not repeatedly re-read every task.
// Work identity is checked before any Git ancestry command is run.
function attemptContextEntry(slug, attempt) {
  const handoffPath = join(storeAttemptDir(slug, attempt.id), "HANDOFF.md");
  const handoff = readAttemptHandoffFile(slug, attempt.id) || "";
  const parsed = parseCurrentHandoff(handoff);
  return {
    id: attempt.id,
    handoffPath,
    nextAction: handoffNextAction(handoff),
    references: handoffWorkReferences(handoff),
    updatedAt: handoffUpdatedAt(handoff, handoffPath, parsed),
    updateNumber: parsed.updateNumber,
    reviewRevision: parsed.reviewRevision,
  };
}

function repositoryPathForAttempts(slug, attempts) {
  const project = getProject(slug);
  // Skip removed worktrees: Git commands there fail, which would turn every
  // revision comparison into "unknown".
  return attempts.find((attempt) => attempt.responsibility_path && existsSync(attempt.responsibility_path))?.responsibility_path
    || (project && localMainPath(project))
    || process.cwd();
}

function attemptContextEntries(slug, attempts = listAttempts(slug), seededEntry = null) {
  const entries = attempts.map((attempt) => seededEntry?.id === attempt.id
    ? seededEntry
    : attemptContextEntry(slug, attempt));
  const repositoryPath = repositoryPathForAttempts(slug, attempts);
  return { entries, repositoryPath };
}

export function attemptContextStates(slug) {
  const { entries, repositoryPath } = attemptContextEntries(slug);
  const referenceCounts = new Map();
  for (const entry of entries) {
    for (const reference of entry.references) referenceCounts.set(reference, (referenceCounts.get(reference) || 0) + 1);
  }
  const revisions = [...new Set(entries
    .filter((entry) => [...entry.references].some((reference) => referenceCounts.get(reference) > 1))
    .map((entry) => entry.reviewRevision?.toLowerCase())
    .filter((revision) => /^[0-9a-f]{40}$/.test(revision || "")))];
  const existingRevisions = existingCommitRevisions(repositoryPath, revisions);
  const graph = buildRevisionGraph(repositoryPath, revisions.filter((revision) => existingRevisions.has(revision)));
  const relations = new Map();
  const relationFor = (_target, current, candidate) => {
    const key = `${current || ""}:${candidate || ""}`;
    if (!relations.has(key)) {
      let relation = "unknown";
      if (existingRevisions.has(current?.toLowerCase()) && existingRevisions.has(candidate?.toLowerCase())) {
        if (current.toLowerCase() === candidate.toLowerCase()) relation = "same";
        else if (graphContainsAncestor(graph, current, candidate)) relation = "candidate_newer";
        else if (graphContainsAncestor(graph, candidate, current)) relation = "current_newer";
        else if (graph) relation = "conflict";
      }
      relations.set(key, relation);
    }
    return relations.get(key);
  };
  const integrations = new Map();
  const integrationFor = (target, revision) => {
    const key = revision.toLowerCase();
    if (!integrations.has(key)) integrations.set(key, integratedReview(target, revision));
    return integrations.get(key);
  };
  return new Map(entries.map((entry) => [entry.id, contextForAttempt(entry, entries, repositoryPath, relationFor, integrationFor)]));
}

// Canonical project guidance is a fallback. If an attempt contains newer or
// conflicting guidance for the same work item, withhold the fallback instead
// of exposing an obsolete next step.
export function projectHandoffContextState(slug) {
  const handoff = readHandoff(slug);
  if (handoff === null) return {
    handoff: null,
    needs_refresh: false,
    related_task_relation: null,
    related_task_requires_reconciliation: false,
    related_attempt_id: null,
    related_handoff_path: null,
    newer_attempt_id: null,
    newer_handoff_path: null,
    attention: null,
  };
  const path = join(storeProjectDir(slug), "HANDOFF.md");
  const parsed = parseCurrentHandoff(handoff);
  const { entries, repositoryPath } = attemptContextEntries(slug);
  const entry = {
    id: "project-handoff",
    handoffPath: path,
    nextAction: handoffNextAction(handoff),
    references: handoffWorkReferences(handoff),
    updatedAt: handoffUpdatedAt(handoff, path, parsed),
    updateNumber: parsed.updateNumber,
    reviewRevision: parsed.reviewRevision,
  };
  const context = contextForAttempt(entry, entries, repositoryPath);
  return { ...context, handoff: context.needs_refresh ? null : handoff };
}
export function attemptResponsibility(slug, worktreePath, options = {}) {
  const key = normalizeIdentityKey(worktreePath);
  const attempts = (options.attempts || listAttempts(slug)).filter((attempt) =>
    attempt.status === "in_progress" &&
    attempt.responsibility_path &&
    normalizeIdentityKey(attempt.responsibility_path) === key);
  if (!attempts.length) return { state: "idle", attempts: [] };
  if (attempts.length === 1) return { state: "active", attempt: attempts[0], attempts };
  return { state: "conflict", attempts };
}

function startTrackingAttemptLocked(slug, idOrName, now = new Date()) {
  const attempt = getAttempt(slug, idOrName);
  if (attempt.tracked) return attempt;
  return writeAttempt(slug, {
    ...attempt,
    schema_version: 2,
    status: "planned",
    current_phase: null,
    worker: null,
    blocker: null,
    updated_at: now.toISOString(),
    worktree_path: null,
  });
}

export function startTrackingAttempt(slug, idOrName, now = new Date()) {
  return withProgressLock(slug, () => startTrackingAttemptLocked(slug, idOrName, now));
}

// Outcomes for attempts closed outside the phase lifecycle. Distinct from
// abandonment: the work shipped, but its phases were not all recorded.
export const CLOSE_OUTCOMES = new Set(["shipped"]);

function updateAttemptLifecycleLocked(slug, idOrName, action, options = {}, now = new Date()) {
  let attempt = getAttempt(slug, idOrName);
  if (!attempt.tracked) throw new Error(`Attempt ${attempt.id} is historical. Start tracking it first.`);
  const phases = attemptPhases(slug, attempt.id);
  const timestamp = now.toISOString();

  if (action === "start") {
    if (attempt.status !== "planned") throw new Error("Only a planned attempt can start");
    if (!phases.length) throw new Error("Attempt workflow has no phases");
    attempt = { ...attempt, status: "in_progress", current_phase: phases[0], blocker: null };
  } else if (action === "assign") {
    const worker = String(options.worker || "").trim();
    if (!worker) throw new Error("worker is required");
    attempt = { ...attempt, worker };
  } else if (action === "advance") {
    if (attempt.status !== "in_progress") throw new Error("Only an in-progress attempt can advance");
    const index = phases.indexOf(attempt.current_phase);
    if (index < 0 || index >= phases.length - 1) throw new Error("Attempt is already at its final phase");
    const leaving = phases[index];
    const evidence = { ...(attempt.evidence || {}) };
    if (options.evidence) {
      const command = String(options.evidence.command || "").trim();
      if (!command) throw new Error("evidence command must not be empty");
      // Spread the whole captured record: --run carries exit and an output
      // digest, built-in checks carry mode/check/ok. The gate logic reads
      // those facts; stripping them here would erase the verification.
      evidence[leaving] = { ...options.evidence, command, output: options.evidence.output ? String(options.evidence.output) : null, at: timestamp };
    }
    const requirement = gateRequirement(workflowGates(slug, attempt.id), attempt.gates || {}, evidence, attempt, leaving, options.strict === true);
    if (requirement) throw new Error(requirement.reason);
    // Only introduce the evidence key when it has content — gate-free attempts
    // stay byte-identical to how they were written before.
    attempt = { ...attempt, current_phase: phases[index + 1], ...(Object.keys(evidence).length ? { evidence } : {}) };
  } else if (action === "block") {
    const blocker = String(options.reason || "").trim();
    if (!blocker) throw new Error("blocker reason is required");
    if (!new Set(["planned", "in_progress"]).has(attempt.status)) throw new Error("Only planned or in-progress attempts can be blocked");
    const wait = options.wait === "input" || options.wait === "blocker" ? options.wait : null;
    attempt = { ...attempt, status: "blocked", blocker, blocked_syncs: 0, ...(wait ? { wait } : {}) };
  } else if (action === "gate") {
    if (attempt.status !== "in_progress") throw new Error("Only an in-progress attempt can record a gate decision");
    const phase = String(options.phase || "").trim();
    if (!phase) throw new Error("gate phase is required");
    if (!phases.includes(phase)) throw new Error(`Unknown phase ${JSON.stringify(phase)} — no such workflow phase`);
    const gate = workflowGates(slug, attempt.id)[phase];
    if (gate?.kind !== "decision") {
      throw new Error(`Phase ${JSON.stringify(phase)} is not a decision gate — record verification with dirf attempt advance --evidence instead`);
    }
    const decision = options.decision;
    if (decision !== "accept" && decision !== "deny") throw new Error('gate decision must be "accept" or "deny"');
    const comment = String(options.comment || "").trim();
    if (decision === "deny" && !comment) throw new Error("denial requires a comment (revise-and-retry feedback)");
    const gates = {
      ...(attempt.gates || {}),
      // by = the human the decision belongs to; recorded_by = the agent
      // harness that typed the command (captured from the environment by the
      // CLI). Keeping them separate keeps Decision Ownership honest.
      [phase]: { status: decision === "accept" ? "accepted" : "denied", comment: comment || null, by: attempt.worker || options.worker || null, recorded_by: options.recordedBy || null, at: timestamp },
    };
    attempt = { ...attempt, gates };
  } else if (action === "reopen") {
    if (!new Set(["blocked", "done", "closed", "abandoned"]).has(attempt.status)) throw new Error("Only blocked, done, closed, or abandoned attempts can reopen");
    attempt = {
      ...attempt,
      status: "in_progress",
      current_phase: attempt.current_phase || phases[0] || null,
      blocker: null,
      wait: null,
      blocked_syncs: 0,
      completed_at: null,
      abandoned_at: null,
      abandonment_reason: null,
      closed_at: null,
      outcome: null,
      closure: null,
    };
  } else if (action === "abandon") {
    projectExecutionAuthority(slug, executionAuthorityHash(options.authorityToken));
    const reason = String(options.reason || "").trim();
    if (!reason) throw new Error("abandonment reason is required");
    if (!new Set(["planned", "in_progress", "blocked"]).has(attempt.status)) {
      throw new Error("Only planned, in-progress, or blocked attempts can be abandoned");
    }
    attempt = {
      ...attempt,
      status: "abandoned",
      blocker: null,
      wait: null,
      current_execution: null,
      abandoned_at: timestamp,
      abandonment_reason: reason,
    };
  } else if (action === "close") {
    // Closing records work that shipped outside the phase lifecycle (for
    // example a merged pull request). It never writes phase evidence or gate
    // records: the closure evidence lives only in `closure`, so a closed
    // attempt is never mistaken for a Done Attempt whose phases ran.
    const outcome = String(options.outcome || "").trim();
    if (!CLOSE_OUTCOMES.has(outcome)) throw new Error(`close outcome must be one of: ${[...CLOSE_OUTCOMES].join(", ")}`);
    if (!new Set(["planned", "in_progress", "blocked"]).has(attempt.status)) {
      throw new Error("Only planned, in-progress, or blocked attempts can close");
    }
    const prs = (options.prs || []).map((pr) => {
      const record = typeof pr === "object" && pr !== null ? pr : { number: pr };
      const number = Number(record.number);
      if (!Number.isInteger(number) || number < 1) throw new Error(`invalid pull-request number ${JSON.stringify(record.number)}`);
      return {
        number,
        url: record.url ? String(record.url) : null,
        merge_commit: record.merge_commit ? String(record.merge_commit) : null,
        merged_at: record.merged_at ? String(record.merged_at) : null,
      };
    });
    const commits = (options.commits || []).map((commit) => String(commit).trim()).filter(Boolean);
    for (const commit of commits) {
      if (!/^[0-9a-f]{7,40}$/i.test(commit)) throw new Error(`invalid commit ${JSON.stringify(commit)}`);
    }
    const note = String(options.note || "").trim() || null;
    if (!prs.length && !commits.length && !note) throw new Error("close requires evidence: merged pull requests, commits, or a note");
    attempt = {
      ...attempt,
      status: "closed",
      outcome,
      blocker: null,
      wait: null,
      current_execution: null,
      closed_at: timestamp,
      closure: {
        outcome,
        prs,
        commits,
        note,
        verified_by: options.verifiedBy === "gh" ? "gh" : "manual",
        phase_at_close: attempt.current_phase || null,
        at: timestamp,
      },
    };
  } else if (action === "complete") {
    if (attempt.status !== "in_progress") throw new Error("Only an in-progress attempt can complete");
    if (!phases.length || attempt.current_phase !== phases.at(-1)) throw new Error("Attempt must reach its final phase before completion");
    if (options.confirm !== true) throw new Error("Confirm the final done-when checks before completion");
    const finalPhase = phases.at(-1);
    const evidence = { ...(attempt.evidence || {}) };
    if (options.evidence) {
      const command = String(options.evidence.command || "").trim();
      if (!command) throw new Error("evidence command must not be empty");
      evidence[finalPhase] = { ...options.evidence, command, output: options.evidence.output ? String(options.evidence.output) : null, at: timestamp };
    }
    const requirement = gateRequirement(
      workflowGates(slug, attempt.id),
      attempt.gates || {},
      evidence,
      attempt,
      finalPhase,
      options.strict === true,
    );
    if (requirement) throw new Error(requirement.reason);
    // A gated workflow declares a verification contract: completion is
    // deterministic about it. Every gate must carry captured facts (a run the
    // CLI executed with exit 0, or a built-in check that passed), and the
    // task handoff must be at least as fresh as the last phase write —
    // Handoff-Before-Switch, checked instead of remembered.
    const gatesMap = workflowGates(slug, attempt.id);
    if (Object.keys(gatesMap).length > 0) {
      // The check must see the evidence from THIS completion call, so read
      // the gate state through the merged attempt, not the stale one.
      const state = attemptGateState(slug, { ...attempt, evidence });
      for (const gate of state.gates) {
        const captured = gate.run_exit !== null || gate.check_ok !== null;
        // A denial recorded after the phase was crossed still stands.
        if (gate.status === "denied" && gate.kind === "decision") {
          throw new Error(`Gate "${gate.phase}" was denied${gate.comment ? ` (${gate.comment})` : ""}, and a denied decision cannot complete. After the user accepts it, record that: dirf attempt gate ${attempt.id} "${gate.phase}" accept --comment "..."`);
        }
        if (gateNeedsCapture(gate, options.strict === true) && !captured) {
          if (gate.kind === "soft") {
            throw new Error(`Soft check "${gate.phase}" has no captured verification, and --strict asks for one. Complete without --strict to accept soft checks as tracked only`);
          }
          if (gate.phase === finalPhase) {
            throw new Error(`Gate "${gate.phase}" has no captured verification; typed evidence cannot complete a gated attempt. Nothing was saved: run complete again with --run "<command>"`);
          }
          throw new Error(`Gate "${gate.phase}" has no captured verification; typed evidence cannot complete a gated attempt. No command can re-capture a gate after the fact — this attempt cannot be completed. If the work shipped, close it with its proof (dirf attempt close ${attempt.id} --evidence "..."). Otherwise abandon it (dirf attempt abandon ${attempt.id} --reason "...") and start a new attempt whose gates are crossed only by a recorded run (--run) or a passed built-in check`);
        }
        // Old attempts can hold a denial on a soft check. No command clears it.
        if (gate.status === "denied" && !captured) {
          throw new Error(`Gate "${gate.phase}" was denied. Close the attempt if the work shipped (dirf attempt close ${attempt.id} --evidence "..."), or abandon it`);
        }
      }
      const scopedPath = join(storeAttemptDir(slug, attempt.id), "HANDOFF.md");
      const scoped = parseCurrentHandoff(readAttemptHandoffFile(slug, attempt.id) || "");
      if (scoped.attemptId && scoped.attemptId !== attempt.id) {
        throw new Error(`Task handoff belongs to ${scoped.attemptId}, not ${attempt.id}`);
      }
      const hasScopedCheckpoint = scoped.attemptId === attempt.id;
      if (hasScopedCheckpoint) {
        if (scoped.currentPhase !== attempt.current_phase) {
          throw new Error(`Task handoff phase does not match ${attempt.current_phase}; record the current result before completing`);
        }
        const context = attemptContextState(slug, attempt.id, { bounded: true });
        if (context.needs_refresh) {
          throw new Error(`${context.attention} Read ${context.related_handoff_path} before completing`);
        }
      }
      // Legacy handoffs without a task identity retain the shared-summary
      // check. A saved scoped checkpoint never requires overwriting another
      // task's project summary, and a stale scoped checkpoint cannot fall back.
      const handoffPath = hasScopedCheckpoint ? scopedPath : join(storeProjectDir(slug), "HANDOFF.md");
      const label = hasScopedCheckpoint ? "Task handoff" : "Canonical handoff";
      if (!existsSync(handoffPath)) {
        throw new Error(`Write the ${label.toLowerCase()} before completing: ${handoffPath} does not exist`);
      }
      if (!hasScopedCheckpoint) {
        const canonical = parseCurrentHandoff(readHandoff(slug) || "");
        if (canonical.attemptId && canonical.attemptId !== attempt.id) {
          throw new Error(`Record a task checkpoint before completing; the canonical handoff belongs to ${canonical.attemptId}`);
        }
      }
      const handoffMtime = statSync(handoffPath).mtimeMs;
      const lastWrite = Date.parse(attempt.updated_at || attempt.created_at);
      if (handoffMtime < lastWrite) {
        throw new Error(`${label} is older than the last phase write (${new Date(handoffMtime).toISOString()} < ${attempt.updated_at}) — record a current handoff before completing`);
      }
    }
    const governingPlan = governingAttemptArtifact(attempt, "plan");
    if (governingPlan && !governingAttemptArtifact(attempt, "plan_delta")) {
      throw new Error(`Attempt with governing plan "${governingPlan.id}" requires an accepted governing plan_delta before completion`);
    }
    attempt = {
      ...attempt,
      status: "done",
      blocker: null,
      current_execution: null,
      completed_at: timestamp,
      ...(Object.keys(evidence).length ? { evidence } : {}),
    };
  } else {
    throw new Error(`Unknown attempt lifecycle action ${JSON.stringify(action)}`);
  }

  if (options.worker && action === "start") attempt.worker = String(options.worker).trim() || null;
  return writeAttempt(slug, { ...attempt, updated_at: timestamp });
}

export function updateAttemptLifecycle(slug, idOrName, action, options = {}, now = new Date()) {
  return withProgressLock(slug, () => updateAttemptLifecycleLocked(slug, idOrName, action, options, now));
}

// Guarded auto-advance: covered transitions auto-start the next
// session; the user-owned handoffs always wait). Advances through non-gated
// phases and stops AT any unsatisfied gate, reporting it. Never crosses a
// gate — the loop runs the same single-fire enforcement as `advance`.
// `evidence` (from `advance --auto --evidence`) is recorded for the FIRST
// leaving phase, so a verify gate is satisfiable in the same pass; a decision
// gate still stops and nothing is recorded for it.
function autoAdvanceLocked(slug, idOrName, { strict = false, evidence, now = new Date() } = {}) {
  let attempt = getAttempt(slug, idOrName);
  if (!attempt.tracked) throw new Error(`Attempt ${attempt.id} is historical. Start tracking it first.`);
  const phases = attemptPhases(slug, attempt.id);
  const gates = workflowGates(slug, attempt.id);
  let advanced = 0;
  let stoppedAt = null;
  for (;;) {
    if (attempt.status !== "in_progress") break;
    const index = phases.indexOf(attempt.current_phase);
    if (index < 0 || index >= phases.length - 1) break;
    const leaving = phases[index];
    const stepEvidence = advanced === 0 && evidence ? evidence : undefined;
    // The gate check must see the to-be-recorded evidence (M1), otherwise a
    // verify gate blocks the very step that would satisfy it.
    const view = stepEvidence ? { ...(attempt.evidence || {}), [leaving]: stepEvidence } : attempt.evidence || {};
    if (gateRequirement(gates, attempt.gates || {}, view, attempt, leaving, strict)) { stoppedAt = leaving; break; }
    attempt = updateAttemptLifecycleLocked(slug, attempt.id, "advance", stepEvidence ? { evidence: stepEvidence } : {}, now);
    advanced += 1;
  }
  return { attempt, advanced, stopped_at_gate: stoppedAt };
}

export function autoAdvance(slug, idOrName, options = {}) {
  return withProgressLock(slug, () => autoAdvanceLocked(slug, idOrName, options));
}

function linkAttemptWorktreeLocked(slug, idOrName, worktreePath, now = new Date()) {
  const attempt = getAttempt(slug, idOrName);
  if (!attempt.tracked) throw new Error(`Attempt ${attempt.id} is historical. Start tracking it first.`);
  const resolvedPath = resolve(String(worktreePath || ""));
  const match = inspectProjectWorktrees(slug, now).find((entry) => normalizeIdentityKey(entry.path) === normalizeIdentityKey(resolvedPath));
  if (!match) throw new Error("worktree must belong to the attempt's registered project");
  return writeAttempt(slug, { ...attempt, worktree_path: portable(resolvedPath), updated_at: now.toISOString() });
}

export function linkAttemptWorktree(slug, idOrName, worktreePath, now = new Date()) {
  return withProgressLock(slug, () => linkAttemptWorktreeLocked(slug, idOrName, worktreePath, now));
}

// The checkout-ownership rule the resume refusal enforces: an in-progress
// attempt governs a checkout when it claimed that checkout's path, or its
// current branch (stale after the claiming checkout moved on, as after a
// merge-and-switch). The refusal (claimAttemptCheckoutLocked) and callers
// that forecast it — learn's owner callout — resolve owners through this one
// predicate, so learn names an owner exactly when the resume it suggests
// would be refused.
export function checkoutOwners(slug, worktreePath, { branch = null, excludeAttemptId = null } = {}) {
  const key = normalizeIdentityKey(worktreePath);
  return listAttempts(slug).filter((candidate) =>
    candidate.id !== excludeAttemptId &&
    candidate.status === "in_progress" &&
    candidate.responsibility_path &&
    (normalizeIdentityKey(candidate.responsibility_path) === key ||
      (branch && candidate.responsibility_branch === branch)));
}

function claimAttemptCheckoutLocked(slug, idOrName, worktreePath, now = new Date()) {
  const attempt = getAttempt(slug, idOrName);
  if (!attempt.tracked) return attempt;
  const resolvedPath = resolve(String(worktreePath || ""));
  const branch = git(resolvedPath, ["branch", "--show-current"], { allowFailure: true }) || null;
  const key = normalizeIdentityKey(resolvedPath);
  const project = getProject(slug);
  // Claim needs membership, not cleanup details from status/log in every
  // worktree. Git's registered worktree list preserves the same boundary.
  const match = parseWorktreeList(git(localMainPath(project),["worktree", "list", "--porcelain"]))
    .some((entry) => normalizeIdentityKey(entry.path) === key);
  if (!match) throw new Error("checkout must belong to the attempt's registered project");
  const owner = checkoutOwners(slug, resolvedPath, { branch, excludeAttemptId: attempt.id })[0];
  if (owner) {
    // Name the field that matched and the way out, so the caller can recover
    // without re-deriving the ownership rule.
    const byPath = normalizeIdentityKey(owner.responsibility_path) === key;
    const reason = byPath
      ? `it owns ${owner.responsibility_path}`
      : `it owns branch ${branch}, claimed in ${owner.responsibility_path}`;
    const remedy = byPath
      ? `Continue ${owner.id} here, or block or close it first`
      : `Switch this checkout to another branch, or close ${owner.id} if its work has shipped`;
    throw new Error(`checkout is already governed by ${owner.id} (${reason}). ${remedy}.`);
  }
  if (!attempt.responsibility_path) {
    return writeAttempt(slug, { ...attempt, responsibility_path: portable(resolvedPath), responsibility_branch: branch, updated_at: now.toISOString() });
  }
  if (normalizeIdentityKey(attempt.responsibility_path) !== key) {
    throw new Error(`attempt ${attempt.id} is already responsible for ${attempt.responsibility_path}`);
  }
  return attempt;
}

export function claimAttemptCheckout(slug, idOrName, worktreePath, now = new Date()) {
  return withProgressLock(slug, () => claimAttemptCheckoutLocked(slug, idOrName, worktreePath, now));
}

// Declare (or clear) an attempt's edit scope: the optional path boundary the
// opt-in edit guard enforces. Declared before work starts, so the boundary
// lives in DIRF state, not in task prose. An empty or undefined list clears.
// Patterns are normalized and refused here, on write, when they could never
// match (src/scope.js owns the rule), so a stored scope always names
// something. A boundary declaration is not work: it leaves updated_at alone,
// so a gated completion still sees the task handoff as current.
export function setAttemptScopeLocked(slug, idOrName, paths) {
  const attempt = getAttempt(slug, idOrName);
  if (!attempt.tracked) throw new Error(`Attempt ${attempt.id} is historical. Start tracking it first.`);
  let scope;
  if (paths === undefined || paths === null || (Array.isArray(paths) && paths.length === 0)) {
    scope = null;
  } else {
    if (!Array.isArray(paths)) throw new Error("scope paths must be an array of glob strings");
    const trimmed = paths.map((entry) => String(entry).trim());
    if (!trimmed.length || trimmed.some((entry) => !entry)) {
      throw new Error("--paths requires at least one non-empty path pattern");
    }
    scope = { paths: trimmed.map(normalizeScopePattern) };
  }
  const stored = { ...attempt };
  if (scope) stored.scope = scope;
  else delete stored.scope;
  return writeAttempt(slug, stored);
}

export function setAttemptScope(slug, idOrName, paths) {
  return withProgressLock(slug, () => setAttemptScopeLocked(slug, idOrName, paths));
}

function executionIsFresh(execution, now) {
  if (!execution) return false;
  const observedAt = Date.parse(execution.observed_at || 0) || 0;
  return now.getTime() - observedAt <= LIVE_OBSERVATION_TTL_MS;
}

function executionIsActive(execution) {
  return execution?.status === "active" || (execution?.children || []).some((child) => child.status === "active");
}

function requiredBoundedText(value, label, maxLength) {
  const text = String(value || "").trim();
  if (!text) throw new Error(`${label} is required`);
  if (text.length > maxLength) throw new Error(`${label} must be ${maxLength} characters or fewer`);
  return text;
}

function optionalBoundedText(value, label, maxLength) {
  if (value === undefined || value === null || value === "") return null;
  return requiredBoundedText(value, label, maxLength);
}

function executionAuthorityHash(token) {
  const value = requiredBoundedText(token, "execution authority token", 4_096);
  if (value.length < 32) throw new Error("execution authority token must be at least 32 characters");
  return createHash("sha256").update(value).digest("hex");
}

function projectExecutionAuthority(slug, authorityHash) {
  const path = join(storeProjectDir(slug), "execution-authority.json");
  if (!existsSync(path)) {
    throw new Error(`execution authority is not initialized for project ${slug}; the trusted harness must bind DIRF_ORCHESTRATOR_TOKEN during setup before agents run`);
  }
  const record = JSON.parse(readFileSync(path, "utf8"));
  if (record.authority_hash !== authorityHash) {
    throw new Error(`execution authority rejected for project ${slug}; the trusted harness adapter must retain the original project capability`);
  }
}

export function bindExecutionAuthority(slug, token) {
  return withProgressLock(slug, () => {
    if (!getProject(slug)) throw new Error(`Unknown DIRF project ${slug}`);
    const authorityHash = executionAuthorityHash(token);
    const path = join(storeProjectDir(slug), "execution-authority.json");
    if (existsSync(path)) {
      const record = JSON.parse(readFileSync(path, "utf8"));
      if (record.authority_hash !== authorityHash) {
        throw new Error(`execution authority is already initialized for project ${slug}`);
      }
      return { changed: false, path };
    }
    atomicWrite(path, JSON.stringify({ schema_version: 1, authority_hash: authorityHash }, null, 2) + "\n");
    return { changed: true, path };
  });
}

function normalizeChildExecutions(children, harness) {
  if (!Array.isArray(children)) throw new Error("execution children must be an array");
  if (children.length > MAX_CHILD_EXECUTIONS) throw new Error(`execution children cannot exceed ${MAX_CHILD_EXECUTIONS}`);
  const seen = new Set();
  return children.map((child, index) => {
    if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error(`execution child ${index + 1} must be an object`);
    const childHarness = optionalBoundedText(child.harness, `execution child ${index + 1} harness`, 100) || harness;
    const sessionId = requiredBoundedText(child.sessionId || child.session_id, `execution child ${index + 1} session id`, 200);
    const key = `${childHarness}\0${sessionId}`;
    if (seen.has(key)) throw new Error(`duplicate execution child ${childHarness}:${sessionId}`);
    seen.add(key);
    const status = requiredBoundedText(child.status, `execution child ${index + 1} status`, 20);
    if (!CHILD_EXECUTION_STATUSES.has(status)) {
      throw new Error(`Invalid child execution status ${JSON.stringify(status)} — use active, idle, blocked, completed, or unknown`);
    }
    const assignment = requiredBoundedText(child.assignment, `execution child ${index + 1} assignment`, 500);
    const blocker = optionalBoundedText(child.blocker, `execution child ${index + 1} blocker`, 2_000);
    if (status === "blocked" && !blocker) throw new Error(`execution child ${index + 1} blocker is required when status is blocked`);
    return {
      harness: childHarness,
      session_id: sessionId,
      assignment,
      status,
      blocker,
      result: optionalBoundedText(child.result, `execution child ${index + 1} result`, 4_000),
      handoff: optionalBoundedText(child.handoff, `execution child ${index + 1} handoff`, 4_000),
      blocks_parent: child.blocksParent === true || child.blocks_parent === true,
    };
  });
}

function observeAttemptLocked(slug, idOrName, options, now) {
  const attempt = getAttempt(slug, idOrName);
  if (!attempt.tracked) throw new Error(`Attempt ${attempt.id} is historical. Start tracking it first.`);
  if (["done", "closed", "abandoned"].includes(attempt.status)) throw new Error(`Attempt ${attempt.id} is ${attempt.status} and cannot be observed`);
  const harness = requiredBoundedText(options.harness, "execution harness", 100);
  const sessionId = requiredBoundedText(options.sessionId, "execution session id", 200);
  const status = requiredBoundedText(options.status, "execution status", 20);
  const authorityHash = executionAuthorityHash(options.authorityToken);
  projectExecutionAuthority(slug, authorityHash);
  if (!EXECUTION_STATUSES.has(status)) {
    throw new Error(`Invalid execution status ${JSON.stringify(status)} — use active, idle, or unknown`);
  }
  const observedAt = options.observedAt ? new Date(options.observedAt) : now;
  if (!Number.isFinite(observedAt.getTime())) throw new Error("execution observed time must be a valid date");
  if (observedAt.getTime() > now.getTime()) throw new Error("execution observed time cannot be in the future");

  let worktreePath = null;
  let branch = null;
  if (options.worktreePath) {
    const resolvedPath = resolve(String(options.worktreePath));
    const project = getProject(slug);
    if (!projectOwnsKey(project, identityKeyForPath(resolvedPath))) {
      throw new Error("execution worktree must belong to the attempt's registered project");
    }
    worktreePath = portable(resolvedPath);
    branch = git(resolvedPath, ["branch", "--show-current"], { allowFailure: true }) || null;
  }

  const previous = attempt.current_execution || null;
  const sameOwner = previous?.harness === harness && previous?.session_id === sessionId;
  if (sameOwner && !worktreePath) {
    worktreePath = previous.worktree_path || null;
    branch = previous.branch || null;
  }
  if (previous?.authority_hash && previous.authority_hash !== authorityHash) {
    throw new Error(`execution authority rejected for attempt ${attempt.id}; the trusted harness adapter must retain the original project capability`);
  }
  if (previous && !previous.authority_hash) {
    throw new Error(`attempt ${attempt.id} has an observation without an authority capability; explicitly abandon and reopen it before recording new execution`);
  }
  const previousIsActive = executionIsFresh(previous, now) && executionIsActive(previous);
  if (previous && !sameOwner && previousIsActive) {
    throw new Error(`attempt ${attempt.id} has active orchestrator ${previous.harness}:${previous.session_id}; continue from ${join(attempt.folder, "HANDOFF.md")} because a fresh owner cannot be transferred`);
  }
  if (previous && !sameOwner && !String(options.transferReason || "").trim()) {
    throw new Error(`attempt ${attempt.id} has recorded orchestrator ${previous.harness}:${previous.session_id}; continue from ${join(attempt.folder, "HANDOFF.md")} or pass an explicit transfer reason`);
  }
  if (sameOwner && Date.parse(previous.observed_at || 0) > observedAt.getTime()) {
    throw new Error("execution observation is older than the current orchestrator snapshot");
  }
  if (worktreePath) {
    const worktreeKey = normalizeIdentityKey(worktreePath);
    const otherOwner = listAttempts(slug).find((candidate) => {
      if (candidate.id === attempt.id || ["done", "closed", "abandoned", "historical"].includes(candidate.status)) return false;
      const owner = candidate.current_execution;
      const ownerPath = owner?.worktree_path || candidate.responsibility_path || candidate.worktree_path;
      const sameWorktree = ownerPath && normalizeIdentityKey(ownerPath) === worktreeKey;
      const sameBranch = branch && owner?.branch && owner.branch === branch;
      return sameWorktree || sameBranch;
    });
    if (otherOwner) {
      const owner = otherOwner.current_execution;
      const ownerLabel = owner ? `${owner.harness}:${owner.session_id}` : "the recorded Attempt responsibility";
      throw new Error(`worktree or branch is owned by ${otherOwner.id} (${ownerLabel}); continue from ${join(otherOwner.folder, "HANDOFF.md")} or explicitly abandon that attempt first`);
    }
  }

  const children = options.children === undefined
    ? (sameOwner ? previous.children || [] : [])
    : normalizeChildExecutions(options.children, harness);
  const transferReason = !sameOwner ? optionalBoundedText(options.transferReason, "execution transfer reason", 2_000) : null;

  return writeAttempt(slug, {
    ...attempt,
    current_execution: {
      harness,
      session_id: sessionId,
      status,
      observed_at: observedAt.toISOString(),
      worktree_path: worktreePath,
      branch,
      children,
      authority_hash: authorityHash,
      ...(sameOwner && previous?.previous_owner ? { previous_owner: previous.previous_owner } : {}),
      ...(previous && !sameOwner ? {
        previous_owner: {
          harness: previous.harness,
          session_id: previous.session_id,
          transferred_at: observedAt.toISOString(),
          reason: transferReason,
        },
      } : {}),
    },
  });
}

// A trusted harness adapter submits one orchestrator-owned snapshot. Children
// report to that orchestrator; they never get an independent DIRF writer. The
// project lock makes worktree and branch ownership checks atomic.
export function observeAttempt(slug, idOrName, options = {}, now = new Date()) {
  return withProgressLock(slug, () => observeAttemptLocked(slug, idOrName, options, now));
}

// Backfill: promote handoff completion evidence into the lifecycle. Only
// planned/historical attempts are upgraded (in_progress/blocked stay put —
// open work is authoritative). completed_at comes from the handoff file mtime,
// i.e. when the work was actually written. Never touches the handoff itself.
function syncAttemptFromHandoffLocked(slug, idOrName) {
  const attempt = getAttempt(slug, idOrName);
  if (attempt.status === "done") return { ...attempt, changed: false, reason: "already done" };
  if (["in_progress", "blocked", "abandoned", "closed"].includes(attempt.status)) {
    const reason = attempt.status === "abandoned" || attempt.status === "closed"
      ? `status is ${attempt.status} — explicit lifecycle state wins`
      : `status is ${attempt.status} — open work wins`;
    return { ...attempt, changed: false, reason };
  }
  const handoffPath = join(storeAttemptDir(slug, attempt.id), "HANDOFF.md");
  const handoff = readAttemptHandoffFile(slug, attempt.id);
  if (!handoffHasCompletionEvidence(handoff)) {
    return { ...attempt, changed: false, reason: "no completion evidence in HANDOFF.md" };
  }
  const pending = attemptGateState(slug, attempt).gates.filter(gateIsPending);
  if (pending.length) {
    return {
      ...attempt,
      changed: false,
      reason: `workflow gates remain pending: ${pending.map(({ phase }) => phase).join(", ")}`,
    };
  }
  const completedAt = statSync(handoffPath).mtime.toISOString();
  const phases = attemptPhases(slug, attempt.id);
  return {
    ...writeAttempt(slug, {
      ...attempt,
      schema_version: 2,
      status: "done",
      current_phase: attempt.current_phase || phases.at(-1) || null,
      blocker: null,
      completed_at: completedAt,
      updated_at: completedAt,
    }),
    changed: true,
    reason: "backfilled from handoff evidence",
  };
}

export function syncAttemptFromHandoff(slug, idOrName) {
  return withProgressLock(slug, () => syncAttemptFromHandoffLocked(slug, idOrName));
}

// Automation: keep the lifecycle honest as work progresses. Called by
// `dirf record-progress`. planned → start (needs workflow phases); in_progress
// → advance until current_phase matches the reported phase (unknown phases are
// left alone — conservative). Returns the updated attempt, or null when
// nothing changed.
// The decision half (progressLifecyclePlanLocked) is separated from the
// mutation half so recordProgress can validate adjacency and gate
// satisfaction BEFORE it writes any handoff or consumes an update number —
// a rejected checkpoint must leave nothing to duplicate on retry.
function progressLifecyclePlanLocked(slug, idOrName, phase) {
  const attempt = getAttempt(slug, idOrName);
  if (!attempt?.tracked) return null;
  const phases = attemptPhases(slug, attempt.id);
  if (attempt.status === "planned") {
    if (!phases.length) return null;
    if (phase && phases.includes(phase) && phase !== phases[0]) {
      throw new Error(`recorded phase ${JSON.stringify(phase)} must be the first phase for a planned attempt — phases cannot be backfilled out of order`);
    }
    return { action: "start" };
  }
  if (attempt.status === "blocked") {
    // An accepted checkpoint on a blocked attempt is one more session that
    // saw the same blocker and did not resolve it. Count it so the summary
    // can escalate instead of re-emitting the blocker forever.
    return { countBlockedSync: true };
  }
  if (attempt.status === "in_progress" && phase && phases.includes(phase)) {
    // Deterministic adjacency: a checkpoint may name the current phase or the
    // immediate next one — never a later phase. Multi-hop jumps would let a
    // retroactive handoff pretend earlier phases happened in order.
    const currentIndex = phases.indexOf(attempt.current_phase);
    const targetIndex = phases.indexOf(phase);
    if (targetIndex !== currentIndex && targetIndex !== currentIndex + 1) {
      throw new Error(`recorded phase ${JSON.stringify(phase)} is not the current phase (${JSON.stringify(attempt.current_phase)}) or its immediate successor — phases cannot be backfilled out of order`);
    }
    if (targetIndex === currentIndex + 1) {
      const gates = workflowGates(slug, attempt.id);
      const blocker = gateRequirement(gates, attempt.gates || {}, attempt.evidence || {}, attempt, attempt.current_phase, false);
      if (blocker) {
        throw new Error(`cannot record phase ${JSON.stringify(phase)} — the gate on ${JSON.stringify(attempt.current_phase)} is unsatisfied: ${blocker.reason}`);
      }
      return { action: "advance" };
    }
    return { unchanged: attempt };
  }
  return null;
}

function applyProgressLifecyclePlanLocked(slug, idOrName, plan, now = new Date()) {
  if (!plan) return null;
  if (plan.action) return updateAttemptLifecycleLocked(slug, idOrName, plan.action, {}, now);
  if (plan.countBlockedSync) {
    const attempt = getAttempt(slug, idOrName);
    const syncs = Number.isInteger(attempt.blocked_syncs) ? attempt.blocked_syncs : 0;
    return writeAttempt(slug, { ...attempt, blocked_syncs: syncs + 1, updated_at: now.toISOString() });
  }
  return plan.unchanged;
}

function syncLifecycleFromProgressLocked(slug, idOrName, phase, now = new Date()) {
  const plan = progressLifecyclePlanLocked(slug, idOrName, phase);
  return applyProgressLifecyclePlanLocked(slug, idOrName, plan, now);
}

export function syncLifecycleFromProgress(slug, idOrName, phase, now = new Date()) {
  return withProgressLock(slug, () => syncLifecycleFromProgressLocked(slug, idOrName, phase, now));
}

const DEFAULT_SETTINGS = Object.freeze({ schema_version: 1, dirf_cli_path: null, stale_worktree_days: 14, archive_reminder_days: 30, stale_project_days: 30, stale_attempt_days: 7 });

export function readSettings() {
  const path = join(storeHome(), "settings.json");
  if (!existsSync(path)) return { ...DEFAULT_SETTINGS };
  const settings = { ...DEFAULT_SETTINGS, ...JSON.parse(readFileSync(path, "utf8")) };
  if (settings.schema_version !== 1) throw new Error(`Unsupported DIRF settings schema ${settings.schema_version}`);
  return settings;
}

export function writeSettings(patch) {
  const settings = { ...readSettings(), ...patch, schema_version: 1 };
  for (const key of ["stale_worktree_days", "archive_reminder_days", "stale_project_days", "stale_attempt_days"]) {
    if (!Number.isInteger(settings[key]) || settings[key] < 1) throw new Error(`${key} must be a positive integer`);
  }
  if (settings.dirf_cli_path !== null && (typeof settings.dirf_cli_path !== "string" || !settings.dirf_cli_path.trim())) {
    throw new Error("dirf_cli_path must be null or a non-empty string");
  }
  atomicWrite(join(storeHome(), "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  return settings;
}

function readWorktreeArchive(slug) {
  const path = join(storeProjectDir(slug), "worktrees.json");
  if (!existsSync(path)) return { schema_version: 1, archived: [] };
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeWorktreeArchive(slug, state) {
  atomicWrite(join(storeProjectDir(slug), "worktrees.json"), JSON.stringify(state, null, 2) + "\n");
}

function git(target, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", ["-C", target, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    if (allowFailure) return "";
    throw new Error(error.stderr?.trim() || error.message);
  }
}

function parseWorktreeList(output) {
  const entries = [];
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice(9) };
    } else if (current && line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (current && line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (current && line === "bare") current.bare = true;
    else if (current && line === "detached") current.detached = true;
  }
  if (current) entries.push(current);
  return entries.filter((entry) => !entry.bare);
}

export function inspectProjectWorktrees(slug, now = new Date()) {
  const project = getProject(slug);
  if (!project) throw new Error(`Unknown DIRF project ${slug}`);
  const settings = readSettings();
  const attempts = listAttempts(slug);
  const archives = readWorktreeArchive(slug).archived || [];
  const mainKey = normalizeIdentityKey(localMainPath(project));
  return parseWorktreeList(git(localMainPath(project),["worktree", "list", "--porcelain"])).map((entry) => {
    const path = resolve(entry.path);
    const key = normalizeIdentityKey(path);
    const attempt = attempts.find((item) => item.worktree_path && normalizeIdentityKey(item.worktree_path) === key) || null;
    const porcelain = git(path, ["status", "--porcelain"], { allowFailure: true });
    const dirty = Boolean(porcelain);
    const conflicted = porcelain.split(/\r?\n/).some((line) => /^(DD|AU|UD|UA|DU|AA|UU)/.test(line));
    const lastCommitRaw = git(path, ["log", "-1", "--format=%cI"], { allowFailure: true });
    const lastCommitAt = lastCommitRaw || null;
    const activity = Math.max(Date.parse(attempt?.updated_at || attempt?.created_at || 0) || 0, Date.parse(lastCommitAt || 0) || 0);
    const stale = !attempt?.status || !["done", "closed", "abandoned"].includes(attempt.status) ? now.getTime() - activity >= settings.stale_worktree_days * 86_400_000 : false;
    const archived = archives.find((item) => normalizeIdentityKey(item.path) === key) || null;
    const archiveDue = archived ? now.getTime() >= Date.parse(archived.next_prompt_at) : false;
    let cleanup_state = "active";
    if (dirty || conflicted) cleanup_state = "needs_attention";
    else if (archived && archiveDue) cleanup_state = "archive_due";
    else if (archived) cleanup_state = "archived";
    else if (!attempt) cleanup_state = "unlinked";
    else if (attempt.status === "done" || attempt.status === "closed") cleanup_state = "completed";
    else if (attempt.status === "abandoned") cleanup_state = "abandoned";
    else if (stale) cleanup_state = "stale";
    return {
      path: portable(path), branch: entry.branch || null, head: entry.head || null,
      is_main: key === mainKey, dirty, conflicted, last_commit_at: lastCommitAt,
      attempt_id: attempt?.id || null, attempt_status: attempt?.status || null,
      stale, archived, archive_due: archiveDue, cleanup_state,
    };
  });
}

export function archiveWorktree(slug, worktreePath, now = new Date()) {
  const item = inspectProjectWorktrees(slug, now).find((entry) => normalizeIdentityKey(entry.path) === normalizeIdentityKey(worktreePath));
  if (!item) throw new Error("worktree was not found");
  if (item.is_main) throw new Error("the main project checkout cannot be archived");
  if (item.dirty || item.conflicted) throw new Error("dirty or conflicted worktrees cannot be archived");
  const settings = readSettings();
  const archivedAt = now.toISOString();
  const record = { path: item.path, attempt_id: item.attempt_id, branch: item.branch, head: item.head, archived_at: archivedAt, next_prompt_at: new Date(now.getTime() + settings.archive_reminder_days * 86_400_000).toISOString() };
  const state = readWorktreeArchive(slug);
  state.archived = [...(state.archived || []).filter((entry) => normalizeIdentityKey(entry.path) !== normalizeIdentityKey(item.path)), record];
  writeWorktreeArchive(slug, state);
  return record;
}

export function remindArchivedWorktree(slug, worktreePath, now = new Date()) {
  const state = readWorktreeArchive(slug);
  const record = state.archived?.find((entry) => normalizeIdentityKey(entry.path) === normalizeIdentityKey(worktreePath));
  if (!record) throw new Error("worktree is not archived");
  record.next_prompt_at = new Date(now.getTime() + readSettings().archive_reminder_days * 86_400_000).toISOString();
  writeWorktreeArchive(slug, state);
  return record;
}

export function removeArchivedWorktree(slug, worktreePath, { approved = false } = {}, now = new Date()) {
  if (!approved) throw new Error("explicit approval is required to remove a worktree");
  const item = inspectProjectWorktrees(slug, now).find((entry) => normalizeIdentityKey(entry.path) === normalizeIdentityKey(worktreePath));
  if (!item?.archived) throw new Error("worktree is not archived");
  if (!item.archive_due) throw new Error("worktree archive reminder is not due");
  if (item.is_main || item.dirty || item.conflicted) throw new Error("worktree is not safe to remove");
  if (item.head !== item.archived.head) throw new Error("worktree HEAD changed after archive");
  const project = getProject(slug);
  git(localMainPath(project),["worktree", "remove", item.path]);
  git(localMainPath(project),["worktree", "prune"]);
  const state = readWorktreeArchive(slug);
  state.archived = (state.archived || []).filter((entry) => normalizeIdentityKey(entry.path) !== normalizeIdentityKey(item.path));
  writeWorktreeArchive(slug, state);
  return { removed: item.path, branch_preserved: item.branch };
}

export function readHandoff(slug) {
  recoverPendingProgress(slug);
  return readProjectHandoffFile(slug);
}

function readProjectHandoffFile(slug) {
  const path = join(storeProjectDir(slug), "HANDOFF.md");
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8");
}

// The canonical handoff is what a new session reads first, so it must stay
// small: longer injected context lowers adherence. Over budget is a warning,
// never an error — detail belongs in attempt handoffs and artifacts, linked.
export const HANDOFF_BUDGET_BYTES = 8192;

export function handoffBudgetWarning(markdown) {
  const bytes = Buffer.byteLength(String(markdown ?? ""), "utf8");
  if (bytes <= HANDOFF_BUDGET_BYTES) return null;
  return `Canonical handoff is ${bytes} bytes (budget ${HANDOFF_BUDGET_BYTES}). Move detail into the attempt handoff or an artifact, leave a link, and rewrite the canonical handoff.`;
}

function handoffHistoryPath(slug) {
  return join(storeProjectDir(slug), "HANDOFF-history.md");
}

export function writeHandoff(slug, markdown) {
  recoverPendingProgress(slug);
  atomicWrite(join(storeProjectDir(slug), "HANDOFF.md"), markdown);
  return { warning: handoffBudgetWarning(markdown) };
}

function progressAttempt(slug, idOrName) {
  return resolveProgressAttempt(slug, idOrName, listAttempts(slug));
}

function resolveProgressAttempt(slug, idOrName, attempts) {
  if (idOrName) {
    const exact = attempts.find((attempt) => attempt.id === idOrName);
    if (exact) return exact;
    const wanted = slugifyName(idOrName);
    const matches = attempts.filter((attempt) => slugifyName(attempt.name) === wanted);
    if (!matches.length) throw new Error(`No DIRF attempt named ${JSON.stringify(idOrName)} for project ${slug}`);
    if (matches.length > 1) {
      throw new Error(`Attempt name ${JSON.stringify(idOrName)} is ambiguous for project ${slug}; pass a full attempt id.`);
    }
    return matches[0];
  }
  if (attempts.length > 1) {
    throw new Error("Multiple attempts exist; pass --attempt <id|name> so progress is not attached to the wrong attempt.");
  }
  return attempts[0] || null;
}

const PROGRESS_LOCK_WAIT_MS = 5_000;
const PROGRESS_LOCK_STALE_MS = 30_000;
const LOCK_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function readProgressLockOwner(lockPath) {
  try {
    const owner = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8"));
    return typeof owner.token === "string" && Number.isInteger(owner.pid) && owner.pid > 0 ? owner : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function progressLockAge(lockPath, owner) {
  const createdAt = owner ? Date.parse(owner.created_at) : NaN;
  return Date.now() - (Number.isFinite(createdAt) ? createdAt : statSync(lockPath).mtimeMs);
}

function claimProgressLockReclamation(claimPath, claimantToken) {
  const claim = JSON.stringify({
    pid: process.pid,
    token: claimantToken,
    created_at: new Date().toISOString(),
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(claimPath, claim, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      if (error.code !== "EEXIST") throw error;
      try {
        const existing = JSON.parse(readFileSync(claimPath, "utf8"));
        const parsedCreatedAt = Date.parse(existing.created_at);
        const createdAt = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : statSync(claimPath).mtimeMs;
        const ownerAlive = Number.isInteger(existing.pid) && existing.pid > 0 && processIsAlive(existing.pid);
        if (Date.now() - createdAt <= PROGRESS_LOCK_STALE_MS || ownerAlive) return false;
      } catch (claimError) {
        if (claimError.code === "ENOENT") continue;
        if (!(claimError instanceof SyntaxError)) throw claimError;
        if (Date.now() - statSync(claimPath).mtimeMs <= PROGRESS_LOCK_STALE_MS) return false;
      }
      rmSync(claimPath, { force: true });
    }
  }
  return false;
}

function reclaimDeadProgressLock(lockPath, expectedOwner, claimantToken) {
  const expectedAge = progressLockAge(lockPath, expectedOwner);
  if (expectedAge <= PROGRESS_LOCK_STALE_MS) return false;
  if (expectedOwner && processIsAlive(expectedOwner.pid)) return false;

  const claimPath = join(lockPath, ".reclaim");
  if (!claimProgressLockReclamation(claimPath, claimantToken)) return false;

  try {
    const currentOwner = readProgressLockOwner(lockPath);
    const sameOwner = expectedOwner
      ? currentOwner?.token === expectedOwner.token
      : currentOwner === null;
    const currentAge = currentOwner ? progressLockAge(lockPath, currentOwner) : expectedAge;
    if (!sameOwner || currentAge <= PROGRESS_LOCK_STALE_MS) return false;
    if (currentOwner && processIsAlive(currentOwner.pid)) return false;

    const quarantine = `${lockPath}.stale-${claimantToken}`;
    renameSync(lockPath, quarantine);
    rmSync(quarantine, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(claimPath, { force: true });
  }
}

const heldProgressLocks = new Set();

function pendingProgressPath(slug) {
  return join(storeProjectDir(slug), ".pending-progress.json");
}

function recoverPendingProgress(slug) {
  if (!heldProgressLocks.has(storeProjectDir(slug)) && existsSync(pendingProgressPath(slug))) {
    withProgressLock(slug, () => {});
  }
}

function replayPendingProgressLocked(slug) {
  const path = pendingProgressPath(slug);
  if (!existsSync(path)) return;
  const pending = JSON.parse(readFileSync(path, "utf8"));
  // A replay failure must name the journal file: it survives until a read
  // succeeds, so without the path every operation for the project fails with
  // no indication of where the blocking artifact lives or how to clear it.
  const escapeHatch = `Inspect or remove ${path} to clear this error.`;
  if (pending.schema_version !== 1 || !pending.update || typeof pending.update.message !== "string"
    || Boolean(pending.requirement_transaction) !== (pending.update.requirementUpdate !== undefined)) {
    throw new Error(`Invalid pending progress checkpoint in ${path}; preserve it for recovery. ${escapeHatch}`);
  }
  let result;
  try { result = recordProgressLocked(slug, pending.update, pending.requirement_transaction || null); }
  catch (error) { throw new Error(`Pending progress could not be recovered: ${error.message}; journal: ${path}. ${escapeHatch}`); }
  if (!result.recorded) {
    throw new Error(`Pending progress could not be recovered (${result.reason}); journal: ${path}. ${escapeHatch}`);
  }
}

function withProgressLock(slug, action) {
  const lockPath = join(storeProjectDir(slug), ".record-progress.lock");
  const token = randomUUID();
  const candidatePath = `${lockPath}.candidate-${process.pid}-${token}`;
  mkdirSync(candidatePath);
  writeFileSync(join(candidatePath, "owner.json"), JSON.stringify({
    pid: process.pid,
    token,
    created_at: new Date().toISOString(),
  }), "utf8");
  const deadline = Date.now() + PROGRESS_LOCK_WAIT_MS;
  while (true) {
    if (Date.now() >= deadline) {
      rmSync(candidatePath, { recursive: true, force: true });
      throw new Error("Another progress update is still running; retry this checkpoint.");
    }
    try {
      renameSync(candidatePath, lockPath);
      break;
    } catch (error) {
      if (!existsSync(lockPath) && !["EEXIST", "ENOTEMPTY", "EPERM"].includes(error.code)) throw error;
      try {
        const owner = readProgressLockOwner(lockPath);
        if (reclaimDeadProgressLock(lockPath, owner, token)) continue;
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
        continue;
      }
      Atomics.wait(LOCK_WAIT_ARRAY, 0, 0, 25);
    }
  }
  heldProgressLocks.add(storeProjectDir(slug));
  try {
    replayPendingProgressLocked(slug);
    return action();
  } finally {
    heldProgressLocks.delete(storeProjectDir(slug));
    const owner = readProgressLockOwner(lockPath);
    if (owner?.token === token) {
      // Detach the owned directory before deleting its contents. Otherwise a
      // contender can replace the emptied directory while rmSync is finishing.
      const releasedPath = `${lockPath}.released-${token}`;
      renameSync(lockPath, releasedPath);
      rmSync(releasedPath, { recursive: true, force: true });
    }
    rmSync(candidatePath, { recursive: true, force: true });
  }
}

function nextProgressUpdateNumber(slug) {
  const path = join(storeProjectDir(slug), ".progress-sequence");
  let current = 0;
  try {
    const stored = readFileSync(path, "utf8").trim();
    if (/^\d+$/.test(stored)) {
      current = Number(stored);
      if (!Number.isSafeInteger(current) || current < 0) current = 0;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const handoffs = [readHandoff(slug), ...listAttempts(slug).map((attempt) => readAttemptHandoffFile(slug, attempt.id))];
  for (const handoff of handoffs) {
    const recorded = parseCurrentHandoff(handoff || "").updateNumber;
    if (Number.isSafeInteger(recorded) && recorded > current) current = recorded;
  }
  const next = current + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error("DIRF cannot safely save this update because the project update counter is too large.");
  }
  atomicWrite(path, `${next}\n`);
  return next;
}

function normalizeWorkItemIdentity(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}

function progressAcceptance(slug, handoffBase, { workItem, reviewRevision }) {
  const current = parseCurrentHandoff(handoffBase);
  const currentWorkItem = normalizeWorkItemIdentity(current.workItem);
  const proposedWorkItem = normalizeWorkItemIdentity(workItem);
  if (workItem !== null && workItem !== undefined && !proposedWorkItem) {
    return { accepted: false, reason: "invalid_work_item" };
  }
  if (currentWorkItem && !proposedWorkItem) {
    return { accepted: false, reason: "missing_work_item" };
  }
  if (currentWorkItem && !/^[0-9a-f]{40}$/i.test(reviewRevision || "")) {
    return { accepted: false, reason: "missing_review_revision" };
  }
  if (!proposedWorkItem || !/^[0-9a-f]{40}$/i.test(reviewRevision || "")) {
    return { accepted: true, reason: null };
  }
  if (currentWorkItem !== proposedWorkItem) {
    return { accepted: true, reason: null };
  }
  if (!/^[0-9a-f]{40}$/i.test(current.reviewRevision || "")) {
    return { accepted: true, reason: null };
  }
  const project = getProject(slug);
  const relation = revisionRelation((project && localMainPath(project)) || process.cwd(), current.reviewRevision, reviewRevision);
  if (relation === "current_newer") return { accepted: false, reason: "stale_review_revision" };
  if (relation === "conflict") return { accepted: false, reason: "conflicting_review_revision" };
  if (relation === "unknown") return { accepted: false, reason: "unverified_review_revision" };
  return { accepted: true, reason: null };
}

function attemptProgressAcceptance(slug, handoffBase, update, establishedWorkItem) {
  const expectedWorkItem = normalizeWorkItemIdentity(establishedWorkItem);
  const proposedWorkItem = normalizeWorkItemIdentity(update.workItem);
  if (update.workItem !== null && update.workItem !== undefined && !proposedWorkItem) {
    return { accepted: false, reason: "invalid_work_item" };
  }
  if (expectedWorkItem && !proposedWorkItem) {
    return { accepted: false, reason: "missing_work_item" };
  }
  if (expectedWorkItem && proposedWorkItem !== expectedWorkItem) {
    return { accepted: false, reason: "work_item_mismatch" };
  }
  return progressAcceptance(slug, handoffBase, update);
}

// Record one progress checkpoint through the canonical core so CLI and MCP
// cannot drift. Canonical and attempt handoffs independently reject revisions
// older than their current work, while an explicit attempt rejection vetoes
// the whole checkpoint. Accepted scoped history is written before the
// canonical handoff so the canonical view never claims an unrecorded attempt.
export function recordProgress(slug, { message, timestamp, phase, next, files, decisions, attemptId, workItem, reviewRevision, requirementUpdate }) {
  if (!getProject(slug)) throw new Error(`Unknown DIRF project ${slug}`);
  return withProgressLock(slug, () => recordProgressLocked(slug, { message, timestamp, phase, next, files, decisions, attemptId, workItem, reviewRevision, requirementUpdate }));
}

// The phase a checkpoint belongs to when it names none. A planned attempt
// starts with the checkpoint, so it stands at its first phase.
function standingPhase(slug, attempt) {
  if (!attempt.tracked) return null;
  if (attempt.status === "planned") return attemptPhases(slug, attempt.id)[0] || null;
  return ["in_progress", "blocked"].includes(attempt.status) ? attempt.current_phase || null : null;
}

function recordProgressLocked(slug, { message, timestamp, phase, next, files, decisions, attemptId, workItem, reviewRevision, requirementUpdate }, replayTransaction = null) {
    const attempt = progressAttempt(slug, attemptId);
    const attemptHandoff = attempt ? readAttemptHandoffFile(slug, attempt.id) : null;
    const fallback = `# DIRF Handoff\n\n## Objective\n\n${OBJECTIVE_PLACEHOLDER}\n`;
    const canonicalBase = readHandoff(slug) || fallback;
    const recordedAttemptContext = parseCurrentHandoff(attemptHandoff || "");
    const draftUpdate = {
      message,
      timestamp: timestamp || new Date().toISOString(),
      // Without a named phase, the handoff still shows where the task stands;
      // completion compares the two.
      phase: phase || (attempt ? standingPhase(slug, attempt) : null),
      next,
      files: files || [],
      ...(decisions?.length ? { decisions } : {}),
      workItem: workItem ?? recordedAttemptContext.workItem ?? null,
      reviewRevision: reviewRevision || recordedAttemptContext.reviewRevision || null,
      attemptId: attempt?.id || null,
      ...(requirementUpdate !== undefined ? { requirementUpdate } : {}),
    };
    const attemptBase = attempt ? attemptHandoff || withoutTaskHandoff(canonicalBase) : null;
    const canonicalDecision = progressAcceptance(slug, canonicalBase, draftUpdate);
    const attemptDecision = attempt
      ? attempt.status === "abandoned" || attempt.status === "closed"
        ? { accepted: false, reason: `attempt_${attempt.status}` }
        : attemptProgressAcceptance(slug, attemptBase, draftUpdate, recordedAttemptContext.workItem)
      : null;
    // An explicit attempt is the assignment authority for its checkpoint. If
    // that scoped handoff rejects a delayed revision, do not let an unrelated
    // canonical work item accidentally publish the rejected attempt data.
    const attemptRejected = Boolean(attempt && !attemptDecision.accepted);
    const canonicalAccepted = !attemptRejected && canonicalDecision.accepted;
    const recorded = !attemptRejected && (canonicalAccepted || Boolean(attemptDecision?.accepted));
    const rejectionReason = attemptRejected ? attemptDecision.reason : canonicalDecision.reason;

    // Rejected checkpoints are observational results. They must not consume a
    // sequence number, rewrite either handoff, or advance attempt lifecycle.
    if (!recorded) {
      return {
        handoff: canonicalBase,
        attempt_handoff: attemptHandoff,
        attempt,
        lifecycle: null,
        recorded: false,
        accepted: false,
        reason: rejectionReason,
        attempt_accepted: attemptDecision?.accepted ?? null,
        attempt_reason: attemptDecision?.reason ?? null,
        warning: null,
      };
    }

    // Validate-then-write: the lifecycle decision (adjacency + gate
    // enforcement) is computed BEFORE any handoff write or update-number
    // consumption, so a rejected checkpoint appends no progress section and
    // consumes no update number — a corrected retry cannot duplicate an entry.
    const lifecyclePlan = attemptDecision?.accepted
      ? progressLifecyclePlanLocked(slug, attempt.id, phase || null)
      : null;
    const lifecycleTime = new Date();
    // Rendering validates timestamp and file inputs. Do this before persisting
    // intent so invalid input cannot become a permanently failing recovery.
    if (canonicalAccepted) updateProgressSection(canonicalBase, draftUpdate);
    if (attemptDecision?.accepted) updateProgressSection(attemptBase, draftUpdate);
    if (requirementUpdate !== undefined && (!attemptId || !attemptDecision?.accepted)) throw new Error("Requirement updates require an explicitly selected, accepted attempt checkpoint");
    const requirementTransaction = requirementUpdate !== undefined
      ? prepareRequirementTransaction(attempt, requirementUpdate, { message: draftUpdate.message, timestamp: draftUpdate.timestamp }, replayTransaction)
      : null;
    // Persist the validated intent before changing its multiple projections.
    // Recovery reuses this operation; repeated history entries are deduplicated.
    if (attemptDecision?.accepted) {
      atomicWrite(pendingProgressPath(slug), JSON.stringify({ schema_version: 1, update: draftUpdate,
        ...(requirementTransaction ? { requirement_transaction: requirementTransaction } : {}) }) + "\n");
    }
    const update = { ...draftUpdate, updateNumber: nextProgressUpdateNumber(slug) };
    // A process can exit after saving the attempt but before projecting it to
    // the project handoff. Preserve that same attempt's newer durable history
    // on the next accepted write, without replacing project-specific sections.
    let canonicalProgressBase = canonicalBase;
    const canonicalContext = parseCurrentHandoff(canonicalBase);
    const historyPath = handoffHistoryPath(slug);
    const history = canonicalAccepted && existsSync(historyPath) ? readFileSync(historyPath, "utf8") : null;
    if (canonicalAccepted && attemptDecision?.accepted
      && canonicalContext.attemptId === attempt.id
      && recordedAttemptContext.updateNumber > (canonicalContext.updateNumber || 0)) {
      // Replay only what the canonical handoff is missing. Entries it already
      // holds keep their position, and entries trimmed into the history are
      // not missing; re-adding either would reorder the recency window.
      const present = (list, historyName) => new Set([...canonicalContext[list], ...historyEntries(history, historyName)]);
      const knownSteps = present("completedSteps", "Completed");
      const knownFiles = present("changedFiles", "Changed files");
      const files = recordedAttemptContext.changedFiles.filter((file) => !knownFiles.has(file));
      for (const message of recordedAttemptContext.completedSteps.filter((step) => !knownSteps.has(step))) {
        canonicalProgressBase = updateProgressSection(canonicalProgressBase, { message });
      }
      // Files are replayed on their own: a missing file must not depend on
      // its step also being missing.
      canonicalProgressBase = addChangedFiles(canonicalProgressBase, files);
    }
    // The task handoff owns a task's decisions. The project handoff names that
    // task and points to the file, so the two never hold diverging copies.
    const canonicalUpdate = attemptDecision?.accepted
      ? {
        ...update,
        decisions: undefined,
        taskHandoff: portable(join(storeAttemptDir(slug, attempt.id), "HANDOFF.md")),
      }
      : update;
    const compacted = canonicalAccepted
      ? compactProgressLists(updateProgressSection(canonicalProgressBase, canonicalUpdate), historyPath)
      : { markdown: canonicalBase, archived: {} };
    const updatedHandoff = compacted.markdown;
    const updatedAttemptHandoff = attemptDecision?.accepted
      ? updateProgressSection(attemptBase, update)
      : attemptHandoff;

    if (requirementTransaction) applyRequirementTransaction(slug, attempt.id, requirementTransaction);
    if (attemptDecision?.accepted) {
      atomicWrite(join(storeAttemptDir(slug, attempt.id), "HANDOFF.md"), updatedAttemptHandoff);
    }
    // History first: a crash between the two writes leaves entries in both
    // files, never in neither.
    if (Object.keys(compacted.archived).length) atomicWrite(historyPath, mergeProgressHistory(history, compacted.archived));
    const canonicalWarning = canonicalAccepted ? writeHandoff(slug, updatedHandoff).warning : null;
    // No bound attempt means no lifecycle plan; the canonical write above stands.
    const lifecycle = applyProgressLifecyclePlanLocked(slug, attempt?.id, lifecyclePlan, lifecycleTime);
    if (attemptDecision?.accepted) rmSync(pendingProgressPath(slug));
    return {
      handoff: updatedHandoff,
      attempt_handoff: updatedAttemptHandoff,
      attempt: requirementTransaction ? getAttempt(slug, attempt.id) : attempt,
      lifecycle,
      recorded: true,
      accepted: canonicalAccepted,
      reason: canonicalAccepted ? null : canonicalDecision.reason,
      attempt_accepted: attemptDecision?.accepted ?? null,
      attempt_reason: attemptDecision?.reason ?? null,
      warning: canonicalWarning,
    };
}

// Detect whether a target has migratable legacy state.
function hasLegacyState(targetPath) {
  const d = join(targetPath, ".dirf");
  if (!existsSync(d)) return false;
  return existsSync(join(d, "config.json")) || existsSync(join(d, "attempts"));
}

// Move the legacy per-target .dirf/ content (config, attempts, HANDOFF) into the
// store. This is the shared "content" half of migration. It is NOT guarded by
// the "already registered" check — that is the caller's responsibility
// (migrateProject for resolveProject's path; setupProject registers then calls
// this directly). Every item is moved only when the store does not already have
// it (idempotent + non-destructive): importantly, the config move is guarded by
// !existsSync(storeConfig) so setup's freshly-written schema-v2 config is never
// overwritten by the legacy v1 config. Always backs up .dirf/ -> .dirf.migrating.<ts>/
// first as a safety net.
export function migrateLegacyContent(targetPath, slug) {
  const legacyDir = join(targetPath, ".dirf");
  if (!existsSync(legacyDir)) return { migrated: false, reason: "no legacy .dirf" };

  // 1. Backup copy (before touching anything) — safety net for both call paths.
  const ts = timestampIso(new Date());
  const backup = join(targetPath, `.dirf.migrating.${ts}`);
  cpSync(legacyDir, backup, { recursive: true });

  // 2. Move state into the store.
  const storeDir = storeProjectDir(slug);
  mkdirSync(storeDir, { recursive: true });

  // config.json: upgrade schema 1 -> 2, drop attempt_root, add slug. Only move
  // if the store does NOT already have a config — setup writes schema-v2 config
  // before calling us, so in the setup path this branch is skipped (setup's
  // config wins). In the resolveProject path the store config does not exist
  // yet, so the legacy config is upgraded into place.
  const legacyConfig = join(legacyDir, "config.json");
  if (existsSync(legacyConfig)) {
    const storeConfig = join(storeDir, "config.json");
    if (!existsSync(storeConfig)) {
      const cfg = JSON.parse(readFileSync(legacyConfig, "utf8"));
      cfg.schema_version = 2;
      cfg.slug = slug;
      delete cfg.attempt_root;
      atomicWrite(storeConfig, JSON.stringify(cfg, null, 2) + "\n");
    }
  }

  // attempts/ — move whole directory contents if present, skipping any that already exist.
  const legacyAttempts = join(legacyDir, "attempts");
  if (existsSync(legacyAttempts)) {
    const storeAttempts = join(storeDir, "attempts");
    mkdirSync(storeAttempts, { recursive: true });
    for (const entry of readdirSync(legacyAttempts, { withFileTypes: true })) {
      const from = join(legacyAttempts, entry.name);
      const to = join(storeAttempts, entry.name);
      if (!existsSync(to)) moveAcrossVolumes(from, to);
    }
  }

  // HANDOFF.md — move if a canonical handoff isn't already present.
  const legacyHandoff = join(legacyDir, "HANDOFF.md");
  if (existsSync(legacyHandoff)) {
    const storeHandoff = join(storeDir, "HANDOFF.md");
    if (!existsSync(storeHandoff)) {
      const md = readFileSync(legacyHandoff, "utf8");
      atomicWrite(storeHandoff, md);
    }
  }

  return { migrated: true };
}

// Migrate a legacy per-target .dirf/ into the store. Non-destructive: backup
// copy first, register, then move state. Leaves the backup until an explicit
// migrate-cleanup. Idempotent: safe to re-run (a no-op once registered).
export function migrateProject(targetPath, slug) {
  const legacyDir = join(targetPath, ".dirf");
  if (!existsSync(legacyDir)) return { migrated: false, reason: "no legacy .dirf" };

  const registry = readRegistry();
  if (registry.projects[slug]) {
    // Already registered — migration is a no-op (conflict path handles handoff in Task 10).
    return { migrated: false, reason: "already registered" };
  }

  registerProject(targetPath);
  migrateLegacyContent(targetPath, slug);
  return { migrated: true };
}

// Promote a target's local HANDOFF.md into the store. Backs up the store's
// current handoff first (never destroy canonical to promote local).
export function importHandoff(targetPath, slug, { force = false } = {}) {
  const local = join(targetPath, ".dirf", "HANDOFF.md");
  if (!existsSync(local)) throw new Error(`No local HANDOFF.md at ${local}`);
  const storeHandoff = join(storeProjectDir(slug), "HANDOFF.md");
  if (existsSync(storeHandoff)) {
    const ts = timestampIso(new Date());
    cpSync(storeHandoff, join(storeProjectDir(slug), `HANDOFF.md.${ts}.bak`));
  }
  const markdown = readFileSync(local, "utf8");
  atomicWrite(storeHandoff, markdown);
  return { imported: true, warning: handoffBudgetWarning(markdown) };
}

// Remove the migration backup after the user confirms the store works.
export function migrateCleanup(targetPath) {
  const entries = readdirSync(targetPath);
  const backups = entries.filter((n) => n.startsWith(".dirf.migrating."));
  for (const b of backups) rmSync(join(targetPath, b), { recursive: true, force: true });
  return { removed: backups.length };
}

// ─── Side observations (`dirf notice`) ─────────────────────────────────────
// A non-derailing channel for anything NOT the current task: a side bug, a doc
// staleness, a "fix later." Append-only markdown, one entry per line, numbered
// and timestamped. Default target: the checkout owner's attempt's
// OBSERVATIONS.md. Promotable to the project-level OBSERVATIONS.md so an entry
// survives across sessions. Never flows into workflow.json or HANDOFF.md.

// The most recent attempt for a project (newest-last in listAttempts), or null.
export function latestAttempt(slug) {
  const attempts = listAttempts(slug);
  return attempts.length ? attempts.at(-1) : null;
}

function observationsFile(slug, attemptId) {
  // attemptId null/undefined => project-level file.
  return attemptId
    ? join(storeAttemptDir(slug, attemptId), "OBSERVATIONS.md")
    : join(storeProjectDir(slug), "OBSERVATIONS.md");
}

// Parse OBSERVATIONS.md back into [{n, ts, text}]. Lines that don't match the
// format are skipped (defensive — the file is agent-touched).
function parseObservations(content) {
  const entries = [];
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^(\d+)\.\s+(\S+)\s+—\s+(.*)$/);
    if (m) entries.push({ n: Number(m[1]), ts: m[2], text: m[3] });
  }
  return entries;
}

function observationAttempt(slug, attemptId, checkoutPath = process.cwd()) {
  if (attemptId) return getAttempt(slug, attemptId);
  const responsibility = attemptResponsibility(slug, checkoutPath);
  if (responsibility.state === "active") return responsibility.attempt;
  throw new Error(`No unique active attempt owns this checkout (${responsibility.state}). Use --attempt <id> or --project.`);
}

export function listObservations(slug, { attemptId, project = false, checkoutPath } = {}) {
  // Default target: the current attempt (symmetric with appendObservation).
  // project:true short-circuits to the project-level file.
  let target = attemptId;
  if (project) {
    target = null;
  } else if (target) {
    target = getAttempt(slug, target).id;
  } else if (!target) {
    target = observationAttempt(slug, null, checkoutPath).id;
  }
  const file = observationsFile(slug, target);
  if (!existsSync(file)) return [];
  return parseObservations(readFileSync(file, "utf8"));
}

// Append an observation. Default target: the current attempt (throws clearly if
// none exists). Options: { attemptId, project } — attemptId wins over default,
// project wins over both (writes the project-level file).
export function appendObservation(slug, text, { attemptId, project = false, checkoutPath } = {}) {
  const trimmed = String(text || "").trim().replace(/\s*\r?\n+\s*/g, " ");
  if (!trimmed) throw new Error("observation text must not be empty");
  let target = attemptId;
  if (project) {
    target = null;
  } else if (target) {
    target = getAttempt(slug, target).id;
  } else if (!target) {
    target = observationAttempt(slug, null, checkoutPath).id;
  }
  const file = observationsFile(slug, target);
  mkdirSync(dirname(file), { recursive: true });
  const existing = listObservations(slug, { attemptId: target, project });
  const n = existing.length ? Math.max(...existing.map((e) => e.n)) + 1 : 1;
  const ts = new Date().toISOString();
  appendFileSync(file, `${n}. ${ts} — ${trimmed}\n`, "utf8");
  return { n, ts, text: trimmed, file };
}

// Promote entry N from an attempt to the project-level file. Non-destructive:
// the source attempt keeps its log; the promoted entry is copied (re-numbered)
// into the project file.
export function promoteObservation(slug, entryN, { attemptId, checkoutPath } = {}) {
  const cur = observationAttempt(slug, attemptId, checkoutPath);
  const source = listObservations(slug, { attemptId: cur.id });
  const entry = source.find((e) => e.n === entryN);
  if (!entry) throw new Error(`No observation #${entryN} in attempt ${cur.id}. Run \`dirf notice list\` to see entries.`);
  appendObservation(slug, entry.text, { project: true });
  return { promoted: entryN, from: cur.id, text: entry.text };
}

// ─── Portfolio (cross-project view) ─────────────────────────────────────────
// A derived, read-only snapshot of every registered project: identity, an
// active/stale/completed/archived/empty classification, attempt counts and the
// latest attempt. Powers `dirf portfolio`, `dirf export obsidian|graphify` and
// (later) the flow-board app. The only project-level write is the explicit
// status override (setProjectStatus) — everything else stays derived so the
// view can never drift from the store.

// Explicit project-level statuses stored on the registry record. `null` clears
// the override and returns the project to derived classification.
export function setProjectStatus(slug, status) {
  if (status !== null && status !== "complete" && status !== "archived") {
    throw new Error(`Invalid project status ${JSON.stringify(status)} — use "complete" or "archived"`);
  }
  const registry = readRegistry();
  const record = registry.projects[slug];
  if (!record) throw new Error(`Unknown DIRF project ${slug}`);
  if (status === null) delete record.status;
  else record.status = status;
  writeRegistry(registry);
  return getProject(slug);
}

// The completion signal a project handoff can carry when it was closed by hand
// through handoff evidence rather than through the attempt lifecycle.
const HANDOFF_COMPLETE_RE = /^##\s*Status:\s*Complete\.?\s*$/m;

// Classification ladder (first match wins):
//   explicit override -> empty -> active (fresh harness evidence)
//   -> completed -> idle (open but recently observed/updated) -> stale.
export function portfolioSnapshot(now = new Date()) {
  const settings = readSettings();
  const staleDays = Number.isInteger(settings.stale_project_days) && settings.stale_project_days > 0
    ? settings.stale_project_days
    : DEFAULT_SETTINGS.stale_project_days;
  const staleMs = staleDays * 86_400_000;
  const nowMs = now.getTime();

  const projects = listProjects().map((project) => {
    const workRegistry = projectWorkSnapshot(project.slug, now);
    const attempts = workRegistry.attempts;
    const counts = { planned: 0, in_progress: 0, blocked: 0, abandoned: 0, done: 0, closed: 0, historical: 0 };
    let evidenceDone = 0;
    let lastActivity = Date.parse(project.last_seen || 0) || 0;
    for (const attempt of attempts) {
      const status = attempt.lifecycle_status;
      const source = attempt.status_source;
      if (status === "done" && source === "handoff") evidenceDone += 1;
      const key = ["planned", "in_progress", "blocked", "abandoned", "done", "closed", "historical"].includes(status) ? status : "historical";
      counts[key] += 1;
      const ts = Date.parse(attempt.updated_at || attempt.created_at || 0) || 0;
      if (ts > lastActivity) lastActivity = ts;
      const observedAt = Date.parse(attempt.execution?.observed_at || 0) || 0;
      if (observedAt > lastActivity) lastActivity = observedAt;
    }
    const tracked = attempts.filter((attempt) => attempt.tracked);
    const latest = attempts.reduce((candidate, attempt) => !candidate || attempt.id > candidate.id ? attempt : candidate, null);
    const handoffPath = join(storeProjectDir(project.slug), "HANDOFF.md");
    const handoff = readHandoff(project.slug);
    if (handoff !== null) lastActivity = Math.max(lastActivity, statSync(handoffPath).mtimeMs);
    const handoffComplete = handoff !== null && HANDOFF_COMPLETE_RE.test(handoff);
    const hasOpenWork = counts.in_progress > 0 || counts.blocked > 0;
    // A shipped closure finishes work as surely as a Done Attempt for the
    // project rollup; abandoned work still keeps the project open.
    const allTrackedDone = tracked.length > 0 && tracked.every((attempt) => ["done", "closed"].includes(attempt.lifecycle_status));
    const hasLiveWork = (workRegistry.summary.active || 0) > 0;

    let status;
    if (project.status === "complete" || project.status === "archived") status = project.status;
    else if (attempts.length === 0) status = "empty";
    else if (hasLiveWork) status = "active";
    else if (!hasOpenWork && (allTrackedDone || handoffComplete)) status = "completed";
    else if (nowMs - lastActivity < staleMs) status = "idle";
    else status = "stale";

    return {
      slug: project.slug,
      name: project.name,
      main_path: localMainPath(project),
      created_at: project.created_at,
      last_seen: project.last_seen,
      status,
      explicit_status: project.status || null,
      last_activity: lastActivity ? new Date(lastActivity).toISOString() : null,
      days_since_activity: lastActivity ? Math.max(0, Math.floor((nowMs - lastActivity) / 86_400_000)) : null,
      handoff: handoff !== null,
      attempts: { total: attempts.length, tracked: tracked.length, evidence_done: evidenceDone, ...counts },
      work_registry: workRegistry,
      latest: latest ? {
        id: latest.id,
        name: latest.name,
        status: latest.lifecycle_status,
        status_source: latest.status_source,
        current_phase: latest.current_phase || null,
        updated_at: latest.updated_at || latest.created_at,
        ...attemptContextState(project.slug, latest.id),
      } : null,
    };
  });

  const summary = { projects: projects.length };
  for (const project of projects) {
    summary[project.status] = (summary[project.status] || 0) + 1;
    for (const [key, value] of Object.entries(project.attempts)) {
      if (key === "total" || key === "tracked") continue;
      summary[`attempts_${key}`] = (summary[`attempts_${key}`] || 0) + value;
    }
  }

  return {
    generated_at: new Date(nowMs).toISOString(),
    stale_project_days: staleDays,
    summary,
    projects,
  };
}

// Point-in-time, project-scoped view for humans and board adapters. Lifecycle
// remains authoritative for completion; a host observation only answers who
// owns the work and whether that execution is live now.
export function projectWorkSnapshot(slug, now = new Date()) {
  const project = getProject(slug);
  if (!project) throw new Error(`Unknown DIRF project ${slug}`);
  const staleMs = readSettings().stale_worktree_days * 86_400_000;
  const stateOrder = ["active", "blocked", "resumable", "stale", "abandoned", "planned", "completed", "shipped", "historical", "unknown"];
  const storedAttempts = listAttempts(slug);
  const attempts = storedAttempts.map((attempt) => {
    const effective = effectiveAttemptStatus(slug, attempt);
    const nextAction = handoffNextAction(readAttemptHandoffFile(slug, attempt.id));
    const execution = attempt.current_execution || null;
    const observedAt = Date.parse(execution?.observed_at || 0) || 0;
    const updatedAt = Date.parse(attempt.updated_at || attempt.created_at || 0) || 0;
    const observationIsFresh = executionIsFresh(execution, now);
    const observationIsActive = observationIsFresh && executionIsActive(execution);
    const observationIsExpired = Boolean(execution) && !observationIsFresh;
    const hasBlockingChild = observationIsFresh &&
      (execution.children || []).some((child) => child.status === "blocked" && child.blocks_parent === true);
    const isStale = now.getTime() - Math.max(updatedAt, observedAt) >= staleMs;

    let liveState = "unknown";
    if (effective.status === "done") liveState = "completed";
    else if (effective.status === "closed") liveState = "shipped";
    else if (effective.status === "abandoned") liveState = "abandoned";
    else if (observationIsActive) liveState = "active";
    else if (attempt.status === "blocked" || hasBlockingChild) liveState = "blocked";
    else if (observationIsExpired || isStale) liveState = "stale";
    else if (attempt.status === "planned") liveState = "planned";
    else if (attempt.status === "historical") liveState = "historical";
    else if (nextAction) liveState = "resumable";

    const executionView = execution ? {
      harness: execution.harness,
      session_id: execution.session_id,
      status: execution.status,
      observed_at: execution.observed_at,
      branch: execution.branch || null,
      fresh: observationIsFresh,
      children: execution.children || [],
      ...(execution.previous_owner ? { previous_owner: execution.previous_owner } : {}),
    } : null;
    const worktreePath = execution?.worktree_path || attempt.responsibility_path || attempt.worktree_path || null;
    const handoffPath = join(attempt.folder, "HANDOFF.md");
    return {
      id: attempt.id,
      name: attempt.name,
      tracked: attempt.tracked,
      created_at: attempt.created_at,
      lifecycle_status: effective.status,
      status_source: effective.status_source,
      live_state: liveState,
      current_phase: attempt.current_phase || null,
      worker: attempt.worker || null,
      blocker: attempt.blocker || null,
      abandonment_reason: attempt.abandonment_reason || null,
      outcome: attempt.outcome || null,
      closure: attempt.closure || null,
      responsibility_branch: attempt.responsibility_branch || null,
      updated_at: attempt.updated_at || attempt.created_at,
      execution: executionView,
      worktree_path: worktreePath,
      handoff_path: existsSync(handoffPath) ? handoffPath : null,
      next_action: nextAction,
    };
  }).sort((left, right) => {
    const state = stateOrder.indexOf(left.live_state) - stateOrder.indexOf(right.live_state);
    return state || right.updated_at.localeCompare(left.updated_at);
  });

  const summary = { total: attempts.length };
  for (const attempt of attempts) summary[attempt.live_state] = (summary[attempt.live_state] || 0) + 1;
  const projectHandoffPath = join(storeProjectDir(slug), "HANDOFF.md");
  const projectHandoff = readHandoff(slug);
  const scoped = attempts.find((attempt) => ["active", "blocked", "resumable", "stale"].includes(attempt.live_state) && attempt.handoff_path) || null;
  const projectUpdatedAt = projectHandoff !== null ? statSync(projectHandoffPath).mtime : null;
  const scopedUpdatedAt = scoped?.handoff_path ? statSync(scoped.handoff_path).mtime : null;
  const useProjectHandoff = projectHandoff !== null && (!scopedUpdatedAt || projectUpdatedAt >= scopedUpdatedAt);
  const continuation = useProjectHandoff ? {
    source: "project",
    attempt_id: null,
    handoff_path: projectHandoffPath,
    next_action: handoffNextAction(projectHandoff),
    updated_at: projectUpdatedAt.toISOString(),
  } : scoped ? {
    source: "attempt",
    attempt_id: scoped.id,
    handoff_path: scoped.handoff_path,
    next_action: scoped.next_action,
    updated_at: scopedUpdatedAt.toISOString(),
  } : null;
  return {
    generated_at: now.toISOString(),
    project: {
      slug: project.slug,
      name: project.name,
      main_path: localMainPath(project),
      handoff_path: projectHandoff !== null ? projectHandoffPath : null,
    },
    summary,
    continuation,
    attempts,
  };
}
