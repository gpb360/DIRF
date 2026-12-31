import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TIMEOUT, run, writeSkill } from "./helpers/cli-grill-e2e-harness.js";

function project(label) {
  const home = mkdtempSync(join(tmpdir(), `dirf-grill-${label}-home-`));
  const target = mkdtempSync(join(tmpdir(), `dirf-grill-${label}-target-`));
  const env = { DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_SKILLS_SCOPE: "all" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync("git", ["remote", "add", "origin", `https://example.invalid/fixture/dirf-grill-${label}.git`], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);
  return { home, target, env };
}

function build({ target, env }) {
  const built = JSON.parse(run([
    "build", "grill-docs", "grill me with docs on adding team accounts", "--path", target, "--json",
  ], env, target));
  return JSON.parse(readFileSync(built.workflow, "utf8"));
}

const PHASE = "record accepted domain language and durable decisions";

// Fixture wording follows mattpocock/skills (MIT) as of December 2026.
test("Grill With Docs builds with the current upstream skill wording", () => {
  const fixture = project("upstream");
  writeSkill(fixture.home, "grill-with-docs",
    "A relentless interview to sharpen a plan or design, which also creates docs (ADR's and glossary) as we go.",
    'Call the Skill tool twice, for "grilling" and "domain-modeling".', "disable-model-invocation: true");
  writeSkill(fixture.home, "grilling",
    "Grill the user relentlessly about a plan, decision, or idea.", "Interview the user.");
  writeSkill(fixture.home, "domain-modeling",
    "Build and sharpen a project's domain model.", "Update the glossary.");

  const workflow = build(fixture);
  const decide = workflow.skill_flow.steps.filter((step) => step.stage === "decide");
  assert.deepEqual(decide.map(({ skill, status }) => [skill, status]),
    [["grill-with-docs", "installed"], ["grilling", "installed"], ["domain-modeling", "installed"]]);
  assert.deepEqual(workflow.skill_flow.gaps, []);
  assert.ok(workflow.workflow.phases.includes(PHASE));
});

test("Grill With Docs builds from the bundled skills when none are installed", () => {
  const workflow = build(project("bundled"));
  const decide = workflow.skill_flow.steps.filter((step) => step.stage === "decide");
  assert.deepEqual(decide.map(({ skill, status }) => [skill, status]),
    [["grill-with-docs", "fallback"], ["plan-interview", "fallback"], ["domain-modeling", "fallback"]]);
  assert.ok(workflow.workflow.phases.includes(PHASE));
});
