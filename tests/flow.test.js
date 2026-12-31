import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFlow, findCapabilityGaps, reconcile, validateAgentContracts, validateWorkflowGates } from "../src/flow.js";
import { bundledSkills } from "../src/skills.js";
import { validatePlaybookAgentReferences, validateSnapshot } from "../src/validate.js";
import { recommend } from "../src/router.js";

const WORKFLOW = {
  phases: ["classify"],
  output: "A route",
  validation: "Check the route",
  recovery: "Ask for context",
};

test("multi-agent workflows require explicit exact-one-owner contracts", () => {
  assert.deepEqual(
    validateAgentContracts({ phases: ["inspect", "build"] }, ["planner", "builder"], "demo"),
    ["demo: multi-agent workflows require workflow.agent_contracts with exactly one owner per phase"],
  );
});

test("Reconciliation rejects a Playbook without an ordered skill flow", () => {
  const errors = reconcile({ triage: { description: "Fallback", keywords: [], agents: [], workflow: WORKFLOW } });

  assert.deepEqual(errors, ["playbook triage: missing skill_flow"]);
});

test("Reconciliation requires the triage Playbook", () => {
  assert.deepEqual(reconcile({}), ["triage: missing coherent playbook definition"]);
});

test("Reconciliation rejects unknown conditional branches", () => {
  const playbooks = {
    triage: {
      description: "Classify an unrecognized task",
      keywords: [],
      agents: [],
      workflow: WORKFLOW,
      skill_flow: {
        label: "triage",
        steps: [{ stage: "classify", skill: "grill-me", reason: "Classify the task", branch: "mobile" }],
      },
    },
  };

  assert.deepEqual(reconcile(playbooks), ["playbook triage: step 1 references unknown branch mobile"]);
});

test("Reconciliation rejects an incomplete Playbook definition", () => {
  const errors = reconcile({ triage: { skill_flow: { label: "triage", steps: [{ stage: "route", skill: "grill-me", reason: "Classify" }] } } });

  assert.deepEqual(errors, [
    "playbook triage: missing description",
    "playbook triage: keywords must be an array",
    "playbook triage: agents must be an array",
    "playbook triage: workflow must be an object",
  ]);
});

test("Reconciliation rejects malformed definitions instead of throwing", () => {
  assert.deepEqual(reconcile({ triage: null }), ["playbook triage: definition must be an object"]);
  assert.ok(reconcile({
    triage: {
      description: "Classify",
      keywords: [],
      agents: [],
      workflow: WORKFLOW,
      skill_flow: { label: "triage", steps: [null] },
    },
  }).includes("playbook triage: step 1 must be an object"));
});

test("Reconciliation requires a complete workflow contract", () => {
  const errors = reconcile({
    triage: {
      description: "Classify",
      keywords: [],
      agents: [],
      workflow: {},
      skill_flow: { label: "triage", steps: [{ stage: "route", skill: "grill-me", reason: "Classify" }] },
    },
  });

  assert.deepEqual(errors, [
    "playbook triage: workflow.phases must be a non-empty array",
    "playbook triage: workflow.output must be a non-empty string",
    "playbook triage: workflow.validation must be a non-empty string",
    "playbook triage: workflow.recovery must be a non-empty string",
  ]);
});

test("Reconciliation rejects a conditional contract without a cue", () => {
  const errors = reconcile({
    triage: {
      description: "Classify", keywords: [], agents: [],
      workflow: {
        ...WORKFLOW,
        conditional_contract: { phases: ["replace"], output: "replacement" },
      },
      skill_flow: { label: "triage", steps: [{ stage: "route", skill: "grill-me", reason: "Classify" }] },
    },
  });
  assert.ok(errors.includes("playbook triage: workflow.conditional_contract requires at least one when_all or when_any cue"));
});

test("Reconciliation fully validates the non-interview skill flow", () => {
  const errors = reconcile({
    triage: {
      description: "Classify", keywords: [], agents: [],
      workflow: {
        ...WORKFLOW,
        non_interview_contract: {
          phases: ["classify"], output: "A route", validation: "Check the route", recovery: "Record the gap",
          skill_flow: {
            label: "",
            steps: [{ capability: "minimalism", reason: "", branch: "unknown", output: "" }],
          },
        },
      },
      skill_flow: { label: "triage", steps: [{ stage: "route", skill: "grill-me", reason: "Classify" }] },
    },
  });
  assert.ok(errors.includes("playbook triage non-interview contract: skill_flow.label must be a non-empty string"));
  assert.ok(errors.includes("playbook triage non-interview contract: step 1 missing stage"));
  assert.ok(errors.includes("playbook triage non-interview contract: step 1 missing reason"));
  assert.ok(errors.includes("playbook triage non-interview contract: step 1 output must be a non-empty string"));
  assert.ok(errors.includes("playbook triage non-interview contract: step 1 references unknown branch unknown"));
});

test("registry validation includes agents declared only by a non-interview contract", () => {
  assert.deepEqual(validatePlaybookAgentReferences({
    triage: {
      agents: ["known"],
      workflow: { non_interview_contract: { agents: ["known", "fabricated-fallback"] } },
    },
  }, new Set(["known"])), [
    "playbook triage: references unknown agent fabricated-fallback",
  ]);
});

test("Reconciliation tolerates an optional per-step output contract", () => {
  // Present and non-empty -> no error. Absent -> no error. Empty -> error.
  const ok = reconcile({
    triage: {
      description: "Classify", keywords: [], agents: [], workflow: WORKFLOW,
      skill_flow: { label: "triage", steps: [{ stage: "route", skill: "grill-me", reason: "Classify", output: "a route decision" }] },
    },
  });
  assert.deepEqual(ok, []);

  const empty = reconcile({
    triage: {
      description: "Classify", keywords: [], agents: [], workflow: WORKFLOW,
      skill_flow: { label: "triage", steps: [{ stage: "route", skill: "grill-me", reason: "Classify", output: "  " }] },
    },
  });
  assert.deepEqual(empty, ["playbook triage: step 1 output must be a non-empty string"]);
});

