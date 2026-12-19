import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, TIMEOUT, run, writeSkill, writeAgent } from "./helpers/cli-grill-e2e-harness.js";

test("negated and action-first interview requests stay coherent end to end", () => {
  const home = mkdtempSync(join(tmpdir(), "dirf-grill-order-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf-grill-order-target-"));
  const env = { DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_SKILLS_SCOPE: "all" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/fixture/dirf-grill-order.git"], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);

  writeSkill(home, "grill-me", "A human command that starts a decision interview", "Run a `/grilling` session.", "disable-model-invocation: true");
  writeSkill(home, "grill-with-docs", "A human command that starts a decision interview with documentation", "Run `/grilling`, then use `/domain-modeling`.", "disable-model-invocation: true");
  writeSkill(home, "grilling", "A relentless interview to sharpen a plan or design", "Ask one decision at a time.");
  writeSkill(home, "domain-modeling", "Domain modeling for accepted language", "Record accepted domain terms.");
  writeSkill(home, "plan-interview", "Resolve plan decisions without Grill Me", "Ask one decision at a time.");
  writeSkill(home, "ponytail", "Choose the smallest correct implementation", "Use the reuse ladder.");
  writeSkill(home, "code-review", "Review code against its contract", "Review the frozen diff.");
  writeSkill(home, "security-review", "Review applicable trust boundaries", "Check security risks.");
  writeSkill(home, "testing", "Run focused verification", "Prove or disprove findings.");
  for (const name of [
    "workflow-orchestrator", "agent-organizer", "dx-optimizer", "test-engineer",
    "security-auditor", "performance-benchmarker",
  ]) writeAgent(home, name);

  const negated = JSON.parse(run([
    "build", "negated-grill", "Do not grill me; improve the plan another way",
    "--path", target, "--json",
  ], env, target));
  const negatedWorkflow = JSON.parse(readFileSync(negated.workflow, "utf8"));
  assert.ok(negatedWorkflow.skill_flow.steps.some((step) => step.skill === "plan-interview"));
  assert.ok(negatedWorkflow.skill_flow.steps.every((step) => !["grill-me", "grilling"].includes(step.skill)));

  for (const [name, task] of [
    ["negated-interview", "Do not interview me; improve the plan another way"],
    ["negated-question", "Do not question me; improve the plan another way"],
    ["negated-ask", "Do not ask me questions; improve the plan another way"],
    ["negated-without", "Improve the plan without an interview"],
    ["negated-no-questions", "Improve the plan; no questions"],
    ["negated-no-interview", "Improve the plan; no interview"],
    ["negated-no-interviews", "Improve the plan; no interviews"],
    ["negated-skip", "Improve the plan; skip the interview"],
    ["negated-avoid", "Improve the plan; avoid interview"],
    ["negated-use-interview", "Improve the plan; do not use an interview"],
    ["negated-run-interview", "Improve the plan; don't run an interview"],
    ["negated-start-interview", "Improve the plan; do not start an interview"],
    ["negated-avoid-asking", "Improve the plan; avoid asking me questions"],
    ["negated-without-asking", "Improve the plan without asking me questions"],
    ["negated-dont-want", "Improve the plan; I don't want an interview"],
    ["negated-more-questions", "Improve the plan; no more questions"],
    ["negated-ask-more", "Improve the plan; do not ask any more questions"],
    ["negated-dont-want-any", "Improve the plan; I don't want any questions"],
    ["negated-without-any", "Improve the plan without any questions"],
    ["negated-avoid-any-more", "Improve the plan; avoid any more questions"],
    ["negated-dont-want-passive", "Improve the plan; I don't want to be interviewed"],
    ["negated-without-interviewing", "Improve the plan without interviewing me"],
    ["negated-avoid-interviewing", "Improve the plan; avoid interviewing me"],
  ]) {
    const built = JSON.parse(run(["build", name, task, "--path", target, "--json"], env, target));
    const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));
    assert.ok(workflow.skill_flow.steps.every((step) =>
      !["grill-me", "grill-with-docs", "grilling", "plan-interview"].includes(step.skill)), task);
    assert.ok(workflow.skill_flow.steps.every((step) => step.capability !== "plan interview"), task);
    assert.equal(workflow.questions.length, 0, task);
    assert.ok(workflow.workflow.phases.includes("draft the smallest evidence-based plan"), task);
    assert.doesNotMatch(JSON.stringify(workflow.workflow), /ask and record|confirm shared understanding/i, task);
    const readme = readFileSync(join(dirname(built.workflow), "README.md"), "utf8");
    assert.doesNotMatch(readme, /ask and record one decision|confirm shared understanding/i, task);
  }

  for (const [name, task] of [
    ["complete-interview-questions", "Improve the plan; I don't want any questions unanswered"],
    ["complete-interview-short", "Improve the plan; I don't want an interview cut short"],
    ["complete-interview-left", "Improve the plan; I don't want any questions to be left unanswered"],
    ["complete-interview-to-short", "Improve the plan; I don't want the interview to be cut short"],
    ["complete-interview-go", "Improve the plan; I don't want any questions to go unanswered"],
    ["complete-interview-should", "Improve the plan; no questions should be left unanswered"],
    ["complete-interview-remain", "Improve the plan; no questions must remain unanswered"],
  ]) {
    const built = JSON.parse(run(["build", name, task, "--path", target, "--json"], env, target));
    const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));
    assert.ok(workflow.skill_flow.steps.some((step) => step.capability === "plan interview"), task);
    assert.ok(workflow.questions.length > 0, task);
    assert.ok(workflow.workflow.phases.includes("ask and record one decision at a time"), task);
  }

  for (const [name, task, forbidden] of [
    ["negated-review-skipped", "Do not review skipped tests", "pr-review"],
    ["negated-review-ignored", "Do not review ignored findings", "pr-review"],
    ["negated-review-unanswered", "Do not review unanswered questions", "pr-review"],
    ["negated-implement-skipped", "Do not implement skipped tickets", "fullstack-feature"],
  ]) {
    const built = JSON.parse(run(["build", name, task, "--path", target, "--json"], env, target));
    const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));
    assert.notEqual(workflow.playbook, forbidden, task);
  }

  const withDocs = JSON.parse(run([
    "build", "replace-grill", "Do not use Grill Me; use Grill With Docs instead",
    "--path", target, "--json",
  ], env, target));
  const withDocsWorkflow = JSON.parse(readFileSync(withDocs.workflow, "utf8"));
  assert.ok(withDocsWorkflow.skill_flow.steps.some((step) => step.skill === "grill-with-docs"));
  assert.ok(withDocsWorkflow.skill_flow.steps.some((step) => step.skill === "grilling"));
  assert.ok(withDocsWorkflow.skill_flow.steps.every((step) => step.skill !== "grill-me"));

  const withoutDocs = JSON.parse(run([
    "build", "replace-docs-grill", "Do not use Grill With Docs; use Grill Me instead",
    "--path", target, "--json",
  ], env, target));
  const withoutDocsWorkflow = JSON.parse(readFileSync(withoutDocs.workflow, "utf8"));
  assert.ok(withoutDocsWorkflow.skill_flow.steps.some((step) => step.skill === "grill-me"));
  assert.ok(withoutDocsWorkflow.skill_flow.steps.some((step) => step.skill === "grilling"));
  assert.ok(withoutDocsWorkflow.skill_flow.steps.every((step) =>
    !["grill-with-docs", "domain-modeling"].includes(step.skill)));

  const actionFirst = JSON.parse(run([
    "build", "review-then-grill", "Review PR 47 and grill me",
    "--path", target, "--json",
  ], env, target));
  const actionWorkflow = JSON.parse(readFileSync(actionFirst.workflow, "utf8"));
  assert.equal(actionWorkflow.playbook, "pr-review");
  assert.equal(actionWorkflow.continuation.playbook, "improve-plan");
  assert.equal(actionWorkflow.continuation.transition, "after-primary");
  assert.ok(actionWorkflow.continuation.questions.includes("What outcome should this plan optimize for?"));
  assert.ok(!actionWorkflow.questions.includes("What outcome should this plan optimize for?"));
  assert.equal(actionWorkflow.model_advice.status, "unavailable");
  assert.ok(actionWorkflow.model_advice.uncovered_capabilities.includes("plan interview"));
  const readme = readFileSync(join(dirname(actionFirst.workflow), "README.md"), "utf8");
  assert.match(readme, /After the primary workflow is complete/);
  assert.match(readme, /Questions for the continued task[\s\S]*What outcome should this plan optimize for\?/);
  assert.doesNotMatch(readme, /After the interview decision is accepted/);

  for (const [name, task] of [
    ["once-review-then-grill", "Once you review PR 47, grill me"],
    ["finish-review-then-grill", "When you finish reviewing PR 47, grill me"],
    ["only-after-review-grill", "Only after reviewing PR 47, grill me"],
  ]) {
    const built = JSON.parse(run(["build", name, task, "--path", target, "--json"], env, target));
    const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));
    assert.equal(workflow.playbook, "pr-review", task);
    assert.equal(workflow.continuation.playbook, "improve-plan", task);
    assert.equal(workflow.continuation.transition, "after-primary", task);
  }
});
