import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  registerProject, createAttemptInStore, updateAttemptLifecycle, claimAttemptCheckout,
  attemptIdleDays, checkoutSummary, getAttempt, storeProjectDir,
} from "../src/state.js";
import { boardSnapshot } from "../src/board.js";

const CLI = resolve("src/cli.js");
const scratch = resolve(".scratch/ne007-startup");
mkdirSync(scratch, { recursive: true });
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function snapshot(root) {
  const files = [];
  const visit = folder => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) visit(path);
      else files.push([relative(root, path), digest(readFileSync(path))]);
    }
  };
  visit(root);
  return files;
}

function fixture(t) {
  const previousHome = process.env.DIRF_HOME;
  const home = mkdtempSync(join(scratch, "home-"));
  process.env.DIRF_HOME = home;
  t.after(() => { if (previousHome === undefined) delete process.env.DIRF_HOME; else process.env.DIRF_HOME = previousHome; });
  const root = mkdtempSync(join(scratch, "repo-"));
  execFileSync("git", ["init", "--quiet", root]);
  execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Fixture"]);
  const { slug } = registerProject(root);
  const add = (name, { state = "planned", owner = null, gates = {} } = {}) => {
    const attempt = createAttemptInStore(slug, name);
    writeFileSync(join(attempt.folder, "workflow.json"), JSON.stringify({ workflow: { phases: ["build", "verify"], gates } }));
    writeFileSync(join(attempt.folder, "HANDOFF.md"), `# DIRF Handoff\n\n## Attempt ID\n\n${attempt.id}\n\n## Current phase\n\nbuild\n\n## Exact next action\n\nContinue ${name}\n`);
    if (owner) claimAttemptCheckout(slug, attempt.id, owner);
    if (state !== "planned") updateAttemptLifecycle(slug, attempt.id, "start");
    if (state === "blocked") updateAttemptLifecycle(slug, attempt.id, "block", { reason: `Waiting on ${name}` });
    return attempt;
  };
  const run = (args = [], cwd = root) => {
    // The sync check adds a line when the checkout running these tests is
    // behind its origin/main. sync.test.js covers that line.
    const env = { ...process.env, DIRF_HOME: home, DIRF_SYNC_CHECK: "0" };
    delete env.DIRF_ORCHESTRATOR_TOKEN;
    return spawnSync(process.execPath, [CLI, "state", "active", ...args], { cwd, env,
      encoding: "utf8", timeout: 30000, windowsHide: true });
  };
  const json = (args = [], cwd) => {
    const result = run(["--json", ...args], cwd);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const hook = (cwd = root) => {
    const result = run(["--hook"], cwd);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  };
  const otherWorktree = (prefix = "worktree with spaces-") => {
    const other = mkdtempSync(join(scratch, prefix));
    execFileSync("git", ["-C", root, "worktree", "add", "--quiet", "--detach", other, "HEAD"]);
    return other;
  };
  return { home, root, slug, add, run, json, hook, otherWorktree };
}

test("idle startup pages blocked references without choosing or changing an owner", t => {
  const f = fixture(t);
  const blocked = Array.from({ length: 7 }, (_, i) => f.add(`blocked-${i}`, { state: "blocked" }));
  const before = snapshot(f.home);
  const first = f.json();
  assert.equal(first.state, "idle");
  assert.equal("attempt" in first, false);
  assert.equal(first.unresolved_work.total, 7);
  assert.equal(first.unresolved_work.items.length, 5);
  assert.equal(first.unresolved_work.omitted, 2);
  const second = f.json(["--unresolved-work-cursor", first.unresolved_work.next_cursor]);
  assert.equal(second.state, "idle");
  assert.equal(second.unresolved_work.items.length, 2);
  assert.equal(second.unresolved_work.next_cursor, null);
  assert.deepEqual([...first.unresolved_work.items, ...second.unresolved_work.items].map(row => row.attempt_id), blocked.map(a => a.id));
  assert.match(f.hook(), /Unresolved work:.*7/);
  assert.match(f.run().stdout, /--unresolved-work-cursor/);
  assert.deepEqual(snapshot(f.home), before);
});

test("unresolved work lines carry the attempt's idle days", t => {
  const f = fixture(t);
  const blocked = f.add("blocked-aged", { state: "blocked" });
  const before = snapshot(f.home);
  const output = f.json();
  const item = output.unresolved_work.items.find(row => row.attempt_id === blocked.id);
  assert.equal(item.idle_days, 0);
  // The printed line names the age next to the pointer, so a session can
  // triage stale blockers without opening attempt.json.
  assert.match(f.run().stdout, new RegExp(`${blocked.id} · idle 0d \\(see attempt\\.json\\)`));
  assert.deepEqual(snapshot(f.home), before);
});

const DAY_MS = 86_400_000;

// Age an attempt the way real work does: metadata written days ago, then a
// handoff write newer than it (a same-phase record-progress does exactly this).
function age(attempt, { days, handoffDays = days }) {
  const at = count => new Date(Date.now() - count * DAY_MS).toISOString();
  const path = join(attempt.folder, "attempt.json");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  metadata.created_at = at(days);
  metadata.updated_at = at(days);
  writeFileSync(path, JSON.stringify(metadata));
  const when = new Date(Date.now() - handoffDays * DAY_MS);
  utimesSync(join(attempt.folder, "HANDOFF.md"), when, when);
}

test("startup idle days match the board's idle days for the same attempt", t => {
  const f = fixture(t);
  // A handoff written after the metadata is the input a raw startup record
  // hides from a board-shaped reader, so both kinds of item carry one.
  const blocked = f.add("blocked-parity", { state: "blocked" });
  age(blocked, { days: 10, handoffDays: 3 });
  // An owned in-progress attempt with a pending decision gate also lands in
  // the unresolved list, so both item kinds get checked against the board.
  const started = f.add("started-parity", { state: "in_progress", owner: f.root, gates: { verify: { kind: "decision" } } });
  age(started, { days: 10, handoffDays: 4 });
  const startup = f.json();
  const board = boardSnapshot(f.slug, { checkout: f.root, gh: () => "[]", requireOrigin: false });
  for (const [attempt, idleDays] of [[blocked, 3], [started, 4]]) {
    const item = startup.unresolved_work.items.find(row => row.attempt_id === attempt.id);
    assert.ok(item, "both attempts must appear in unresolved work");
    // Nonzero, so equal values cannot come from two fresh zeros.
    assert.equal(item.idle_days, idleDays);
    const boardAttempt = board.attempts.find(row => row.id === attempt.id);
    assert.equal(boardAttempt.idle_days, idleDays);
  }
});

test("the idle clock reads the stored observation of a raw attempt", () => {
  const daysAgo = count => new Date(Date.now() - count * DAY_MS).toISOString();
  // Startup summaries pass raw attempts: the observation lives under
  // current_execution and there is no handoff_path, only folder. The empty
  // folder keeps the handoff term out of the comparison.
  const folder = mkdtempSync(join(scratch, "no-handoff-"));
  const raw = { id: "raw", created_at: daysAgo(10), updated_at: daysAgo(10), folder,
    current_execution: { observed_at: daysAgo(5) } };
  assert.equal(attemptIdleDays(raw), 5);
});

test("an unresolved-work cursor survives the clock passing an idle-day boundary", t => {
  const f = fixture(t);
  // Fresh blockers are 0d old today and 1d old a day later. Seven of them put
  // a page boundary in the list, so the second page needs the first page's cursor.
  Array.from({ length: 7 }, (_, i) => f.add(`blocked-cursor-${i}`, { state: "blocked" }));
  const before = snapshot(f.home);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = checkoutSummary(f.slug, f.root);
  assert.equal(first.unresolved_work.items.length, 5);
  assert.ok(first.unresolved_work.next_cursor);
  assert.ok(first.unresolved_work.items.every(row => row.idle_days === 0));
  // A day passes and every blocker's age rolls over. No stored byte changed,
  // so the cursor must still open the second page.
  t.mock.timers.tick(DAY_MS + 1);
  const second = checkoutSummary(f.slug, f.root, { unresolvedWorkCursor: first.unresolved_work.next_cursor });
  assert.equal(second.unresolved_work.items.length, 2);
  // The age is read when the page is returned, so it has moved with the clock.
  assert.ok(second.unresolved_work.items.every(row => row.idle_days === 1));
  assert.deepEqual(snapshot(f.home), before);
});

test("unresolved work items without readable timestamps render without an age", t => {
  const f = fixture(t);
  const blocked = f.add("blocked-timeless", { state: "blocked" });
  const path = join(blocked.folder, "attempt.json");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  delete metadata.created_at;
  delete metadata.updated_at;
  writeFileSync(path, JSON.stringify(metadata));
  // The handoff's mtime is a readable timestamp too, so it has to go as well.
  rmSync(join(blocked.folder, "HANDOFF.md"));
  const before = snapshot(f.home);
  const output = f.json();
  const item = output.unresolved_work.items.find(row => row.attempt_id === blocked.id);
  assert.equal(item.idle_days, null);
  const text = f.run().stdout;
  const line = text.split(/\r?\n/).find(line => line.includes(blocked.id));
  assert.match(line, /blocker: .* \(see attempt\.json\)/);
  assert.doesNotMatch(line, /idle/);
  assert.deepEqual(snapshot(f.home), before);
});

test("another checkout's active owner stays separate from project blockers", t => {
  const f = fixture(t);
  const other = f.otherWorktree();
  const blocked = f.add("blocked-here", { state: "blocked", owner: f.root });
  const owner = f.add("owner-elsewhere", { state: "in_progress", owner: other });
  const before = snapshot(f.home);
  const idle = f.json();
  assert.equal(idle.state, "idle");
  assert.equal("attempt" in idle, false);
  assert.deepEqual(idle.unresolved_work.items.map(row => row.attempt_id), [blocked.id]);
  const active = f.json([], other);
  assert.equal(active.state, "active");
  assert.equal(active.attempt.id, owner.id);
  assert.equal(active.attempt.current_phase, "build");
  assert.deepEqual(active.unresolved_work.items.map(row => row.attempt_id), [blocked.id]);
  assert.match(f.hook(other), new RegExp(owner.id));
  assert.equal(getAttempt(f.slug, blocked.id).status, "blocked");
  assert.deepEqual(snapshot(f.home), before);
});

test("conflicting ownership remains explicit and never selects either attempt", t => {
  const f = fixture(t);
  const first = f.add("first", { state: "in_progress", owner: f.root });
  const second = f.add("second", { state: "in_progress" });
  // Simulate an existing legacy/concurrent ownership conflict in an isolated store.
  const path = join(second.folder, "attempt.json");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...metadata, responsibility_path: f.root }));
  const blocked = f.add("blocked", { state: "blocked" });
  const before = snapshot(f.home);
  const output = f.json();
  assert.equal(output.state, "conflict");
  assert.equal("attempt" in output, false);
  assert.deepEqual(output.attempts.map(a => a.id), [first.id, second.id]);
  assert.deepEqual(output.unresolved_work.items.map(row => row.attempt_id), [blocked.id]);
  assert.match(f.hook(), /responsibility conflict.*Stop and select/i);
  assert.deepEqual(snapshot(f.home), before);
});