test("buildFlow assembles an existing Selection without classifying again", () => {
  const selection = {
    playbook: "fullstack-feature",
    agents: [],
    skill_flow: {
      label: "build a feature",
      steps: [{ stage: "build", capability: "testing", reason: "Drive one behavior" }],
    },
  };

  assert.deepEqual(buildFlow(selection, { task: "Add review access" }, { tdd: { path: "skills/tdd", description: "testing behavior", capabilities: ["testing"], provider: "project" } }), {
    playbook: "fullstack-feature",
    label: "build a feature",
    steps: [{
      stage: "build", capability: "testing", skill: "tdd", type: "skill", reason: "Drive one behavior",
      status: "installed", provider: "project", path: "skills/tdd", selection_reason: "best installed match (105) for testing", rejected_candidates: [],
    }],
    gaps: [],
    branches: [],
  });
});

test("word overlap alone does not bind a skill; the step stays plain text", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [
      { stage: "write", capability: "copywriting", reason: "Write the copy" },
      { stage: "design", capability: "frontend design", reason: "Shape the page" },
    ] },
  };
  // No declared capabilities, no name match — only description words.
  const flow = buildFlow(selection, {}, {
    "copywriter-coach": { path: "/s", description: "Professional copywriting coach with frameworks and feedback", provider: "project" },
    "page-kit": { path: "/p", description: "Frontend design helpers for landing pages", category: "frontend", provider: "project" },
  });
  assert.deepEqual(flow.steps, []);
  assert.deepEqual(flow.gaps, [], "an unmatched step asks no gap question");
});

test("a declared capability or an exact name still binds", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [
      { stage: "write", capability: "copywriting", reason: "Write the copy" },
      { stage: "design", capability: "frontend design", reason: "Shape the page" },
    ] },
  };
  const flow = buildFlow(selection, {}, {
    "copy-helper": { path: "/c", description: "Writes copy", capabilities: ["copywriting"], provider: "project" },
    "frontend-design": { path: "/f", description: "Page layout", provider: "project" },
    "design-notes": { path: "/d", description: "Frontend design notes and frontend design tips", provider: "project" },
  });
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["copy-helper", "frontend-design"]);
  assert.deepEqual(flow.steps[1].rejected_candidates, [], "overlap-only candidates are not ranked");
});

test("an unmatched step keeps a gap when a trusted source declares the capability", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "write", capability: "copywriting", reason: "Write the copy" }] },
  };
  const source = { name: "trusted-copy", capabilities: ["copywriting"] };
  const flow = buildFlow(selection, { trustedSources: [source] }, {});
  assert.equal(flow.gaps.length, 1);
  assert.deepEqual(flow.gaps[0].trusted_candidates, [source]);
});

test("automatic routing skips incomplete skill packages", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "test", capability: "testing", reason: "Test the change" }] },
  };
  const flow = buildFlow(selection, { task: "test the change" }, {
    testing: {
      path: "/broken", provider: "codex", capabilities: ["testing"],
      readiness: "incomplete", required_files: ["scripts/run.cjs"], missing_files: ["scripts/run.cjs"],
    },
    "test-runner": {
      path: "/ready", provider: "codex", capabilities: ["testing"], readiness: "ready",
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["test-runner"]);
  assert.deepEqual(flow.steps[0].rejected_candidates, []);
  assert.deepEqual(flow.gaps, []);
});

test("an explicitly requested incomplete skill blocks with exact missing resources", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "test", capability: "testing", reason: "Test the change" }] },
  };
  const flow = buildFlow(selection, { task: "use testing for the test change" }, {
    testing: {
      path: "/broken", provider: "codex", capabilities: ["testing"],
      readiness: "incomplete", required_files: ["scripts/run.cjs"], missing_files: ["scripts/run.cjs"],
    },
    "test-runner": {
      path: "/ready", provider: "codex", capabilities: ["testing"], readiness: "ready",
    },
  });

  assert.deepEqual(flow.steps, []);
  assert.equal(flow.gaps[0].code, "incomplete_skill");
  assert.equal(flow.gaps[0].blocking, true);
  assert.match(flow.gaps[0].question, /testing/);
  assert.match(flow.gaps[0].question, /scripts\/run\.cjs/);
});

test("an explicitly requested incomplete skill cannot be bypassed by a capability mismatch", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "test", capability: "testing", reason: "Test the change" }] },
  };
  const flow = buildFlow(selection, { task: "use broken-skill to test the change" }, {
    "broken-skill": {
      path: "/broken", provider: "codex", capabilities: ["deployment"],
      readiness: "incomplete", missing_files: ["scripts/run.cjs"],
    },
    "test-runner": {
      path: "/ready", provider: "codex", capabilities: ["testing"], readiness: "ready",
    },
  });

  assert.deepEqual(flow.steps, []);
  assert.equal(flow.gaps[0].code, "incomplete_skill");
  assert.match(flow.gaps[0].question, /broken-skill/);
  assert.match(flow.gaps[0].question, /scripts\/run\.cjs/);
});

test("user-invoked skills are not routing candidates when model-invoked ones exist", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "write", capability: "copywriting", reason: "Write the copy" }] },
  };
  // Both declare the capability, but the user-invoked skill's description is
  // human-facing by design — it must not win routing.
  const flow = buildFlow(selection, {}, {
    "copywriter-coach": { path: "/u", description: "Professional copywriting coach with frameworks", capabilities: ["copywriting"], provider: "project", invocation: "user" },
    "copywriter-model": { path: "/m", description: "Professional copywriting coach with frameworks", capabilities: ["copywriting"], provider: "project" },
  });
  assert.equal(flow.steps.length, 1);
  assert.equal(flow.steps[0].skill, "copywriter-model");
  assert.equal(flow.steps[0].invocation, undefined);
});

test("user-invoked-only hosts leave the step unbound", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "write", capability: "copywriting", reason: "Write the copy" }] },
  };
  const flow = buildFlow(selection, {}, {
    "copywriter-coach": { path: "/u", description: "Professional copywriting coach with frameworks", capabilities: ["copywriting"], provider: "project", invocation: "user", disclosures: ["mocking.md", "tests.md"] },
  });
  assert.deepEqual(flow.steps, []);
  assert.equal(flow.unbound[0].capability, "copywriting");
});

