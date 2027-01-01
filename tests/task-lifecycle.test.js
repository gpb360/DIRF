// One task, followed the way an agent follows it: build, start, settle
// decisions, hand over, and complete. Each test pins a place where the
// recorded state used to stop an agent or mislead the next one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateProgressSection } from "../src/handoff-update.js";

const INITIALIZE = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const CLI = join(process.cwd(), "src", "cli.js");

function project(task = "grill with docs: let people share a note") {
  const base = mkdtempSync(join(tmpdir(), "dirf-lifecycle-"));
  const root = join(base, "app");
  mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const env = { ...process.env, HOME: base, USERPROFILE: base, DIRF_HOME: join(base, "store") };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 30000, env });
    return { ok: result.status === 0, out: result.stdout, err: result.stderr };
  };
  const ok = (...args) => {
    const result = run(...args);
    assert.ok(result.ok, `dirf ${args.join(" ")}\n${result.err}`);
    return result.out;
  };
  ok("setup", ".");
  const build = run("build", "share", task);
  assert.ok(build.ok, build.err);
  const [slug] = readdirSync(join(env.DIRF_HOME, "projects"));
  const projectDir = join(env.DIRF_HOME, "projects", slug);
  const [id] = readdirSync(join(projectDir, "attempts"));
  const read = (...path) => readFileSync(join(projectDir, ...path), "utf8");
  const mcp = (request) => spawnSync(process.execPath, [join(process.cwd(), "src", "mcp.js")], { cwd: root, encoding: "utf8", timeout: 30000, env, input: [INITIALIZE, request].map((line) => `${JSON.stringify(line)}\n`).join("") });
  return { run, ok, mcp, build, id, base, root, env, projectDir, read, attemptFile: (name) => read("attempts", id, name) };
}

function reachLastPhase({ ok, id }) {
  ok("resume", id);
  ok("attempt", "advance", id, "--auto");
  ok("attempt", "gate", id, "confirm shared understanding", "accept", "--comment", "yes");
  ok("attempt", "advance", id, "--auto");
  ok("attempt", "gate", id, "define verification gates", "accept", "--comment", "yes");
}

test("a Grill With Docs plan completes without a recorded run on its soft checks", () => {
  const p = project();
  reachLastPhase(p);
  p.ok("record-progress", "Plan settled", "--attempt", p.id, "--next", "Complete");
  p.ok("attempt", "complete", p.id, "--confirm");
  const attempt = JSON.parse(p.attemptFile("attempt.json"));
  assert.equal(attempt.status, "done");
  const [listed] = JSON.parse(p.ok("list", "--json"));
  assert.equal(listed.unaudited, false, "soft checks do not mark a normal finish as suspect");
});

test("typed notes on soft checks do not block completion, and --strict still asks for a run", () => {
  const p = project();
  p.ok("resume", p.id);
  const typed = p.run("attempt", "advance", p.id, "--evidence", "Read the files");
  assert.ok(typed.ok);
  assert.doesNotMatch(typed.err, /can no longer be completed/, "a soft check never warns");
  p.ok("attempt", "advance", p.id, "--auto");
  p.ok("attempt", "gate", p.id, "confirm shared understanding", "accept");
  p.ok("attempt", "advance", p.id, "--auto");
  p.ok("attempt", "gate", p.id, "define verification gates", "accept");
  p.ok("record-progress", "Plan settled", "--attempt", p.id, "--next", "Complete");
  const strict = p.run("attempt", "complete", p.id, "--confirm", "--strict");
  assert.equal(strict.ok, false);
  assert.match(strict.err, /no captured verification, and --strict asks for one/);
  p.ok("attempt", "complete", p.id, "--confirm");
});

test("typed evidence on a verify gate warns at once and names both ways out", () => {
  const p = project();
  const path = join(p.projectDir, "attempts", p.id, "workflow.json");
  const plan = JSON.parse(readFileSync(path, "utf8"));
  plan.workflow = { ...plan.workflow, phases: ["build", "approve"], gates: { build: { kind: "verify" }, approve: { kind: "decision" } } };
  writeFileSync(path, JSON.stringify(plan));
  p.ok("attempt", "start", p.id);
  const crossed = p.run("attempt", "advance", p.id, "--evidence", "npm test passed");
  assert.ok(crossed.ok);
  assert.match(crossed.err, /"build" was crossed with typed --evidence[\s\S]*--run[\s\S]*dirf attempt close/);
  p.ok("attempt", "gate", p.id, "approve", "accept");
  assert.doesNotMatch(p.ok("state", "active"), /attempt complete/, "no hint to run a command that must fail");
  const refused = p.run("attempt", "complete", p.id, "--confirm");
  assert.match(refused.err, /dirf attempt close [\s\S]*dirf attempt abandon/);
});

