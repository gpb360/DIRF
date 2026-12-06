// Advisory mutation check for recorded evidence commands.
//
// A green exit-0 evidence run proves the command ran, not that it could catch
// a bug. This module plants deterministic single-edit defects in temp copies of
// the checkout, re-runs the evidence command on each copy, and reports how many
// defects the command noticed. The score is advisory metadata: it never gates
// an attempt, and only a reader can tell a real gap from an equivalent edit.
//
// Learned from DeadInternetStudios/100x-engineer-skill — every property has to
// fail once on a planted bug before it counts (DIRF attempt
// 20261206T195557837Z-100x-engineer-skill). Zero runtime dependencies; Node
// built-ins only, like the rest of DIRF.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";

// Single-edit defect catalog: the edits a person makes by hand. Each entry is
// [find, replace, why]. Occurrences are exact-string; one occurrence per
// candidate defect.
const DEFECT_OPS = [
  [">=", ">", "comparison boundary loosened"],
  [">", ">=", "comparison boundary tightened"],
  ["<=", "<", "comparison boundary loosened"],
  ["<", "<=", "comparison boundary tightened"],
  ["&&", "||", "guard conjunction weakened"],
  ["||", "&&", "guard disjunction strengthened"],
  ["===", "!==", "equality inverted"],
  ["!==", "===", "inequality inverted"],
];

const MAX_CANDIDATES_PER_OP_PER_FILE = 40;
const DEFAULT_MAX_DEFECTS = 10;
const MAX_DEFECTS = 20;
const CHECKABLE_SUFFIXES = new Set([".js", ".mjs", ".cjs"]);
// Characters that would extend a matched operator into a longer one ("=" turns
// ">" into ">=", "&" turns "&" into "&&"), which would plant parse-weird or
// meaningless edits instead of the single edit the catalog names.
const OPERATOR_CHARS = "=<>!&|";

// Deterministic PRNG so the same seed plants the same defects.
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Find the index of the `occurrence`-th (0-based) standalone instance of find,
// skipping matches that touch operator-extension characters.
function nthStandalone(content, find, occurrence) {
  let seen = 0;
  let at = content.indexOf(find);
  while (at !== -1) {
    const prev = at > 0 ? content[at - 1] : "";
    const next = content[at + find.length] || "";
    if (!OPERATOR_CHARS.includes(prev) && !OPERATOR_CHARS.includes(next)) {
      if (seen === occurrence) return at;
      seen += 1;
    }
    at = content.indexOf(find, at + find.length);
  }
  return -1;
}