test("a human router lends its capability to one installed model engine", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const skills = {
    "grill-me": {
      path: "/user/grill-me", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["grilling"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
  };

  const flow = buildFlow(selection, { task: "interview me one question at a time" }, skills);
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grilling"]);
  assert.equal(flow.steps[0].selection_reason, "best installed match (110) for plan interview");
  assert.deepEqual(flow.gaps, []);
});

test("an explicitly named human router is preserved before its model engine", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const skills = {
    "grill-me": {
      path: "/user/grill-me", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["grilling"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
  };

  const flow = buildFlow(selection, { task: "grill me about the design before implementation" }, skills);
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-me", "grilling"]);
  assert.equal(flow.steps[0].invocation, "user");
  assert.equal(flow.steps[0].human_checkpoint, true);
  assert.match(flow.steps[1].selection_reason, /referenced by explicit human router grill-me/);
  assert.deepEqual(flow.gaps, []);
});

test("a negated human router and its engine are excluded from capability assembly", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "Do not grill me; improve the plan another way" }, {
    "grill-me": {
      path: "/user/grill-me", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["grilling"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
    "plan-interview": {
      path: "/model/plan-interview", provider: "codex", invocation: "model",
      capabilities: ["plan interview"], description: "Resolve planning decisions another way",
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["plan-interview"]);
  assert.deepEqual(flow.gaps, []);
});

test("generic interview negation blocks every interview implementation", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const skills = {
    "grill-me": {
      path: "/user/grill-me", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["grilling"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
    "plan-interview": {
      path: "/model/plan-interview", provider: "codex", invocation: "model",
      capabilities: ["plan interview"], description: "Resolve planning decisions another way",
    },
  };

  for (const task of [
    "Do not interview me; improve the plan another way",
    "Do not question me; improve the plan another way",
  ]) {
    const flow = buildFlow(selection, { task }, skills);
    assert.deepEqual(flow.steps, [], task);
    assert.equal(flow.gaps[0].capability, "plan interview", task);
  }
});

test("a positive replacement router retains its shared engine", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const skills = {
    "grill-me": {
      path: "/user/grill-me", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["grilling"],
    },
    "grill-with-docs": {
      path: "/user/grill-with-docs", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["grilling", "domain-modeling"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      capabilities: ["plan interview"], description: "Relentless interview that sharpens a plan or design",
    },
    "domain-modeling": {
      path: "/model/domain-modeling", provider: "codex", invocation: "model",
      capabilities: ["domain modeling"], description: "Record accepted domain language",
    },
  };

  const withDocs = buildFlow(selection, { task: "Do not grill me; grill with docs instead" }, skills);
  assert.deepEqual(withDocs.steps.map(({ skill }) => skill), ["grill-with-docs", "grilling", "domain-modeling"]);
  assert.deepEqual(withDocs.gaps, []);

  const withoutDocs = buildFlow(selection, { task: "Do not grill with docs; grill me without documentation" }, skills);
  assert.deepEqual(withoutDocs.steps.map(({ skill }) => skill), ["grill-me", "grilling"]);
  assert.deepEqual(withoutDocs.gaps, []);
});

test("an explicit human router with no installed engine stops with a clear gap", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "grill me before implementation" }, {
    "grill-me": {
      path: "/user/grill-me", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["missing-engine"],
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-me"]);
  assert.equal(flow.gaps[0].code, "invalid_router_reference");
  assert.equal(flow.gaps[0].blocking, true);
  assert.match(flow.gaps[0].question, /unavailable, human-only, or incomplete dependencies: missing-engine/);
});

test("an explicit human router binds its engine and every model dependency", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "grill with docs before implementation" }, {
    "grill-with-docs": {
      path: "/user/grill-with-docs", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["domain-modeling", "grilling"],
    },
    "domain-modeling": {
      path: "/model/domain-modeling", provider: "codex", invocation: "model",
      capabilities: ["domain modeling"], description: "Maintain the domain glossary",
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-with-docs", "grilling", "domain-modeling"]);
  assert.match(flow.steps[2].selection_reason, /dependency referenced by explicit human router grill-with-docs/);
  assert.deepEqual(flow.gaps, []);
});

test("an explicit human router finds its engine when no description names the capability", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const skills = {
    "grill-with-docs": {
      path: "/user/grill-with-docs", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["domain-modeling", "grilling"],
    },
    "domain-modeling": {
      path: "/model/domain-modeling", provider: "codex", invocation: "model",
      capabilities: ["domain modeling"], description: "Build and sharpen a domain model",
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Grill the user relentlessly about a decision or idea",
    },
  };
  const flow = buildFlow(selection, { task: "grill with docs before implementation" }, skills);
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-with-docs", "grilling", "domain-modeling"]);
  assert.deepEqual(flow.gaps, []);

  // Two undeclared references: guessing would be unsafe, so the gap stays.
  const { capabilities: _declared, ...undeclared } = skills["domain-modeling"];
  const ambiguous = buildFlow(selection, { task: "grill with docs before implementation" },
    { ...skills, "domain-modeling": undeclared });
  assert.equal(ambiguous.gaps[0].code, "invalid_router_reference");
  assert.equal(ambiguous.gaps[0].blocking, true);
});

test("Grill With Docs keeps its documentation step when only the bundled skills exist", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const withDocs = buildFlow(selection, { task: "grill me with docs on team accounts" }, {});
  assert.deepEqual(withDocs.steps.map(({ skill }) => skill), ["grill-with-docs", "plan-interview", "domain-modeling"]);
  assert.ok(withDocs.steps.every(({ status }) => status === "fallback"));
  assert.equal(withDocs.steps[0].human_checkpoint, true);
  assert.deepEqual(withDocs.gaps, []);

  // An installed interview and an installed dependency stay authoritative.
  const mixed = buildFlow(selection, { task: "grill with docs on team accounts" }, {
    "my-interview": { path: "/m/i", provider: "codex", invocation: "model", capabilities: ["plan interview"], description: "d" },
    "domain-modeling": { path: "/m/d", provider: "codex", invocation: "model", capabilities: ["domain modeling"], description: "d" },
  });
  assert.deepEqual(mixed.steps.map(({ skill, status }) => [skill, status]),
    [["grill-with-docs", "fallback"], ["my-interview", "installed"], ["domain-modeling", "installed"]]);

  for (const task of ["grill me on team accounts", "Do not grill me with docs; grill me instead"]) {
    assert.deepEqual(buildFlow(selection, { task }, {}).steps.map(({ skill }) => skill), ["plan-interview"], task);
  }
});

test("router elimination refuses an engine unrelated to the router", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "grill with docs before implementation" }, {
    "grill-with-docs": { path: "/g", invocation: "user", capabilities: ["plan interview"], references: ["commit-changes", "domain-modeling"] },
    "commit-changes": { path: "/c", invocation: "model", description: "Commit and push all changes" },
    "domain-modeling": { path: "/d", invocation: "model", capabilities: ["domain modeling"], description: "d" },
  });
  assert.equal(flow.gaps[0].code, "invalid_router_reference");
  assert.ok(!flow.steps.some(({ skill }) => skill === "commit-changes"));
});