test("active startup reports decisions and lifecycle phase disagreement without advancing", t => {
  const f = fixture(t);
  const owner = f.add("owner", { state: "in_progress", owner: f.root, gates: { verify: { kind: "decision" } } });
  const handoff = join(owner.folder, "HANDOFF.md");
  writeFileSync(handoff, readFileSync(handoff, "utf8").replace("\nbuild\n", "\nverify\n"));
  const before = snapshot(f.home);
  const output = f.json();
  assert.equal(output.state, "active");
  assert.equal(output.attempt.current_phase, "build");
  assert.equal(output.attempt.needs_refresh, false);
  assert.equal(output.evidence_completeness, "unverified");
  assert.ok(output.warnings.some(warning => warning.code === "phase_mismatch"));
  assert.deepEqual(output.unresolved_work.items.map(row => [row.kind, row.attempt_id, row.phase]), [["decision", owner.id, "verify"]]);
  const hook = f.hook();
  assert.match(hook, /Current stage: build/);
  assert.match(hook, /phase_mismatch/);
  assert.match(hook, /Evidence: unverified/);
  assert.equal(getAttempt(f.slug, owner.id).current_phase, "build");
  assert.deepEqual(snapshot(f.home), before);
});

test("startup never presents an invalid persisted lifecycle phase as valid", t => {
  const f = fixture(t);
  const owner = f.add("owner", { state: "in_progress", owner: f.root });
  const path = join(owner.folder, "attempt.json");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...metadata, current_phase: "invalid-phase" }));
  const before = snapshot(f.home);
  const output = f.json();
  assert.equal(output.attempt.current_phase, null);
  assert.ok(output.warnings.some(warning => warning.code === "phase_mismatch"));
  assert.deepEqual(snapshot(f.home), before);
});

