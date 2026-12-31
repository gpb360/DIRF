import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TIMEOUT, run, writeSkill, writeAgent } from "./helpers/cli-grill-e2e-harness.js";

test("Grill Me builds, renders, resumes, and respects its decision and soft gates", () => {
  const home = mkdtempSync(join(tmpdir(), "dirf-grill-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf-grill-target-"));
  const env = { DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_SKILLS_SCOPE: "all" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/fixture/dirf-grill.git"], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);

  writeSkill(
    home,
    "grill-me",
    "A human command that starts a decision interview",
    "Run a `/grilling` session.",
    "disable-model-invocation: true",
  );
  writeSkill(home, "grilling", "A relentless interview to sharpen a plan or design", "Ask one decision at a time.");
  writeSkill(home, "ponytail", "Choose the smallest correct implementation", "Use the reuse ladder.");
  for (const name of ["workflow-orchestrator", "agent-organizer", "dx-optimizer"]) writeAgent(home, name);

  const built = JSON.parse(run([
    "build", "grill-e2e", "grill me about this design before implementation",
    "--path", target, "--json",
  ], env, target));
  const attemptFolder = dirname(built.workflow);
  const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));

  assert.equal(workflow.playbook, "improve-plan");
  assert.deepEqual(workflow.skill_flow.steps.map(({ skill }) => skill), ["model-advice", "grill-me", "grilling", "ponytail"]);
  assert.equal(workflow.skill_flow.steps[1].invocation, "user");
  assert.equal(workflow.skill_flow.steps[1].human_checkpoint, true);
  assert.deepEqual(workflow.workflow.gates["confirm shared understanding"], { kind: "decision" });
  assert.deepEqual(workflow.workflow.gates["assign agents and ownership"], { kind: "soft" });
  assert.ok(workflow.workflow.phases.slice(0, -1).every((phase) => workflow.workflow.gates[phase]), "every non-final phase must declare a gate");
  assert.deepEqual(Object.keys(workflow.workflow.agent_contracts).sort(), ["agent-organizer", "dx-optimizer", "workflow-orchestrator"]);
  assert.ok(workflow.agents.every((agent) => agent.status === "installed"));
  assert.doesNotMatch(JSON.stringify(workflow), /\.codex[\\/]skills/);
  assert.equal(workflow.model_advice.status, "unavailable");
  assert.equal(workflow.model_advice.advisory_only, true);
  assert.equal(workflow.model_advice.invoked_models, false);
  assert.equal(workflow.model_advice.live_monitoring, false);
  assert.equal(workflow.model_advice.pricing_lookup, false);

  assert.equal(existsSync(join(attemptFolder, "instructions.html")), false, "the web view is made on demand");
  run(["render", built.attempt.id, "--path", target], env, target);
  for (const relative of [
    "README.md",
    "instructions.html",
    join("agents", "workflow-orchestrator.md"),
    join("agents", "agent-organizer.md"),
    join("agents", "dx-optimizer.md"),
    join("skills", "01-model-advice", "README.md"),
    join("skills", "02-grill-me", "README.md"),
    join("skills", "03-grilling", "README.md"),
    join("skills", "04-ponytail", "README.md"),
  ]) assert.equal(existsSync(join(attemptFolder, relative)), true, `missing rendered file ${relative}`);

  const readme = readFileSync(join(attemptFolder, "README.md"), "utf8");
  const agent = readFileSync(join(attemptFolder, "agents", "workflow-orchestrator.md"), "utf8");
  const organizer = readFileSync(join(attemptFolder, "agents", "agent-organizer.md"), "utf8");
  const optimizer = readFileSync(join(attemptFolder, "agents", "dx-optimizer.md"), "utf8");
  const html = readFileSync(join(attemptFolder, "instructions.html"), "utf8");
  assert.match(readme, /User checkpoint.*grill-me/);
  assert.match(readme, /confirm shared understanding.*decision gate/);
  assert.match(agent, /## Work contract/);
  assert.match(agent, /Selected interview engine: `grilling`/);
  assert.match(agent, /recording decisions and contradictions/);
  assert.match(agent, /## Done when/);
  assert.match(organizer, /Owned phases: review preflight model advice, partition the confirmed work, assign agents and ownership/);
  assert.match(organizer, /bounded, non-overlapping agent assignments/);
  assert.match(optimizer, /Owned phases: define verification gates/);
  assert.match(optimizer, /concrete verification commands/);
  assert.equal((html.match(/<h3>Done when<\/h3>/g) || []).length, 3);
  assert.match(html, /decision gate/);
  assert.match(html, /soft check/);
  assert.match(html, /Gate rules: advancing past a verify phase requires recorded evidence/);
  assert.match(readme, /Model advice \(diagnostic preflight\)[\s\S]*did not provide a model catalog/);
  assert.match(html, /Model advice \(diagnostic preflight\)[\s\S]*did not provide a model catalog/);

  const resumed = JSON.parse(run(["resume", built.attempt.id, "--path", target, "--json"], env, target));
  assert.equal(resumed.attempt.id, built.attempt.id);
  assert.equal(resumed.attempt.status, "in_progress");

  const stoppedAtDecision = JSON.parse(run([
    "attempt", "advance", built.attempt.id, "--auto", "--path", target, "--json",
  ], env, target));
  assert.equal(stoppedAtDecision.current_phase, "confirm shared understanding");
  assert.equal(stoppedAtDecision.stopped_at_gate, "confirm shared understanding");

  const accepted = JSON.parse(run([
    "attempt", "gate", built.attempt.id, "confirm shared understanding", "accept",
    "--comment", "fixture accepted", "--path", target, "--json",
  ], env, target));
  assert.equal(accepted.gates.find((gate) => gate.phase === "confirm shared understanding").status, "accepted");

  const continuedToFinalPhase = JSON.parse(run([
    "attempt", "advance", built.attempt.id, "--auto", "--path", target, "--json",
  ], env, target));
  assert.equal(continuedToFinalPhase.current_phase, "define verification gates");
  assert.equal(continuedToFinalPhase.stopped_at_gate, null);
  assert.equal(continuedToFinalPhase.gates.find((gate) => gate.phase === "assign agents and ownership").status, "passed");
  assert.ok(!continuedToFinalPhase.pending_gates.includes("assign agents and ownership"));

  const rerendered = run(["render", built.attempt.id, "--path", target], env, target);
  assert.match(rerendered, /Spec kit rendered:/);
});