test("negating an ordinary verb never removes the references of a router with that name", () => {
  const selection = {
    playbook: "pr-review", agents: [],
    skill_flow: { label: "review", steps: [{ stage: "review", capability: "code review", reason: "Review" }] },
  };
  const flow = buildFlow(selection, { task: "Review this pull request; do not implement anything" }, {
    implement: { path: "/i", invocation: "user", description: "Build a ticket", references: ["code-review"] },
    "code-review": { path: "/r", invocation: "model", capabilities: ["code review"], description: "Review changes" },
  });
  assert.deepEqual(flow.steps.map(({ skill, status }) => [skill, status]), [["code-review", "installed"]]);
});

test("a bundled router stops when one of its dependencies is excluded", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection,
    { task: "grill with docs on accounts", allowedSkills: ["grill-with-docs", "plan-interview"] }, {});
  assert.equal(flow.gaps[0].code, "invalid_router_reference");
  assert.equal(flow.gaps[0].blocking, true);
  assert.match(flow.gaps[0].question, /domain-modeling/);
});

test("a bundled router does not repeat a dependency the playbook already runs", () => {
  const selection = {
    playbook: "large-feature", agents: [],
    skill_flow: { label: "discover", steps: [
      { stage: "discover", capability: "plan interview", reason: "Resolve decisions" },
      { stage: "model", capability: "domain modeling", reason: "Record terms" },
    ] },
  };
  const flow = buildFlow(selection, { task: "grill with docs on accounts" }, {});
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-with-docs", "plan-interview", "domain-modeling"]);
  assert.equal(flow.steps[2].stage, "model");
});

test("negating Grill Me With Docs also excludes the installed plain interview router", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const skills = {
    "grill-me": { path: "/m", invocation: "user", capabilities: ["plan interview"], references: ["grilling"] },
    grilling: { path: "/g", invocation: "model", description: "Grill the user about a decision" },
  };
  const negated = buildFlow(selection, { task: "Do not grill me with docs; build a landing page" }, skills);
  assert.deepEqual(negated.steps.map(({ skill }) => skill), ["plan-interview"]);
  const replaced = buildFlow(selection, { task: "Do not grill me with docs; grill me instead" }, skills);
  assert.deepEqual(replaced.steps.map(({ skill }) => skill), ["grill-me", "grilling"]);
});

test("an explicit human router fails when any referenced model dependency is missing", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "grill with docs before implementation" }, {
    "grill-with-docs": {
      path: "/user/grill-with-docs", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["domain-modeling", "grilling"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-with-docs"]);
  assert.equal(flow.gaps[0].code, "invalid_router_reference");
  assert.equal(flow.gaps[0].blocking, true);
  assert.match(flow.gaps[0].question, /unavailable, human-only, or incomplete dependencies: domain-modeling/);
});

test("an explicit human router fails with exact incomplete dependency resources", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "grill with docs before implementation" }, {
    "grill-with-docs": {
      path: "/user/grill-with-docs", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["domain-modeling", "grilling"],
    },
    "domain-modeling": {
      path: "/model/domain-modeling", provider: "codex", invocation: "model",
      readiness: "incomplete", missing_files: ["scripts/model.cjs"],
    },
    grilling: {
      path: "/model/grilling", provider: "codex", invocation: "model",
      description: "Relentless interview that sharpens a plan or design",
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-with-docs"]);
  assert.equal(flow.gaps[0].code, "invalid_router_reference");
  assert.match(flow.gaps[0].question, /domain-modeling \(missing: scripts\/model\.cjs\)/);
});

test("an explicit human router reports exact resources when every dependency is incomplete", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const flow = buildFlow(selection, { task: "grill with docs before implementation" }, {
    "grill-with-docs": {
      path: "/user/grill-with-docs", provider: "codex", invocation: "user",
      capabilities: ["plan interview"], references: ["domain-modeling"],
    },
    "domain-modeling": {
      path: "/model/domain-modeling", provider: "codex", invocation: "model",
      readiness: "incomplete", missing_files: ["scripts/model.cjs"],
    },
  });

  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["grill-with-docs"]);
  assert.equal(flow.gaps[0].code, "invalid_router_reference");
  assert.match(flow.gaps[0].question, /domain-modeling \(missing: scripts\/model\.cjs\)/);
});

test("multi-session feature activates spec, ticket, and handoff branches", () => {
  const selection = {
    playbook: "fullstack-feature",
    agents: [],
    skill_flow: {
      label: "build",
      steps: [
        { stage: "specify", branch: "multi-session", capability: "specification synthesis", reason: "Specify" },
        { stage: "slice", branch: "multi-session", capability: "dependency ticketing", reason: "Slice" },
        { stage: "handoff", branch: "multi-session", capability: "session handoff", reason: "Handoff" },
      ],
    },
  };
  const bundledIndex = {
    "to-spec": { capabilities: ["specification synthesis"], provider: "dirf" },
    "to-tickets": { capabilities: ["dependency ticketing"], provider: "dirf" },
    handoff: { capabilities: ["session handoff"], provider: "dirf" },
  };
  const flow = buildFlow(selection, { task: "plan a multi-session feature", bundledIndex });
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["to-spec", "to-tickets", "handoff"]);
  assert.ok(flow.branches.includes("multi-session"));
});

