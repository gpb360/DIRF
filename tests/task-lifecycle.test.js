// One task, followed the way an agent follows it: build, start, settle
// decisions, hand over, and complete. Each test pins a place where the
// recorded state used to stop an agent or mislead the next one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateProgressSection } from "../src/handoff-update.js";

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
  return { run, ok, build, id, projectDir, read, attemptFile: (name) => read("attempts", id, name) };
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
  assert.match(strict.err, /no captured verification/);
  p.ok("attempt", "complete", p.id, "--confirm");
});

test("typed evidence on a verify gate warns at once and names both ways out", () => {
  const p = project();
  const path = join(p.projectDir, "attempts", p.id, "workflow.json");
  const plan = JSON.parse(readFileSync(path, "utf8"));
  plan.workflow = { ...plan.workflow, phases: ["build", "approve"], gates: { build: { kind: "verify" } } };
  writeFileSync(path, JSON.stringify(plan));
  p.ok("attempt", "start", p.id);
  const crossed = p.run("attempt", "advance", p.id, "--evidence", "npm test passed");
  assert.ok(crossed.ok);
  assert.match(crossed.err, /"build" was crossed with typed --evidence[\s\S]*--run[\s\S]*dirf attempt close/);
  const refused = p.run("attempt", "complete", p.id, "--confirm");
  assert.match(refused.err, /dirf attempt close [\s\S]*dirf attempt abandon/);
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
  assert.match(settled, new RegExp(`When the work is done: dirf attempt complete ${other.id} --confirm`));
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
  assert.equal(p.run("record-progress", "x", "--decision").ok, false);
});

test("decisions are added after prose and numbered lists that a person wrote", () => {
  const written = "# DIRF Handoff\n\n## Decisions and assumptions\n\nAgreed on a call.\n\n1. Use files.\n\n## Blockers\n\n- _(none)_\n";
  const updated = updateProgressSection(written, { message: "m", decisions: ["Keep it\n offline", "  "] });
  assert.match(updated, /## Decisions and assumptions\n\nAgreed on a call\.\n\n1\. Use files\.\n- Keep it offline\n\n## Blockers/);
});