// A plan whose stages are replaced, for gates that Grill With Docs lacks.
function withStages(phases, gates) {
  const p = project();
  const path = join(p.projectDir, "attempts", p.id, "workflow.json");
  const plan = JSON.parse(readFileSync(path, "utf8"));
  plan.workflow = { ...plan.workflow, phases, gates };
  writeFileSync(path, JSON.stringify(plan));
  p.ok("attempt", "start", p.id);
  return p;
}

test("the typed-evidence warning follows what happened, not what was asked", () => {
  const warning = /can no longer be completed/;
  const json = withStages(["build", "approve"], { build: { kind: "verify" } });
  const crossed = json.run("attempt", "advance", json.id, "--evidence", "typed", "--json");
  assert.match(crossed.err, warning, "JSON callers are warned on stderr");
  assert.equal(JSON.parse(crossed.out).current_phase, "approve");
  const auto = withStages(["build", "approve"], { build: { kind: "verify" } });
  assert.match(auto.run("attempt", "advance", auto.id, "--auto", "--evidence", "typed").err, warning);
  const stopped = withStages(["build", "approve"], { build: { kind: "verify", verify: "npm test" } });
  const held = stopped.run("attempt", "advance", stopped.id, "--auto", "--evidence", "something else");
  assert.match(held.out, /stopped at gate "build"/);
  assert.doesNotMatch(held.err, warning, "nothing was crossed");
});

test("typed evidence on the final verify gate can be replaced by a run", () => {
  const p = withStages(["build"], { build: { kind: "verify" } });
  p.ok("record-progress", "Built", "--attempt", p.id, "--next", "Complete");
  const typed = p.run("attempt", "complete", p.id, "--confirm", "--evidence", "typed");
  assert.match(typed.err, /Nothing was saved: run complete again with --run/);
  p.ok("attempt", "complete", p.id, "--confirm", "--run", "node --version");
});