test("forced plan branches produce the lifecycle and optional research", () => {
  const selection = {
    playbook: "fullstack-feature",
    agents: [],
    skill_flow: {
      label: "plan",
      steps: [
        { stage: "discover", capability: "stateful discovery", reason: "Discover" },
        { stage: "model", branch: "multi-session", capability: "domain modeling", reason: "Model" },
        { stage: "research", branch: "research", capability: "primary source research", reason: "Research" },
        { stage: "specify", branch: "multi-session", capability: "specification synthesis", reason: "Specify" },
        { stage: "slice", branch: "multi-session", capability: "dependency ticketing", reason: "Slice" },
        { stage: "handoff", branch: "multi-session", capability: "session handoff", reason: "Handoff" },
      ],
    },
  };
  const bundledIndex = {
    "grill-with-docs": { capabilities: ["stateful discovery"], provider: "dirf" },
    "domain-modeling": { capabilities: ["domain modeling"], provider: "dirf" },
    research: { capabilities: ["primary source research"], provider: "dirf" },
    "to-spec": { capabilities: ["specification synthesis"], provider: "dirf" },
    "to-tickets": { capabilities: ["dependency ticketing"], provider: "dirf" },
    handoff: { capabilities: ["session handoff"], provider: "dirf" },
  };

  const normal = buildFlow(selection, { task: "build it", branches: ["multi-session"], bundledIndex });
  assert.deepEqual(normal.steps.map(({ stage }) => stage), ["discover", "model", "specify", "slice", "handoff"]);

  const researched = buildFlow(selection, { task: "build it", branches: ["multi-session", "research"], bundledIndex });
  assert.deepEqual(researched.steps.map(({ stage }) => stage), ["discover", "model", "research", "specify", "slice", "handoff"]);
});

test("single-word capabilities do not match a passing description mention", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "verify", capability: "testing", reason: "Verify" }] },
  };
  // "test" appears only in the description — not in the skill's identity —
  // so this must stay unbound rather than a misleading match.
  const flow = buildFlow(selection, { bundledIndex: {} }, {
    "skill-creator": { path: "/s", description: "create skills and run evals to test them", provider: "project" },
  });
  assert.deepEqual(flow.steps, []);
  assert.equal(flow.unbound[0].capability, "testing");
});

test("kit ships zero skills: bundled units are fallback-only and labeled", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "build", capability: "minimalism", reason: "Small change" }] },
  };
  const bundledIndex = {
    "minimal-implementation": { path: "/kit/skills/minimal-implementation", description: "smallest correct implementation", capabilities: ["minimalism"], provider: "dirf" },
  };
  // Local install has nothing -> bundled fallback, explicitly labeled.
  const fallback = buildFlow(selection, { bundledIndex }, {});
  assert.equal(fallback.steps[0].skill, "minimal-implementation");
  assert.equal(fallback.steps[0].status, "fallback");
  assert.match(fallback.steps[0].selection_reason, /no matching skill in the local install/);
  assert.deepEqual(fallback.gaps, []);
  // Local install covers it -> the host skill wins, bundled never consulted.
  const local = buildFlow(selection, { bundledIndex }, {
    ponytail: { path: "/fixtures/skills/ponytail", description: "minimalism ladder", capabilities: ["minimalism"], provider: "claude" },
  });
  assert.equal(local.steps[0].skill, "ponytail");
  assert.equal(local.steps[0].status, "installed");
});

test("bundled human-only skills stay out of automatic routing", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [{ stage: "explain", capability: "plain-language repair", reason: "Clarify" }] },
  };
  const bundled = bundledSkills();
  assert.equal(bundled["wait-what"].invocation, "user");
  const flow = buildFlow(selection, { bundledIndex: bundled, allowedSkills: ["wait-what"] }, {});
  assert.deepEqual(flow.steps, []);
  assert.equal(flow.unbound[0].capability, "plain-language repair");
});

test("generic planning uses plan-interview instead of the explicit Grill With Docs branch", () => {
  const selection = {
    playbook: "improve-plan", agents: [],
    skill_flow: { label: "decide", steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }] },
  };
  const bundled = bundledSkills();
  assert.equal(bundled["grill-with-docs"].invocation, "user");
  const flow = buildFlow(selection, { task: "clarify the plan", bundledIndex: bundled }, {});
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["plan-interview"]);
  assert.equal(flow.steps[0].status, "fallback");
});

test("a generic feature uses plan-interview and never auto-selects Grill With Docs", () => {
  const selection = recommend("build a simple API");
  const flow = buildFlow(selection, { task: "build a simple API", bundledIndex: bundledSkills() }, {});
  assert.equal(flow.steps[0].skill, "plan-interview");
  assert.ok(!flow.steps.some(({ skill }) => skill === "grill-with-docs"));
});

test("buildFlow rejects incidental one-word overlap", () => {
  const selection = {
    playbook: "triage", agents: [],
    skill_flow: { label: "review", steps: [{ stage: "review", capability: "code review", reason: "Review independently" }] },
  };
  const flow = buildFlow(selection, { bundledIndex: {} }, { formatter: { description: "formats code", provider: "project" } });
  assert.deepEqual(flow.steps, []);
  assert.equal(flow.unbound[0].capability, "code review");
});

test("buildFlow does not infer UI from the word build", () => {
  const selection = {
    playbook: "fullstack-feature",
    agents: [],
    skill_flow: {
      label: "build",
      steps: [
        { stage: "build", capability: "testing", reason: "Drive behavior" },
        { stage: "design", capability: "design", reason: "Design UI", branch: "ui" },
      ],
    },
  };

  const installed = {
    tdd: { path: "skills/tdd", description: "testing behavior", capabilities: ["testing"] },
    "frontend-design": { path: "skills/frontend-design", description: "design UI", capabilities: ["design"] },
  };
  assert.deepEqual(buildFlow(selection, { task: "build an API" }, installed).steps.map((step) => step.skill), ["tdd"]);
  assert.deepEqual(buildFlow(selection, { task: "build a UI component" }, installed).steps.map((step) => step.skill), ["tdd", "frontend-design"]);
});

