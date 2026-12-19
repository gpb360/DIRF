import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, TIMEOUT, run, writeSkill, writeAgent } from "./helpers/cli-grill-e2e-harness.js";

test("Grill With Docs binds its interview engine and documentation dependency", () => {
  const home = mkdtempSync(join(tmpdir(), "dirf-grill-docs-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf-grill-docs-target-"));
  const env = { DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_SKILLS_SCOPE: "all" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/fixture/dirf-grill-docs.git"], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);

  writeSkill(
    home,
    "grill-with-docs",
    "A human command that starts a stateful decision interview",
    "Run `/grilling`, then use `/domain-modeling` for accepted documentation decisions.",
    "disable-model-invocation: true",
  );
  writeSkill(home, "grilling", "A relentless interview to sharpen a plan or design", "Ask one decision at a time.");
  writeSkill(home, "domain-modeling", "Maintain a domain glossary and justified ADRs", "Record accepted domain decisions.");
  writeSkill(home, "ponytail", "Choose the smallest correct implementation", "Use the reuse ladder.");
  for (const name of ["workflow-orchestrator", "documentation-engineer", "agent-organizer", "dx-optimizer"]) writeAgent(home, name);
  const modelCatalog = join(target, "models.json");
  writeFileSync(modelCatalog, JSON.stringify({ models: [
    { name: "small-planner", cost_tier: "low", capabilities: ["plan interview", "minimalism"] },
    { name: "frontier", cost_tier: "high", capabilities: ["*"] },
  ] }));

  const built = JSON.parse(run([
    "build", "grill-docs-e2e", "grill with docs before implementation",
    "--path", target, "--models", modelCatalog, "--json",
  ], env, target));
  const workflow = JSON.parse(readFileSync(built.workflow, "utf8"));

  assert.equal(workflow.playbook, "improve-plan");
  assert.deepEqual(workflow.skill_flow.steps.map(({ skill }) => skill), [
    "model-advice", "grill-with-docs", "grilling", "domain-modeling", "ponytail",
  ]);
  assert.equal(workflow.skill_flow.steps[1].human_checkpoint, true);
  assert.match(workflow.skill_flow.steps[3].selection_reason, /dependency referenced by explicit human router grill-with-docs/);
  assert.deepEqual(workflow.skill_flow.gaps, []);
  assert.ok(workflow.workflow.phases.indexOf("record accepted domain language and durable decisions") >
    workflow.workflow.phases.indexOf("confirm shared understanding"));
  assert.ok(workflow.agents.some((agent) => agent.name === "documentation-engineer" && agent.status === "installed"));
  assert.deepEqual(workflow.workflow.agent_contracts["documentation-engineer"].phases, [
    "record accepted domain language and durable decisions",
  ]);
  assert.equal(workflow.model_advice.status, "recommended");
  assert.match(workflow.model_advice.catalog_sha256, /^[a-f0-9]{64}$/);
  assert.ok(workflow.model_advice.recommendations.some((item) =>
    item.model === "small-planner" && item.capabilities.includes("plan interview")));
  assert.ok(workflow.model_advice.recommendations.some((item) =>
    item.model === "frontier" && item.capabilities.includes("domain modeling")));
  assert.doesNotMatch(JSON.stringify(workflow.model_advice), /models\.json/);
  const rendered = readFileSync(join(dirname(built.workflow), "README.md"), "utf8");
  assert.match(rendered, /small-planner \(low\)/);
  assert.match(rendered, /did not invoke a model, monitor a session, query live pricing, or authorize spend/);
});