test("a built-in check still needs its own record before completion", () => {
  const p = withStages(["review", "approve"], { review: { kind: "verify", check: "review-json" } });
  const path = join(p.projectDir, "attempts", p.id, "attempt.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), current_phase: "approve" }));
  p.ok("record-progress", "Reviewed", "--attempt", p.id, "--next", "Complete");
  assert.match(p.run("attempt", "complete", p.id, "--confirm").err, /"review" has no captured verification/);
});

test("a decision the user takes back stops completion until it is accepted again", () => {
  const p = project();
  reachLastPhase(p);
  p.ok("attempt", "gate", p.id, "confirm shared understanding", "deny", "--comment", "redo it");
  p.ok("record-progress", "Plan settled", "--attempt", p.id, "--next", "Ask again");
  assert.doesNotMatch(p.ok("state", "active"), /attempt complete/);
  const refused = p.run("attempt", "complete", p.id, "--confirm");
  assert.match(refused.err, /"confirm shared understanding" was denied \(redo it\)[\s\S]*dirf attempt gate/);
  p.ok("attempt", "gate", p.id, "confirm shared understanding", "accept");
  p.ok("record-progress", "Agreed again", "--attempt", p.id, "--next", "Complete");
  p.ok("attempt", "complete", p.id, "--confirm");
});

test("unattended pull request work cannot finish without a review that passes", () => {
  const p = project("fix the export crash, full stop");
  const plan = JSON.parse(p.attemptFile("workflow.json"));
  assert.equal(plan.playbook, "pr-unattended");
  assert.match(p.attemptFile("README.md"), /`review\.json` beside this file/);
  p.ok("resume", p.id);
  for (let i = 0; i < 6; i += 1) p.ok("attempt", "advance", p.id);
  assert.equal(JSON.parse(p.attemptFile("attempt.json")).current_phase, "check readiness on the latest commit");
  assert.match(p.run("attempt", "advance", p.id).err, /review\.json not found/);
  const review = {
    schema_version: 2,
    target: { repository: "https://github.com/o/r", pr_number: 1, base_sha: "a".repeat(40), head_sha: "b".repeat(40), mode: "full" },
    walkthrough: [{ area: "export", summary: "Fixed the crash.", files: ["a.js"] }],
    axes: Object.fromEntries(["spec", "correctness", "concurrency", "security", "data", "frontend", "testing", "standards"].map((axis) => [axis, { status: "checked", evidence: "read the change" }])),
    confidence: { quality: 95, evidence: 95 }, findings: [],
    verification: [{ command: "node --test", status: "passed", result: "all pass" }],
    limitations: [], completion: { review_complete: true, required_checks: "failed", unresolved_threads: 0 },
  };
  const path = join(p.projectDir, "attempts", p.id, "review.json");
  writeFileSync(path, JSON.stringify(review));
  assert.match(p.run("attempt", "advance", p.id).err, /this phase needs PASS/);
  writeFileSync(path, JSON.stringify({ ...review, completion: { ...review.completion, required_checks: "passed" } }));
  p.ok("attempt", "advance", p.id);
});

test("an old denial on a soft check still stops completion", () => {
  const p = withStages(["plan", "approve"], { plan: { kind: "soft" } });
  p.ok("attempt", "advance", p.id);
  const path = join(p.projectDir, "attempts", p.id, "attempt.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), gates: { plan: { status: "denied", comment: "no" } } }));
  p.ok("record-progress", "Done", "--attempt", p.id, "--next", "Complete");
  assert.match(p.run("attempt", "complete", p.id, "--confirm").err, /"plan" was denied/);
});

test("an idle checkout does not offer a saved attempt whose handoff says complete", () => {
  const p = project();
  const path = join(p.projectDir, "attempts", p.id, "HANDOFF.md");
  writeFileSync(path, `${readFileSync(path, "utf8")}\n## Status: Complete.\n`);
  assert.doesNotMatch(p.ok("state", "active"), /Saved but not started/);
});

test("a saved attempt says how to start it, from the build and from an idle checkout", () => {
  const p = project();
  assert.match(p.build.out, new RegExp(`Start it: dirf resume ${p.id}`));
  assert.match(p.ok("state", "active"), new RegExp(`DIRF idle[\\s\\S]*Saved but not started: 1 of 1 [\\s\\S]*dirf resume <id>\\n  ${p.id} \\(share\\)`));
  const readme = p.attemptFile("README.md");
  for (const command of [`dirf resume ${p.id}`, "dirf record-progress", "--decision", "dirf attempt advance <id>", "dirf attempt gate <id>", "dirf attempt complete <id> --confirm"]) {
    assert.ok(readme.includes(command), `README names ${command}`);
  }
  assert.match(readme, /Skip any question that HANDOFF\.md already answers/);
});

test("a repository without a remote builds without git noise", () => {
  const p = project();
  assert.doesNotMatch(p.build.err, /No such remote/);
});

test("state active names the files to read and says when the last stage is accepted", () => {
  const p = project();
  p.ok("resume", p.id);
  const started = p.ok("state", "active");
  assert.match(started, /^Handoff: .*HANDOFF\.md$/m);
  assert.match(started, /^Workflow: .*README\.md$/m);
  assert.doesNotMatch(started, /mapping_missing/);
  assert.doesNotMatch(started, /accepted/);
  const other = project();
  reachLastPhase(other);
  const settled = other.ok("state", "active");
  assert.match(settled, /^Stage: define verification gates \(accepted, last stage\)$/m);
  assert.match(settled, new RegExp(`When the work is done, record progress once more, then run: dirf attempt complete ${other.id} --confirm`));
  // The JSON contract keeps the warning code.
  assert.ok(JSON.parse(other.ok("state", "active", "--json")).warnings.some(({ code }) => code === "mapping_missing"));
});

test("decisions reach the task handoff, and the project handoff points to them", () => {
  const p = project();
  p.ok("resume", p.id);
  p.ok("record-progress", "Settled sharing", "--attempt", p.id, "--next", "Ask about format", "--decision", "A shared note is a file", "--decision", "It expires after 7 days");
  p.ok("record-progress", "Settled sharing again", "--attempt", p.id, "--next", "Ask about format", "--decision", "A shared note is a file");
  const task = p.attemptFile("HANDOFF.md");
  const section = task.split("## Decisions and assumptions")[1].split("\n## ")[0];
  assert.deepEqual(section.trim().split("\n"), ["- A shared note is a file", "- It expires after 7 days"]);
  assert.match(task, /## Current phase\n\ninspect repository facts and existing decisions\n/, "the phase is filled in when it is not named");
  const shared = p.ok("show", "me", "the", "handoff");
  assert.match(shared, /## Task handoff\n\nDecisions, plan, and checks for this task: .*HANDOFF\.md/);
  assert.doesNotMatch(shared, /\(Work in progress\)|A shared note is a file/);
  for (const empty of [[], [""], ["--next"]]) assert.equal(p.run("record-progress", "x", "--decision", ...empty).ok, false);
});

test("the MCP tool records decisions too", () => {
  const p = project();
  p.ok("resume", p.id);
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dirf_record_progress", arguments: { attempt: p.id, message: "Settled", nextAction: "Build", decisions: ["Keep it offline"] } } };
  const result = p.mcp(request);
  assert.match(result.stdout, /Progress recorded/, result.stderr);
  assert.match(p.attemptFile("HANDOFF.md"), /## Decisions and assumptions\n\n- Keep it offline\n/);
});

test("a checkpoint without a phase names the stage the task is at", () => {
  const planned = project();
  planned.ok("record-progress", "Started", "--attempt", planned.id, "--next", "Ask");
  const first = "inspect repository facts and existing decisions";
  assert.ok(planned.attemptFile("HANDOFF.md").includes(`## Current phase\n\n${first}\n`));
  const blocked = project();
  blocked.ok("resume", blocked.id);
  blocked.ok("record-progress", "Read the facts", "--attempt", blocked.id, "--next", "Advance");
  blocked.ok("attempt", "advance", blocked.id);
  assert.match(blocked.ok("state", "active"), /the next record-progress corrects the handoff/);
  blocked.ok("attempt", "block", blocked.id, "--reason", "waiting");
  blocked.ok("record-progress", "Still waiting", "--attempt", blocked.id, "--next", "Ask");
  assert.ok(blocked.attemptFile("HANDOFF.md").includes("## Current phase\n\nreview preflight model advice\n"));
});

test("a task without its own handoff does not inherit another task's pointer", () => {
  const p = project();
  p.ok("resume", p.id);
  p.ok("record-progress", "First task", "--attempt", p.id, "--next", "n");
  p.ok("build", "second", "another task");
  const second = readdirSync(join(p.projectDir, "attempts")).find((id) => id !== p.id);
  rmSync(join(p.projectDir, "attempts", second, "HANDOFF.md"));
  p.ok("record-progress", "Second task", "--attempt", second, "--next", "n");
  assert.doesNotMatch(p.read("attempts", second, "HANDOFF.md"), /## Task handoff|See the task handoff/);
});

test("the start command names the project when it is another folder", () => {
  const p = project();
  const result = spawnSync(process.execPath, [CLI, "build", "again", "another task", "--path", p.root], { cwd: p.base, encoding: "utf8", timeout: 30000, env: p.env });
  assert.match(result.stdout, /Start it: dirf resume \S+ --path '.*app'/);
});

test("decisions are added after prose and numbered lists that a person wrote", () => {
  const written = "# DIRF Handoff\n\n## Decisions and assumptions\n\nAgreed on a call.\n\n1. Use files.\n\n## Blockers\n\n- _(none)_\n";
  const updated = updateProgressSection(written, { message: "m", decisions: ["Keep it\n offline", "  "] });
  const split = updateProgressSection("# DIRF Handoff\n\n## Decisions and assumptions\n\n- A\n\n### Rejected options\n\n- B\n", { message: "m", decisions: ["C"] });
  assert.match(split, /- A\n- C\n\n### Rejected options\n\n- B\n/);
  assert.match(updated, /## Decisions and assumptions\n\nAgreed on a call\.\n\n1\. Use files\.\n- Keep it offline\n\n## Blockers/);
});