test("security-sensitive UI acceptance retains a security verification branch", () => {
  const selection = {
    playbook: "ui-ux-review",
    agents: [],
    skill_flow: {
      label: "UI/UX review",
      steps: [
        { stage: "review", capability: "user experience design", reason: "Review the UI" },
        { stage: "verify", capability: "security review", reason: "Verify auth and no-spend boundaries", branch: "security" },
      ],
    },
  };
  const installed = {
    design: { description: "user experience design", capabilities: ["user experience design"] },
    security: { description: "security review", capabilities: ["security review"] },
  };

  assert.deepEqual(
    buildFlow(selection, { task: "authenticated visual acceptance without token spend" }, installed).steps.map((step) => step.skill),
    ["design", "security"],
  );
  assert.deepEqual(
    buildFlow(selection, { task: "review responsive typography" }, installed).steps.map((step) => step.skill),
    ["design"],
  );
});

test("buildFlow selects one deterministic installed match and reports gaps", () => {
  const selection = {
    playbook: "demo", agents: [],
    skill_flow: { label: "demo", steps: [
      { stage: "quality", capability: "quality", reason: "Improve quality" },
      { stage: "memory", capability: "memory", reason: "Recover context" },
    ] },
  };
  const flow = buildFlow(selection, {
    task: "quality pass",
    trustedSources: [{ name: "user-choice", capabilities: ["memory"], url: "https://example.test" }],
  }, {
    zeta: { path: "/z", description: "quality", capabilities: ["quality"] },
    alpha: { path: "/a", description: "quality", capabilities: ["quality"] },
  });
  assert.equal(flow.steps.length, 1);
  assert.equal(flow.steps[0].skill, "alpha");
  assert.equal(flow.gaps[0].capability, "memory");
  assert.equal(flow.gaps[0].requires_approval, true);
  assert.equal(flow.gaps[0].trusted_candidates[0].name, "user-choice");
});

test("findCapabilityGaps reports unresolved configured requirements once", () => {
  const playbooks = {
    one: { description: "one", agents: [], skill_flow: { label: "one", steps: [{ stage: "build", capability: "testing", reason: "test" }] } },
    two: { description: "two", agents: [], skill_flow: { label: "two", steps: [{ stage: "verify", capability: "testing", reason: "verify" }, { stage: "review", capability: "code review", reason: "review" }] } },
  };

  assert.deepEqual(findCapabilityGaps(playbooks, { tdd: { description: "testing", capabilities: ["testing"] } }, { bundledIndex: {} }).map((gap) => gap.capability), ["code review"]);
});

test("schema v2 requires resolved skill snapshots", () => {
  const snapshot = {
    schema_version: 2,
    name: "demo",
    task: "build an API",
    playbook: "fullstack-feature",
    playbook_description: "Build",
    agents: [{ name: "backend-developer", skills: ["tdd"] }],
    baseline_skills: ["ponytail"],
    questions: [],
    skill_flow: { label: "build", steps: [{ stage: "build", skill: "tdd", reason: "Test" }] },
    policy: "policies/workflow-policy.md",
  };

  assert.deepEqual(validateSnapshot(snapshot, "demo.json"), [
    "demo.json: baseline skill 1 must be a resolved skill object",
    "demo.json: agent 1 skill 1 must be a resolved skill object",
    "demo.json: skill_flow step 1 status must be installed, incomplete, recommended, or fallback",
  ]);
});

