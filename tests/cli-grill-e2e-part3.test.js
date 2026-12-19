import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, TIMEOUT, run, writeSkill, writeAgent } from "./helpers/cli-grill-e2e-harness.js";

test("a mixed Grill Me request continues into the requested PR review", () => {
  const home = mkdtempSync(join(tmpdir(), "dirf-grill-review-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf-grill-review-target-"));
  const env = { DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_SKILLS_SCOPE: "all" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/fixture/dirf-grill-review.git"], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);

  writeSkill(home, "grill-me", "A human command that starts a decision interview", "Run a `/grilling` session.", "disable-model-invocation: true");
  writeSkill(home, "grilling", "A relentless interview to sharpen a plan or design", "Ask one decision at a time.");
  writeSkill(home, "ponytail", "Choose the smallest correct implementation", "Use the reuse ladder.");
  writeSkill(home, "code-review", "Review code against its contract", "Review the frozen diff.");
  writeSkill(home, "security-review", "Review applicable trust boundaries", "Check security risks.");
  writeSkill(home, "testing", "Run focused verification", "Prove or disprove findings.");
  for (const name of [
    "workflow-orchestrator", "agent-organizer", "dx-optimizer", "test-engineer",
    "security-auditor", "performance-benchmarker",
  ]) writeAgent(home, name);

  const built = JSON.parse(run([
    "build", "grill-review-e2e", "Review PR 47 and grill me about the risks first",
    "--path", target, "--json",
  ], env, target));
  const attemptFolder = dirname(built.workflow);
  const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));
  assert.equal(workflow.playbook, "improve-plan");
  assert.equal(workflow.continuation.playbook, "pr-review");
  assert.ok(workflow.workflow.phases.indexOf("get the latest PR version") >
    workflow.workflow.phases.indexOf("confirm shared understanding"));
  assert.ok(workflow.skill_flow.steps.some((step) => step.skill === "code-review"));
  assert.match(readFileSync(join(attemptFolder, "README.md"), "utf8"), /Continued task[\s\S]*pr-review/);
  assert.match(readFileSync(join(attemptFolder, "instructions.html"), "utf8"), /Continued task[\s\S]*pr-review/);

  run(["resume", built.attempt.id, "--path", target, "--json"], env, target);
  const stopped = JSON.parse(run(["attempt", "advance", built.attempt.id, "--auto", "--path", target, "--json"], env, target));
  assert.equal(stopped.stopped_at_gate, "confirm shared understanding");
  run([
    "attempt", "gate", built.attempt.id, "confirm shared understanding", "accept",
    "--comment", "review scope confirmed", "--path", target, "--json",
  ], env, target);
  const continued = JSON.parse(run(["attempt", "advance", built.attempt.id, "--auto", "--path", target, "--json"], env, target));
  // improve-plan's final phase is a user-owned decision gate: auto-advance
  // stops there until the plan is accepted.
  assert.equal(continued.stopped_at_gate, "define verification gates");
  run([
    "attempt", "gate", built.attempt.id, "define verification gates", "accept",
    "--comment", "plan accepted", "--path", target, "--json",
  ], env, target);
  const continued2 = JSON.parse(run(["attempt", "advance", built.attempt.id, "--auto", "--path", target, "--json"], env, target));
  // The pr-review continuation declares gates: auto-advance stops at the
  // review-artifact verify gate instead of walking past it.
  assert.equal(continued2.stopped_at_gate, "review the updated PR again");
  assert.equal(continued2.current_phase, "review the updated PR again");
  const reviewGate = continued2.gates.find((gate) => gate.phase === "review the updated PR again");
  assert.equal(reviewGate.kind, "verify");
  assert.equal(reviewGate.check, "review-json");
  assert.equal(continued2.gates.find((gate) => gate.phase === "define verification gates").status, "accepted");
});
