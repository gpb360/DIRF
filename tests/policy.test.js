// The workflow policy is a small core plus topics that load on demand. These
// tests keep every rule reachable and the start of a task small.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POLICY } from "../src/paths.js";
import { policyHash, policyText, policyTopics, requiredPolicyTopics } from "../src/policy.js";
import { buildInstructions } from "../src/renderer.js";

const workflow = (extra = {}) => ({
  name: "demo", task: "fix the login bug", playbook: "bug-fix", schema_version: 5,
  workflow: { phases: ["a"], output: "o", validation: "v", recovery: "r" },
  agents: [], questions: [], baseline_skills: [],
  skill_flow: { label: "l", branches: [], steps: [], gaps: [] },
  policy: "policies/workflow-policy.md", ...extra,
});

test("every policy section stays in the core or in exactly one topic", () => {
  const sections = [
    "Folder Execution Contract", "Runtime Portability", "Delegated Status", "Build Bias", "Scope Boundary",
    "Model Referential Integrity", "PR Merge Readiness", "Review Ladder", "Loop Limit", "Communication",
    "Final Prose Pass", "Side observations", "Local-First Issue Governance", "Workflow Audit",
    "Verification Contract", "Governance Boundary", "Decision Ownership", "Cost-Aware Planning",
    "Handoff-Before-Switch", "Compaction", "Idea to Ship", "UI/UX Quality", "Commands",
  ];
  const texts = [readFileSync(POLICY, "utf8"), ...policyTopics().map(({ text }) => text)];
  for (const section of sections) {
    const holders = texts.filter((text) => text.split(/\r?\n/).includes(`## ${section}`));
    assert.equal(holders.length, 1, section);
  }
});

test("no rule disappears without a decision", () => {
  const count = (text) => (text.match(/^- /gm) || []).length;
  const total = [readFileSync(POLICY, "utf8"), ...policyTopics().map(({ text }) => text)].reduce((sum, text) => sum + count(text), 0);
  // Change this number only when you add or remove a policy rule on purpose.
  assert.equal(total, 129);
});

test("rules that apply to any task stay in the core", () => {
  const core = readFileSync(POLICY, "utf8").replace(/\s+/g, " ");
  for (const rule of [
    /Only the orchestrator starts agents/, /`Complete` requires a review of the current commit/,
    /"full stop" or "full send"/, /never merge it/, /they do not grant their own execution authority/,
    /mark the claim unverified/, /checks completed, and review completed/, /Leave commit messages and code without attribution/, /Start each comment an agent posts for the user, on an issue/, /never guess a model\. The `pr-communication` skill has the exact format/,
    /Define verification gates before merge or release/, /More rules, such as the Review Ladder, are in topic files/, /Never put side observations in HANDOFF\.md/, /loop after 5 rounds/,
  ]) assert.match(core, rule);
});

test("rules that the policy leaves to the attempt README are in that README", () => {
  const outDir = mkdtempSync(join(tmpdir(), "dirf-policy-readme-"));
  buildInstructions(workflow(), outDir);
  const readme = readFileSync(join(outDir, "README.md"), "utf8");
  for (const rule of [
    /DIRF state is canonical and central/, /do not fall back to another drive or the operating-system temp directory/,
    /Use a skill when its step needs it; skip it otherwise/, /every user checkpoint, is required/,
    /Name each skill you used in the handoff/, /model context available for handoff/,
    /update HANDOFF\.md after every completed phase/, /the objective, current phase, completed work/,
  ]) assert.match(readme, rule);
});

test("the rendered policy names every topic and its trigger", () => {
  const text = policyText();
  const topics = policyTopics();
  assert.ok(topics.length > 0);
  for (const { name, when } of topics) assert.ok(text.includes(`[${name}](policy/${name}.md): when ${when}.`), name);
  const outDir = mkdtempSync(join(tmpdir(), "dirf-policy-"));
  buildInstructions(workflow(), outDir);
  assert.equal(readFileSync(join(outDir, "policy.md"), "utf8"), text);
  for (const { name, text: body } of topics) {
    assert.equal(readFileSync(join(outDir, "policy", `${name}.md`), "utf8"), body);
  }
});

test("a topic without a trigger is rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "dirf-topics-"));
  writeFileSync(join(dir, "loose.md"), "# Loose\n\n- A rule nobody loads.\n");
  assert.throws(() => policyTopics(dir), /missing "Read when:" line/);
  assert.deepEqual(policyTopics(join(dir, "absent")), []);
});

test("the attempt README asks for the topics that the task needs", () => {
  const flow = (branches, capability = "testing") => ({ label: "l", branches, gaps: [], steps: [{ stage: "s", capability, skill: "x", reason: "r" }] });
  const cases = [
    [workflow(), []],
    [workflow({ playbook: "pr-review", task: "review it" }), ["pull-requests"]],
    [workflow({ task: "fix the bug, then open a pull request" }), ["pull-requests"]],
    [workflow({ continuation: { playbook: "pr-review" } }), ["pull-requests"]],
    [workflow({ task: "fix the login bug, full stop" }), ["pull-requests"]],
    ...["nobody is watching", "nobody’s watching", "no one will be watching", "I am not watching", "I'm not watching"]
      .map((words) => [workflow({ task: `fix the login bug, ${words}` }), ["pull-requests"]]),
    [workflow({ task: "add a TTS provider" }), ["models"]],
    [workflow({ task: "switch from OpenAI to Anthropic" }), ["models"]],
    [workflow({ task: "check contrast", playbook: "ui-ux-review" }), ["interface"]],
    [workflow({ task: "check auth", playbook: "security-review" }), []],
    [workflow({ skill_flow: flow(["ui"]) }), ["interface"]],
    [workflow({ skill_flow: flow(["multi-session"]) }), ["planning"]],
    [workflow({ skill_flow: flow([], "prose editing") }), ["writing"]],
    // Words that only contain a trigger do not count.
    [workflow({ task: "improve the emergency prompt" }), []],
  ];
  for (const [input, expected] of cases) assert.deepEqual(requiredPolicyTopics(input), expected, input.task);

  const outDir = mkdtempSync(join(tmpdir(), "dirf-policy-need-"));
  buildInstructions(workflow({ playbook: "pr-review" }), outDir);
  assert.match(readFileSync(join(outDir, "README.md"), "utf8"), /This task also needs \[policy\/pull-requests\.md\]/);
  assert.ok(existsSync(join(outDir, "policy", "pull-requests.md")));
});

test("the policy hash changes when a topic changes", () => {
  const topics = policyTopics();
  const changed = topics.map((topic, index) => index ? topic : { ...topic, text: `${topic.text} ` });
  assert.equal(policyHash(), policyHash(POLICY, topics));
  assert.notEqual(policyHash(), policyHash(POLICY, changed));
});

test("policy.md stays small for an ordinary task", () => {
  const outDir = mkdtempSync(join(tmpdir(), "dirf-policy-size-"));
  buildInstructions(workflow(), outDir);
  const size = Buffer.byteLength(readFileSync(join(outDir, "policy.md")));
  assert.ok(size < 10_500, `policy.md is ${size} bytes`);
});