test("startup cursors reject changed blocker rows and ownership changes before any write", t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) f.add(`blocked-${i}`, { state: "blocked" });
  const first = f.json();
  f.add("new-blocker", { state: "blocked" });
  let before = snapshot(f.home);
  const stale = f.run(["--json", "--unresolved-work-cursor", first.unresolved_work.next_cursor]);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /Invalid summary cursor/);
  assert.deepEqual(snapshot(f.home), before);
  const refreshed = f.json();
  f.add("new-owner", { state: "in_progress", owner: f.root });
  before = snapshot(f.home);
  const otherScope = f.run(["--json", "--unresolved-work-cursor", refreshed.unresolved_work.next_cursor]);
  assert.notEqual(otherScope.status, 0);
  assert.match(otherScope.stderr, /Invalid summary cursor/);
  assert.deepEqual(snapshot(f.home), before);
});

test("active continuation reuses the shared attempt summary page", t => {
  const f = fixture(t);
  const owner = f.add("owner", { state: "in_progress", owner: f.root, gates: { verify: { kind: "decision" } } });
  for (let i = 0; i < 7; i++) f.add(`blocked-${i}`, { state: "blocked" });
  const before = snapshot(f.home);
  const first = f.json();
  assert.equal(first.unresolved_work.total, 8);
  const second = f.json(["--unresolved-work-cursor", first.unresolved_work.next_cursor]);
  assert.equal(second.attempt.id, owner.id);
  assert.equal(second.unresolved_work.offset, 5);
  assert.equal(second.unresolved_work.items.length, 3);
  const result = spawnSync(process.execPath, [CLI, "state", "summary", "--attempt", owner.id,
    "--unresolved-work-cursor", first.unresolved_work.next_cursor, "--json"], {
    cwd: f.root, env: { ...process.env, DIRF_HOME: f.home }, encoding: "utf8", timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(second.unresolved_work, JSON.parse(result.stdout).unresolved_work);
  assert.deepEqual(snapshot(f.home), before);
});

test("startup remains bounded when many blocked attempts and long history exist", t => {
  const f = fixture(t);
  const owner = f.add("owner", { state: "in_progress", owner: f.root });
  for (let i = 0; i < 30; i++) f.add(`blocked-${i}`, { state: "blocked" });
  const handoff = join(owner.folder, "HANDOFF.md");
  writeFileSync(handoff, readFileSync(handoff, "utf8") + "\n## Completed\n" + "- Historical checkpoint\n".repeat(1000));
  const before = snapshot(f.home);
  const output = f.json();
  assert.equal(output.unresolved_work.total, 30);
  assert.equal(output.unresolved_work.items.length, 5);
  assert.equal(output.unresolved_work.omitted, 25);
  assert.ok(output.unresolved_work.next_cursor);
  assert.doesNotMatch(JSON.stringify(output), /Historical checkpoint/);
  const hook = f.hook();
  assert.ok(Buffer.byteLength(hook) < 3000);
  assert.ok(hook.split("\n").length <= 10);
  assert.match(hook, /25 omitted/);
  assert.deepEqual(snapshot(f.home), before);
});

test("startup rejects pending recovery without replaying its checkpoint", t => {
  const f = fixture(t);
  f.add("owner", { state: "in_progress", owner: f.root });
  writeFileSync(join(storeProjectDir(f.slug), ".pending-progress.json"), "Pending recovery sentinel\n");
  const before = snapshot(f.home);
  for (const args of [[], ["--json"], ["--hook"]]) {
    const output = f.run(args);
    assert.notEqual(output.status, 0);
    assert.match(output.stderr, /progress write is pending/);
    assert.deepEqual(snapshot(f.home), before);
  }
});

test("unregistered legacy startup stays unconfigured without migrating or touching files", t => {
  const f = fixture(t);
  const legacy = mkdtempSync(join(scratch, "legacy-"));
  execFileSync("git", ["init", "--quiet", legacy]);
  mkdirSync(join(legacy, ".dirf"));
  writeFileSync(join(legacy, ".dirf/config.json"), "{}\n");
  writeFileSync(join(legacy, ".dirf/HANDOFF.md"), "Legacy sentinel\n");
  const before = snapshot(f.home), localBefore = snapshot(legacy);
  const output = f.json([], legacy);
  assert.equal(output.state, "idle");
  assert.equal(output.configured, false);
  assert.match(f.hook(legacy), /not configured/);
  assert.deepEqual(snapshot(f.home), before);
  assert.deepEqual(snapshot(legacy), localBefore);
});

test("printed continuation retains an explicitly queried checkout from another working directory", t => {
  const f = fixture(t);
  const other = f.otherWorktree("worktree $team `owner's space-");
  const owner = f.add("other-owner", { state: "in_progress", owner: other, gates: { verify: { kind: "decision" } } });
  for (let i = 0; i < 7; i++) f.add(`blocked-${i}`, { state: "blocked" });
  const before = snapshot(f.home);
  const text = f.run(["--path", other]);
  assert.equal(text.status, 0, text.stderr);
  const line = text.stdout.split(/\r?\n/).find(line => line.startsWith("More: "));
  assert.ok(line, "startup must print a continuation command");
  const env = { ...process.env, DIRF_HOME: f.home };
  delete env.DIRF_ORCHESTRATOR_TOKEN;
  const windows = process.platform === "win32";
  const literal = value => windows
    ? `'${value.replaceAll("'", "''")}'`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const prefix = windows
    ? `function dirf { & ${literal(process.execPath)} ${literal(CLI)} @args }; `
    : `dirf() { ${literal(process.execPath)} ${literal(CLI)} "$@"; }; `;
  const command = prefix + line.slice("More: ".length);
  const result = spawnSync(windows ? "powershell.exe" : "sh", windows
    ? ["-NoProfile", "-NonInteractive", "-Command", command]
    : ["-c", command], { cwd: f.root, env, encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const next = JSON.parse(result.stdout);
  assert.equal(next.state, "active");
  assert.equal(next.attempt.id, owner.id);
  assert.equal(next.unresolved_work.offset, 5);
  assert.deepEqual(snapshot(f.home), before);
});

// Every session start runs this command. The preload counts what one run costs.
const COUNT_IO = `
const cp = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const counts = { git: 0, reads: {} };
const spawn = cp.execFileSync;
cp.execFileSync = function (command, ...rest) { if (command === "git") counts.git++; return spawn.call(this, command, ...rest); };
const read = fs.readFileSync;
fs.readFileSync = function (path, ...rest) {
  const key = String(path);
  if (key.endsWith("attempt.json")) counts.reads[key] = (counts.reads[key] || 0) + 1;
  return read.call(this, path, ...rest);
};
syncBuiltinESMExports();
process.on("exit", () => fs.writeFileSync(process.env.COUNT_IO_OUT, JSON.stringify(counts)));
`;

test("startup asks git once and reads each attempt once plus one closing check", t => {
  const f = fixture(t);
  f.add("owner", { state: "in_progress", owner: f.root, gates: { verify: { kind: "decision" } } });
  for (let i = 0; i < 4; i++) f.add(`blocked-${i}`, { state: "blocked" });
  const preload = join(f.home, "count-io.cjs");
  const out = join(f.home, "count-io.json");
  writeFileSync(preload, COUNT_IO);
  const expected = f.run(["--hook"]).stdout;
  // The sync check has its own costs; sync.test.js covers them.
  const env = { ...process.env, DIRF_HOME: f.home, DIRF_SYNC_CHECK: "0", COUNT_IO_OUT: out };
  delete env.DIRF_ORCHESTRATOR_TOKEN;
  const result = spawnSync(process.execPath, ["--require", preload, CLI, "state", "active", "--hook"],
    { cwd: f.root, env, encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, expected);
  const counts = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(counts.git, 1);
  assert.equal(Object.keys(counts.reads).length, 5);
  assert.deepEqual([...new Set(Object.values(counts.reads))], [2]);
});

test("startup outside a work tree falls back to the path it was given", t => {
  const f = fixture(t);
  const inside = join(f.root, ".git");
  const result = f.json(["--path", inside]);
  assert.equal(result.state, "idle");
  assert.equal(result.configured, true);
  assert.equal(result.project, f.slug);
  assert.equal(result.checkout, inside);
});