test("schema v5 preserves incomplete skill diagnostics", () => {
  const snapshot = {
    schema_version: 5, name: "demo", task: "build", playbook: "fullstack-feature", playbook_description: "Build",
    agents: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    baseline_skills: [{ name: "testing", status: "incomplete", provider: "codex", missing_files: ["scripts/run.cjs"] }],
    skill_flow: { label: "build", steps: [] },
    attempt: { id: "demo", path: "attempts/demo" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };

  assert.deepEqual(validateSnapshot(snapshot, "demo"), []);
});

test("schema v2 reports malformed collections instead of throwing", () => {
  const errors = validateSnapshot({ schema_version: 2, agents: {}, baseline_skills: {} }, "bad.json");
  assert.ok(errors.includes("bad.json: key agents must be array"));
  assert.ok(errors.includes("bad.json: key baseline_skills must be array"));
});

test("schema v2 requires complete persisted flow fields", () => {
  const errors = validateSnapshot({
    schema_version: 2,
    name: "demo",
    task: "build",
    playbook: "fullstack-feature",
    playbook_description: "Build",
    agents: [],
    baseline_skills: [],
    questions: [],
    skill_flow: { label: "", steps: [{ skill: "tdd", status: "recommended" }] },
    policy: "policies/workflow-policy.md",
  }, "demo.json");

  assert.ok(errors.includes("demo.json: skill_flow.label must be a non-empty string"));
  assert.ok(errors.includes("demo.json: skill_flow step 1 stage must be a non-empty string"));
  assert.ok(errors.includes("demo.json: skill_flow step 1 reason must be a non-empty string"));
});

test("effort validation accepts the normalized forms the advice engine honors", () => {
  const base = {
    schema_version: 2,
    name: "demo",
    task: "build",
    playbook: "fullstack-feature",
    playbook_description: "Build",
    agents: [],
    baseline_skills: [],
    questions: [],
    policy: "policies/workflow-policy.md",
  };
  const errorsFor = (effort) => validateSnapshot({
    ...base,
    skill_flow: { label: "build", steps: [{ stage: "build", skill: "tdd", reason: "Test", status: "recommended", effort }] },
  }, "demo.json").filter((error) => error.includes("effort"));

  assert.deepEqual(errorsFor("Heavy"), [], "the engine trims and case-folds effort; validation must accept the same forms");
  assert.deepEqual(errorsFor(" heavy "), []);
  assert.deepEqual(errorsFor("extreme"), ["demo.json: skill_flow step 1 effort must be light, standard, or heavy"]);
});

test("schema v4 rejects persisted runtime paths", () => {
  const errors = validateSnapshot({
    schema_version: 4,
    name: "portable",
    task: "build",
    path: "C:\\repo",
    playbook: "fullstack-feature",
    playbook_description: "Build",
    agents: [{ name: "backend-developer", skills: [{ name: "tdd", status: "installed", provider: "project", path: "C:/skills/tdd" }] }],
    baseline_skills: [],
    questions: [],
    skill_flow: { label: "build", steps: [{ stage: "build", capability: "testing", skill: "tdd", status: "installed", provider: "project", reason: "Test" }], gaps: [] },
    capability_gaps: [],
    policy: "policies/workflow-policy.md",
  }, "portable.json");

  assert.ok(errors.includes("portable.json: must not persist target repository path"));
  assert.ok(errors.includes("portable.json: agent 1 skill 1 must not persist a runtime path"));
});

test("schema v5 requires portable attempt metadata and lifecycle guidance", () => {
  const errors = validateSnapshot({
    schema_version: 5,
    name: "demo", task: "build", playbook: "fullstack-feature", playbook_description: "Build",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    skill_flow: { label: "build", steps: [] },
    attempt: { id: "demo", path: "Z:\\fixtures\\demo" },
    lifecycle: {},
  }, "demo");

  assert.ok(errors.includes("demo: attempt path must be target-relative"));
  assert.ok(errors.includes("demo: lifecycle.review must be a non-empty string"));
});

test("validateSnapshot accepts a valid compaction directive and rejects a malformed one", () => {
  const base = {
    schema_version: 5, name: "demo", task: "build", playbook: "fullstack-feature", playbook_description: "Build",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    skill_flow: { label: "build", steps: [] },
    attempt: { id: "demo", path: "attempts/demo" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };
  // Valid compaction -> no compaction-related error.
  const valid = validateSnapshot({ ...base, compaction: { method: "verbatim-line", preserve_recent: 3, compression_ratio: 0.4, protected: ["objective"] } }, "demo");
  assert.ok(!valid.some((e) => e.includes("compaction")));

  // Absent compaction -> no error (backward compatible, applies defaults).
  const absent = validateSnapshot({ ...base }, "demo");
  assert.ok(!absent.some((e) => e.includes("compaction")));

  // Malformed -> errors per field.
  const bad = validateSnapshot({ ...base, compaction: { method: "summarize", preserve_recent: -1, compression_ratio: 2, protected: ["", 5] } }, "demo");
  assert.ok(bad.includes("demo: compaction.method must be \"verbatim-line\""));
  assert.ok(bad.includes("demo: compaction.preserve_recent must be a non-negative integer"));
  assert.ok(bad.includes("demo: compaction.compression_ratio must be a number from 0.1 to 0.9"));
  assert.ok(bad.includes("demo: compaction.protected must be an array of non-empty strings"));
});

test("validateSnapshot accepts a portable continuation and rejects an incomplete one", () => {
  const base = {
    schema_version: 5, name: "demo", task: "review and grill me first", playbook: "improve-plan", playbook_description: "Plan",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    skill_flow: { label: "decide then review", steps: [] },
    attempt: { id: "demo", path: "attempts/demo" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };
  assert.deepEqual(validateSnapshot({
    ...base,
    continuation: { playbook: "pr-review", description: "Review the requested pull request.", questions: ["Which head?"] },
  }, "demo"), []);
  assert.ok(validateSnapshot({ ...base, continuation: { playbook: "", description: "" } }, "demo")
    .includes("demo: continuation.playbook must be a non-empty string"));
  assert.ok(validateSnapshot({
    ...base,
    continuation: { playbook: "pr-review", description: "Review it", questions: [""] },
  }, "demo").includes("demo: continuation.questions must be an array of non-empty strings"));
});

test("validateSnapshot tolerates optional per-step output and rejects empty output", () => {
  const base = {
    schema_version: 5, name: "demo", task: "build", playbook: "fullstack-feature", playbook_description: "Build",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    skill_flow: { label: "build", steps: [{ stage: "build", capability: "testing", skill: "tdd", status: "installed", provider: "project", reason: "Drive behavior", output: "green test" }] },
    attempt: { id: "demo", path: "attempts/demo" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };
  // Present and non-empty -> no output error.
  assert.ok(!validateSnapshot(base, "demo").some((e) => e.includes("output")));

  // Absent -> no error.
  const noOutput = structuredClone(base);
  delete noOutput.skill_flow.steps[0].output;
  assert.ok(!validateSnapshot(noOutput, "demo").some((e) => e.includes("output")));

  // Empty -> error.
  const empty = structuredClone(base);
  empty.skill_flow.steps[0].output = "  ";
  assert.ok(validateSnapshot(empty, "demo").includes("demo: skill_flow step 1 output must be a non-empty string"));
});

test("validateSnapshot rejects a blocking capability-reference gap", () => {
  const gap = {
    code: "invalid_router_reference",
    blocking: true,
    question: "grill-me has no installed model-invoked engine",
  };
  const snapshot = {
    schema_version: 5, name: "demo", task: "grill me", playbook: "improve-plan", playbook_description: "Plan",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [gap], policy: "policies/workflow-policy.md",
    skill_flow: { label: "decide", steps: [], gaps: [gap] },
    attempt: { id: "demo", path: "attempts/demo" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };

  assert.ok(validateSnapshot(snapshot, "demo").includes(
    "demo: blocking capability gap: grill-me has no installed model-invoked engine",
  ));
});

test("validateSnapshot accepts the local-first issue policy and rejects unsafe shapes", () => {
  const base = {
    schema_version: 5, name: "demo", task: "t", playbook: "triage", playbook_description: "d",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    skill_flow: { label: "l", steps: [] },
    attempt: { id: "a", path: ".dirf/attempts/a" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };
  const issuePolicy = {
    schemaVersion: 1, version: "dirf-local-findings-v1", mode: "local_only",
    externalCreation: "project_policy_required",
  };
  assert.deepEqual(validateSnapshot({ ...base, issue_policy: issuePolicy }, "demo"), []);
  assert.ok(validateSnapshot({ ...base, issue_policy: { ...issuePolicy, mode: "github_first" } }, "demo").includes("demo: issue_policy.mode must be local_only"));
  assert.ok(validateSnapshot({ ...base, issue_policy: { ...issuePolicy, externalCreation: "automatic" } }, "demo").includes("demo: issue_policy.externalCreation must be project_policy_required"));
});

test("validateSnapshot accepts safe model advice and rejects operational or incoherent claims", () => {
  const base = {
    schema_version: 5, name: "demo", task: "plan", playbook: "improve-plan", playbook_description: "Plan",
    agents: [], baseline_skills: [], questions: [], capability_gaps: [], policy: "policies/workflow-policy.md",
    skill_flow: {
      label: "plan",
      steps: [{ stage: "verify", capability: "testing", skill: "testing", reason: "Verify the workflow", status: "recommended" }],
    },
    attempt: { id: "a", path: "attempts/a" },
    lifecycle: { clarify: "c", prototype: "p", split: "s", implement: "i", review: "r" },
  };
  const advice = {
    advisory_only: true, invoked_models: false, live_monitoring: false, pricing_lookup: false,
    status: "recommended", catalog_source: "host-provided file", catalog_sha256: "a".repeat(64),
    recommendations: [{ model: "small", cost_tier: "low", capabilities: ["testing"], stages: ["verify"], rationale: "Declared match." }],
    uncovered_capabilities: [], rationale: "Every capability is covered.",
  };

  assert.deepEqual(validateSnapshot({ ...base, model_advice: advice }, "demo"), []);
  const unsafe = validateSnapshot({ ...base, model_advice: { ...advice, invoked_models: true, pricing_lookup: true } }, "demo");
  assert.ok(unsafe.includes("demo: model_advice.invoked_models must be false"));
  assert.ok(unsafe.includes("demo: model_advice.pricing_lookup must be false"));
  assert.ok(validateSnapshot({ ...base, model_advice: { ...advice, catalog_sha256: "path/to/models.json" } }, "demo")
    .includes("demo: model_advice.catalog_sha256 must be a lowercase SHA-256 digest"));
  assert.ok(validateSnapshot({
    ...base,
    model_advice: {
      ...advice,
      recommendations: [],
      catalog_source: "not provided",
      catalog_sha256: undefined,
    },
  }, "demo").includes("demo: model_advice.status recommended requires at least one recommendation"));
  assert.ok(validateSnapshot({
    ...base,
    model_advice: { ...advice, uncovered_capabilities: ["testing"] },
  }, "demo").includes("demo: model_advice.status recommended requires no uncovered capabilities"));
  assert.ok(validateSnapshot({
    ...base,
    model_advice: { ...advice, status: "partial", uncovered_capabilities: [] },
  }, "demo").includes("demo: model_advice.status partial requires at least one uncovered capability"));
  assert.ok(validateSnapshot({
    ...base,
    model_advice: { ...advice, status: "unavailable" },
  }, "demo").includes("demo: model_advice.status unavailable requires no recommendations"));
  assert.ok(validateSnapshot({
    ...base,
    model_advice: { ...advice, catalog_source: "some catalog" },
  }, "demo").includes("demo: model_advice.status recommended requires host catalog provenance"));
  assert.deepEqual(validateSnapshot({
    ...base,
    model_advice: {
      ...advice,
      status: "unavailable",
      catalog_source: "not provided",
      catalog_sha256: undefined,
      recommendations: [],
      uncovered_capabilities: ["testing"],
    },
  }, "demo"), []);
  assert.ok(validateSnapshot({
    ...base,
    model_advice: {
      ...advice,
      recommendations: [{ ...advice.recommendations[0], capabilities: ["code review"], stages: ["review"] }],
    },
  }, "demo").includes("demo: model_advice recommendation 1 references unknown workflow capability code review"));
  assert.ok(validateSnapshot({
    ...base,
    model_advice: {
      ...advice,
      recommendations: [{ ...advice.recommendations[0], stages: ["build"] }],
    },
  }, "demo").includes("demo: model_advice recommendation 1 stages must match its workflow capabilities"));
});

test("built-in checks are only valid on verify gates", () => {
  const errors = validateWorkflowGates(
    { phases: ["a", "b"], gates: { a: { kind: "decision", check: "review-json" } } },
    "test",
  );
  assert.ok(errors.some((e) => /check is only valid on verify gates/.test(e)));
  assert.deepEqual(
    validateWorkflowGates({ phases: ["a"], gates: { a: { kind: "verify", check: "review-json" } } }, "test"),
    [],
  );
});

test("frontend agents alone do not turn on the ui branch", () => {
  const selection = {
    playbook: "fullstack-feature",
    agents: ["frontend-developer", "ui-designer", "backend-architect"],
    skill_flow: {
      label: "build",
      steps: [
        { stage: "design", branch: "ui", capability: "frontend design", reason: "Design UI" },
        { stage: "build", capability: "testing", reason: "Test" },
      ],
    },
  };
  const skills = {
    "frontend-design": { capabilities: ["frontend design"], provider: "claude" },
    tdd: { capabilities: ["testing"], provider: "claude" },
  };
  const backend = buildFlow(selection, { task: "add a GL import endpoint and migration", bundledIndex: {} }, skills);
  assert.deepEqual(backend.steps.map(({ skill }) => skill), ["tdd"]);
  assert.ok(!backend.branches.includes("ui"));
  const ui = buildFlow(selection, { task: "add an import button to the settings screen", bundledIndex: {} }, skills);
  assert.deepEqual(ui.steps.map(({ skill }) => skill), ["frontend-design", "tdd"]);
  for (const task of ["add login screens to the app", "build signup pages with forms", "redesign the settings components and buttons"]) {
    const plural = buildFlow(selection, { task, bundledIndex: {} }, skills);
    assert.ok(plural.branches.includes("ui"), task);
    assert.deepEqual(plural.steps.map(({ skill }) => skill), ["frontend-design", "tdd"], task);
  }
});

test("fullstack-feature runs the product-quality pass only on the ui branch", async () => {
  const { loadPlaybooks } = await import("../src/router.js");
  const step = loadPlaybooks()["fullstack-feature"].skill_flow.steps.find((s) => s.capability === "product quality");
  assert.equal(step.branch, "ui");
});