// Plan defects: every single-edit candidate the catalog can make in the given
// sources, in deterministic file/order order, shuffled by seed, capped at max.
export function planDefects(sources, { seed = 1, max = DEFAULT_MAX_DEFECTS } = {}) {
  const cap = Math.min(Math.max(1, max | 0), MAX_DEFECTS);
  const candidates = [];
  for (const source of sources) {
    for (const [find, replace, why] of DEFECT_OPS) {
      let occurrence = 0;
      while (occurrence < MAX_CANDIDATES_PER_OP_PER_FILE && nthStandalone(source.content, find, occurrence) !== -1) {
        candidates.push({
          path: source.path,
          find,
          replace,
          why,
          occurrence,
          // Applies this candidate's own occurrence against fresh content, so
          // two candidates of the same find never collapse into one edit.
          apply(content) {
            const i = nthStandalone(content, find, this.occurrence);
            if (i === -1) return null;
            return content.slice(0, i) + replace + content.slice(i + find.length);
          },
        });
        occurrence += 1;
      }
    }
  }
  const rand = mulberry32(seed);
  // Fisher-Yates with the seeded generator, then take the first cap.
  for (let i = candidates.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  return candidates.slice(0, cap);
}

function gitListFiles(cwd) {
  return execFileSync("git", ["-C", cwd, "ls-files", "-co", "--exclude-standard"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).split(/\r?\n/).filter(Boolean);
}

// Copy the checkout's tracked and untracked-but-not-ignored files (never
// node_modules or ignored state) into an empty directory.
export function copyCheckout(cwd, dest) {
  const files = gitListFiles(cwd);
  for (const rel of files) {
    const from = join(cwd, rel);
    const to = join(dest, rel);
    if (!existsSync(from)) continue; // deleted-but-tracked entries
    mkdirSync(join(dest, rel, ".."), { recursive: true });
    cpSync(from, to);
  }
  return files.length;
}

function syntaxOk(absPath) {
  const run = spawnSync(process.execPath, ["--check", absPath], { encoding: "utf8", timeout: 30000 });
  return run.status === 0;
}

function runCommand(command, cwd, timeoutMs) {
  const run = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = `${run.stdout || ""}\n${run.stderr || ""}`;
  const timedOut = run.signal === "SIGTERM" || run.error?.code === "ABORT_ERR";
  return { exit: run.status, timedOut, out };
}

// Run the mutation measurement. `sources` is [{path, content}] of the files
// defects may be planted into (repo-relative, /-separated). The command must
// exit 0 on the checkout as it stands, or the measurement refuses.
export function runEvidenceMutation({ command, cwd, sources, seed = 1, max = DEFAULT_MAX_DEFECTS, timeoutMs } = {}) {
  if (!command || typeof command !== "string") throw new Error("runEvidenceMutation requires an evidence command");
  if (!sources?.length) throw new Error("runEvidenceMutation requires at least one source file to mutate");

  const baselineStarted = Date.now();
  const baseline = runCommand(command, cwd, timeoutMs || 600000);
  const baselineMs = Date.now() - baselineStarted;
  if (baseline.exit !== 0) {
    return { refused: true, reason: `the command exits ${baseline.exit} on the checkout as it stands — a red command measures nothing` };
  }
  const perRunTimeout = timeoutMs || Math.max(15000, 3 * baselineMs + 5000);

  const defects = planDefects(sources, { seed, max });
  if (!defects.length) {
    return { refused: true, reason: "the catalog produced no candidate defects for the given sources" };
  }

  const results = [];
  let killed = 0;
  let survived = 0;
  let invalid = 0;
  let timeoutKilled = 0;

  for (const defect of defects) {
    const copy = mkdtempSync(join(tmpdir(), `dirf-mutate-`));
    try {
      copyCheckout(cwd, copy);
      const original = readFileSync(join(cwd, defect.path), "utf8");
      const mutated = defect.apply(original);
      if (mutated === null || mutated === original) {
        invalid += 1;
        results.push({ defect, outcome: "invalid", detail: "the edit no longer applies or changes nothing" });
        continue;
      }
      writeFileSync(join(copy, defect.path), mutated);
      const suffix = basename(defect.path).replace(/^.*\./, ".");
      if (CHECKABLE_SUFFIXES.has(suffix) && !syntaxOk(join(copy, defect.path))) {
        invalid += 1;
        results.push({ defect, outcome: "invalid", detail: "the edit left code that does not parse" });
        continue;
      }
      const run = runCommand(command, copy, perRunTimeout);
      const caught = run.exit !== 0 || run.timedOut || /\bFAIL\b/.test(run.out);
      if (caught) {
        killed += 1;
        if (run.timedOut) timeoutKilled += 1;
        results.push({ defect, outcome: "killed", exit: run.exit, timedOut: run.timedOut });
      } else {
        survived += 1;
        results.push({ defect, outcome: "survived", exit: run.exit });
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }

  const ran = killed + survived;
  return {
    refused: false,
    command,
    seed: seed | 0,
    planted: defects.length,
    invalid,
    killed,
    survived,
    timeoutKilled,
    ran,
    // Timeout kills are reported, and the score without them is the honest one
    // on a busy machine (a timeout kill is still a catch, but report both).
    score: ran > 0 ? killed / ran : null,
    scoreWithoutTimeoutKills: ran - timeoutKilled > 0 ? (killed - timeoutKilled) / (ran - timeoutKilled) : null,
    results,
  };
}

// Digest for the artifact record: binds the measurement to its inputs.
export function mutationDigest(result) {
  const slim = {
    command: result.command,
    seed: result.seed,
    planted: result.planted,
    killed: result.killed,
    survived: result.survived,
    invalid: result.invalid,
    defects: result.results.map((r) => `${r.defect.path}:${r.defect.find}->${r.defect.replace}:${r.outcome}`),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(slim)).digest("hex")}`;
}

// Collect mutable JS sources from a checkout: git-listed files under src/ (or
// an explicit list), reading content for planning.
export function collectSources(cwd, explicitFiles) {
  const files = explicitFiles?.length ? explicitFiles : gitListFiles(cwd).filter((f) => /^(src|lib)\//.test(f) && /\.(js|mjs|cjs|ts)$/.test(f));
  return files
    .filter((f) => existsSync(join(cwd, f)))
    .map((f) => ({ path: f, content: readFileSync(join(cwd, f), "utf8") }));
}
