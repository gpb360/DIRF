// Assemble an already-selected Playbook's ordered skill flow.
// Selection happens in router.js; this module never classifies a task.
import { bundledSkills, missingSkillFiles, skillIsIncomplete } from "./skills.js";
import { ARTIFACT_TYPES } from "./artifacts.js";
import { affirmativeRoutingText, canonicalInterviewRequest, negatesInterviewCapability, NEGATED_ROUTING_PREFIX } from "./router.js";

export const KNOWN_BRANCHES = new Set(["ui", "react", "security", "multi-session", "research"]);

export function validateWorkflowGates(workflow = {}, label = "workflow") {
  const errors = [];
  if (workflow.gates === undefined) return errors;
  const gates = workflow.gates;
  if (!gates || typeof gates !== "object" || Array.isArray(gates)) {
    return [`${label}: workflow.gates must be an object`];
  }
  const phases = Array.isArray(workflow.phases) ? workflow.phases : [];
  for (const [phase, spec] of Object.entries(gates)) {
    if (!phases.includes(phase)) errors.push(`${label}: workflow.gates references unknown phase ${phase}`);
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      errors.push(`${label}: workflow.gates.${phase} must be an object`);
      continue;
    }
    if (!["verify", "decision", "soft"].includes(spec.kind)) {
      errors.push(`${label}: workflow.gates.${phase}.kind must be verify, decision, or soft`);
    }
    if (spec.check !== undefined && (typeof spec.check !== "string" || !spec.check.trim())) {
      errors.push(`${label}: workflow.gates.${phase}.check must be a non-empty string (a built-in check name)`);
    }
    if (spec.check && spec.kind && spec.kind !== "verify") {
      // A check bypasses the decision record in gateRequirement, so a
      // "decision" gate with a check would open without any human accept.
      errors.push(`${label}: workflow.gates.${phase}.check is only valid on verify gates`);
    }
    if (spec.check && spec.verify) {
      errors.push(`${label}: workflow.gates.${phase} cannot declare both check and verify — a gate is satisfied by one mechanism`);
    }
    if (spec.kind === "verify" && !spec.check && (typeof spec.verify !== "string" || !spec.verify.trim())) {
      errors.push(`${label}: workflow.gates.${phase}.verify must be a non-empty string for verify gates (or declare a built-in "check")`);
    } else if (spec.verify !== undefined && (typeof spec.verify !== "string" || !spec.verify.trim())) {
      errors.push(`${label}: workflow.gates.${phase}.verify must be a non-empty string`);
    }
    if (spec.artifact_type !== undefined) {
      if (spec.kind === "verify" && spec.artifact_type !== "implementation_evidence") {
        errors.push(`${label}: workflow.gates.${phase}.artifact_type on verify gates may only require implementation_evidence`);
      } else if (!["decision", "verify"].includes(spec.kind)) {
        errors.push(`${label}: workflow.gates.${phase}.artifact_type is only valid for decision gates or implementation_evidence verify gates`);
      }
      if (!ARTIFACT_TYPES.includes(spec.artifact_type)) {
        errors.push(`${label}: workflow.gates.${phase}.artifact_type must be one of ${ARTIFACT_TYPES.join(", ")}`);
      }
    }
  }
  return errors;
}

export function validateAgentContracts(workflow = {}, agentNames = [], label = "workflow") {
  const errors = [];
  if (workflow.agent_contracts === undefined) {
    return Array.isArray(agentNames) && agentNames.length > 1
      ? [`${label}: multi-agent workflows require workflow.agent_contracts with exactly one owner per phase`]
      : errors;
  }
  const contracts = workflow.agent_contracts;
  if (!contracts || typeof contracts !== "object" || Array.isArray(contracts)) {
    return [`${label}: workflow.agent_contracts must be an object`];
  }
  const declaredAgents = new Set((Array.isArray(agentNames) ? agentNames : [])
    .filter((name) => typeof name === "string" && name));
  const phases = Array.isArray(workflow.phases) ? workflow.phases : [];
  const owners = new Map(phases.map((phase) => [phase, []]));
  for (const [agent, contract] of Object.entries(contracts)) {
    if (!declaredAgents.has(agent)) errors.push(`${label}: workflow.agent_contracts references undeclared agent ${agent}`);
    if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
      errors.push(`${label}: workflow.agent_contracts.${agent} must be an object`);
      continue;
    }
    if (!Array.isArray(contract.phases) || contract.phases.length === 0 || contract.phases.some((phase) => typeof phase !== "string" || !phase.trim())) {
      errors.push(`${label}: workflow.agent_contracts.${agent}.phases must be a non-empty array of strings`);
    } else {
      for (const phase of contract.phases) {
        if (!phases.includes(phase)) errors.push(`${label}: workflow.agent_contracts.${agent}.phases references unknown phase ${phase}`);
        else owners.get(phase).push(agent);
      }
    }
    for (const field of ["output", "verification"]) {
      if (typeof contract[field] !== "string" || !contract[field].trim()) {
        errors.push(`${label}: workflow.agent_contracts.${agent}.${field} must be a non-empty string`);
      }
    }
  }
  for (const [phase, phaseOwners] of owners) {
    if (phaseOwners.length === 0) errors.push(`${label}: workflow phase ${phase} must have exactly one agent owner; found none`);
    if (phaseOwners.length > 1) errors.push(`${label}: workflow phase ${phase} must have exactly one agent owner; found ${phaseOwners.join(", ")}`);
  }
  return errors;
}

export function validateSkillFlow(flow, label = "workflow", knownBranches = KNOWN_BRANCHES) {
  const errors = [];
  if (!flow) return [`${label}: missing skill_flow`];
  if (typeof flow.label !== "string" || !flow.label) {
    errors.push(`${label}: skill_flow.label must be a non-empty string`);
  }
  if (!Array.isArray(flow.steps) || flow.steps.length === 0) {
    errors.push(`${label}: skill_flow.steps must be a non-empty array`);
    return errors;
  }
  flow.steps.forEach((step, index) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      errors.push(`${label}: step ${index + 1} must be an object`);
      return;
    }
    for (const field of ["stage", "reason"]) {
      if (!step[field]) errors.push(`${label}: step ${index + 1} missing ${field}`);
    }
    if (step.output !== undefined && (typeof step.output !== "string" || !step.output.trim())) {
      errors.push(`${label}: step ${index + 1} output must be a non-empty string`);
    }
    if (!step.capability && !step.skill) errors.push(`${label}: step ${index + 1} missing capability`);
    if (step.branch && !knownBranches.has(step.branch)) {
      errors.push(`${label}: step ${index + 1} references unknown branch ${step.branch}`);
    }
  });
  return errors;
}

export function reconcile(playbooks, knownBranches = KNOWN_BRANCHES) {
  const errors = [];
  if (!Object.hasOwn(playbooks || {}, "triage")) errors.push("triage: missing coherent playbook definition");
  for (const [name, playbook] of Object.entries(playbooks || {})) {
    if (!playbook || typeof playbook !== "object" || Array.isArray(playbook)) {
      errors.push(`playbook ${name}: definition must be an object`);
      continue;
    }
    if (typeof playbook.description !== "string" || !playbook.description) errors.push(`playbook ${name}: missing description`);
    if (!Array.isArray(playbook.keywords)) errors.push(`playbook ${name}: keywords must be an array`);
    if (!Array.isArray(playbook.agents)) errors.push(`playbook ${name}: agents must be an array`);
    if (!playbook.workflow || typeof playbook.workflow !== "object" || Array.isArray(playbook.workflow)) {
      errors.push(`playbook ${name}: workflow must be an object`);
    } else {
      if (!Array.isArray(playbook.workflow.phases) || playbook.workflow.phases.length === 0) {
        errors.push(`playbook ${name}: workflow.phases must be a non-empty array`);
      }
      for (const field of ["output", "validation", "recovery"]) {
        if (typeof playbook.workflow[field] !== "string" || !playbook.workflow[field]) {
          errors.push(`playbook ${name}: workflow.${field} must be a non-empty string`);
        }
      }
      errors.push(...validateWorkflowGates(playbook.workflow, `playbook ${name}`));
      errors.push(...validateAgentContracts(playbook.workflow, playbook.agents || [], `playbook ${name}`));
      const conditional = playbook.workflow.conditional_contract;
      if (conditional !== undefined) {
        if (!conditional || typeof conditional !== "object" || Array.isArray(conditional)) {
          errors.push(`playbook ${name}: workflow.conditional_contract must be an object`);
        } else {
          for (const field of ["when_all", "when_any"]) {
            if (conditional[field] !== undefined && (!Array.isArray(conditional[field]) || conditional[field].some((cue) => typeof cue !== "string" || !cue.trim()))) {
              errors.push(`playbook ${name}: workflow.conditional_contract.${field} must be an array of non-empty strings`);
            }
          }
          const whenAll = Array.isArray(conditional.when_all) ? conditional.when_all : [];
          const whenAny = Array.isArray(conditional.when_any) ? conditional.when_any : [];
          if (!whenAll.length && !whenAny.length) {
            errors.push(`playbook ${name}: workflow.conditional_contract requires at least one when_all or when_any cue`);
          }
          const conditionalAgents = conditional.agents === undefined ? playbook.agents : conditional.agents;
          if (!Array.isArray(conditionalAgents)) errors.push(`playbook ${name}: workflow.conditional_contract.agents must be an array`);
          const { conditional_contract: _nested, ...baseWorkflow } = playbook.workflow;
          const resolved = {
            ...baseWorkflow,
            ...Object.fromEntries(["phases", "gates", "agent_contracts", "output", "validation", "recovery", "requirements"]
              .filter((field) => conditional[field] !== undefined)
              .map((field) => [field, conditional[field]])),
          };
          if (!Array.isArray(resolved.phases) || resolved.phases.length === 0) {
            errors.push(`playbook ${name}: workflow.conditional_contract.phases must resolve to a non-empty array`);
          }
          for (const field of ["output", "validation", "recovery"]) {
            if (typeof resolved[field] !== "string" || !resolved[field]) {
              errors.push(`playbook ${name}: workflow.conditional_contract.${field} must resolve to a non-empty string`);
            }
          }
          errors.push(...validateWorkflowGates(resolved, `playbook ${name} conditional contract`));
          errors.push(...validateAgentContracts(resolved, conditionalAgents, `playbook ${name} conditional contract`));
        }
      }
      const nonInterview = playbook.workflow.non_interview_contract;
      if (nonInterview !== undefined) {
        if (!nonInterview || typeof nonInterview !== "object" || Array.isArray(nonInterview)) {
          errors.push(`playbook ${name}: workflow.non_interview_contract must be an object`);
        } else {
          const nonInterviewAgents = nonInterview.agents === undefined ? playbook.agents : nonInterview.agents;
          if (!Array.isArray(nonInterviewAgents)) errors.push(`playbook ${name}: workflow.non_interview_contract.agents must be an array`);
          const {
            conditional_contract: _conditional,
            non_interview_contract: _nested,
            ...baseWorkflow
          } = playbook.workflow;
          const resolved = {
            ...baseWorkflow,
            ...Object.fromEntries(["phases", "gates", "agent_contracts", "output", "validation", "recovery", "requirements"]
              .filter((field) => nonInterview[field] !== undefined)
              .map((field) => [field, nonInterview[field]])),
          };
          if (!Array.isArray(resolved.phases) || resolved.phases.length === 0) {
            errors.push(`playbook ${name}: workflow.non_interview_contract.phases must resolve to a non-empty array`);
          }
          for (const field of ["output", "validation", "recovery"]) {
            if (typeof resolved[field] !== "string" || !resolved[field]) {
              errors.push(`playbook ${name}: workflow.non_interview_contract.${field} must resolve to a non-empty string`);
            }
          }
          errors.push(...validateSkillFlow(nonInterview.skill_flow, `playbook ${name} non-interview contract`, knownBranches));
          if (Array.isArray(nonInterview.skill_flow?.steps) &&
              nonInterview.skill_flow.steps.some((step) => step?.capability === "plan interview")) {
            errors.push(`playbook ${name}: workflow.non_interview_contract.skill_flow must not contain plan interview`);
          }
          errors.push(...validateWorkflowGates(resolved, `playbook ${name} non-interview contract`));
          errors.push(...validateAgentContracts(resolved, nonInterviewAgents, `playbook ${name} non-interview contract`));
        }
      }
    }
    errors.push(...validateSkillFlow(playbook.skill_flow, `playbook ${name}`, knownBranches));
  }
  return errors;
}

function branchesFor(task, forced = []) {
  const branches = new Set(forced);
  const text = (task || "").toLowerCase();
  if (/\b(ui|pages?|components?|landing|frontend|interfaces?|buttons?|forms?|screens?)\b/.test(text)) branches.add("ui");
  if (/\b(react|hook|jsx|component)\b/.test(text)) branches.add("react");
  if (/\b(security|auth(?:enticated|entication|orization)?|privacy|permission|secret|credential|no[- ]spend|token spend|billing|kie|generation)\b/.test(text)) {
    branches.add("security");
  }
  if (/\b(research|evidence|primary sources?|compare|evaluate)\b/.test(text)) branches.add("research");
  if (/\b(multi[- ]session|spec(?:ification)?|tickets?|roadmap|large feature|large project)\b/.test(text)) {
    branches.add("multi-session");
  }
  // The task text alone turns on `ui`. A playbook listing frontend agents is
  // not evidence that this task touches a UI surface.
  return branches;
}

const STOP_WORDS = new Set(["and", "the", "for", "with", "from", "into", "before", "after", "when", "this", "that", "task", "skill", "use", "apply"]);

function stem(word) {
  // Light suffix stripping so morphological variants of the same capability
  // word match whatever the local install calls it (copywriting/copywriter,
  // testing/tests). Only strip when a solid stem remains.
  const stripped = word.replace(/(?:ing|ers|ies|es|ed|er|s)$/, "");
  return stripped.length >= 3 ? stripped : word;
}

function words(value) {
  return new Set(String(value || "").toLowerCase().replaceAll("-", " ").match(/[a-z0-9]{3,}/g)?.filter((word) => !STOP_WORDS.has(word)).map(stem) || []);
}

// Regexes and alternation strings are cached per name set because
// findCapabilityGaps rebuilds a flow per playbook.
const alternativesCache = new Map();
function skillNameAlternatives(names) {
  const key = names.join("\n");
  let alternatives = alternativesCache.get(key);
  if (alternatives === undefined) {
    // Longest cue first so "clarity checkpoint" is consumed before a
    // shorter "checkpoint" cue can match inside it.
    alternatives = [...new Set(names.map((name) => normalizedCue(name)).filter(Boolean))]
      .sort((a, b) => b.length - a.length)
      .map((cue) => cue.replaceAll(" ", "\\s+")).join("|");
    if (alternativesCache.size >= 64) alternativesCache.clear();
    alternativesCache.set(key, alternatives);
  }
  return alternatives;
}

const alternationCache = new Map();
function skillAlternation(alternatives) {
  let regex = alternationCache.get(alternatives);
  if (!regex) {
    regex = new RegExp(`\\b(?:${alternatives})\\b`, "g");
    if (alternationCache.size >= 64) alternationCache.clear();
    alternationCache.set(alternatives, regex);
  }
  return regex;
}

// A mention preceded by one of these verbs is an explicit skill invocation.
const INVOKED_SKILL_PREFIX = /\b(?:use|using|apply|run|invoke|follow)(?:\s+(?:the|skill))*\s+$/;

// Broader negation vocabulary than router.js NEGATED_ROUTING_PREFIX (which
// must stay narrow because it also strips action clauses from routing text).
// Safe here: a skill strip only ever matches directly before a skill name.
const NEGATED_SKILL_REQUEST_PREFIX =
  `(?:(?:(?:i\\s+)?(?:cannot|can\\s+not|can[' ]?t|won[' ]?t|wont|will\\s+not|neither)\\s+` +
  `(?:want\\s+(?:(?:you\\s+)?to\\s+)?)?(?:be\\s+)?|` +
  `instead\\s+of|rather\\s+than|in\\s+place\\s+of)(?:\\s+using\\s+|\\s+)?` +
  `(?:you\\s+)?(?:(?:use|using|run|invoke|apply|start)\\s+)?(?:(?:an?|the)\\s+)?)`;

const negatedSkillListCache = new Map();
function negatedSkillList(alternatives) {
  let regex = negatedSkillListCache.get(alternatives);
  if (!regex) {
    regex = new RegExp(
      `\\b(?:${NEGATED_ROUTING_PREFIX}|${NEGATED_SKILL_REQUEST_PREFIX})` +
      `(?:(?:use|using|run|invoke|apply|start)\\s+)?(?:${alternatives})\\b(?:(?:\\s+(?:(?:and|or|nor)\\s+)?|\\s*,\\s*(?:(?:and|or|nor)\\s+)?)(?:${alternatives})\\b)*`, "g");
    if (negatedSkillListCache.size >= 64) negatedSkillListCache.clear();
    negatedSkillListCache.set(alternatives, regex);
  }
  return regex;
}

function affirmativeSkillRequests(task, names) {
  task = String(task || "").replace(/(^|\s)[/$]([a-z0-9][a-z0-9:-]*)/gi, "$1use $2");
  const alternatives = skillNameAlternatives(names);
  if (!alternatives) return normalizedCue(task);
  return normalizedCue(task).replace(negatedSkillList(alternatives), " ");
}

// Mentions that a negation removed yet still clearly referenced the skill:
// the strip span must end at a hard boundary (end of task, punctuation, or a
// connector), so prose that merely continues after the name ("avoid test
// flakiness") keeps the skill available for capability routing. Unlike
// normalizedCue, this text keeps punctuation so boundaries stay visible.
function negatedSkillReferences(task, names) {
  const alternatives = skillNameAlternatives(names);
  if (!alternatives) return new Set();
  const text = String(task || "").toLowerCase()
    .replace(/[^a-z0-9,.;!?—–\s]+/g, " ").replace(/\s+/g, " ").trim();
  const spans = [...text.matchAll(negatedSkillList(alternatives))]
    .map((match) => [match.index, match.index + match[0].length]);
  if (!spans.length) return new Set();
  const byCue = new Map(names.map((name) => [normalizedCue(name), name]));
  const references = new Set();
  for (const match of text.matchAll(skillAlternation(alternatives))) {
    const name = byCue.get(normalizedCue(match[0]));
    if (!name) continue;
    const end = match.index + match[0].length;
    if (!spans.some(([from, to]) => from <= match.index && end <= to)) continue;
    // A verb-invoked mention is a reference wherever it ends; a bare mention
    // must run into a hard boundary to count ("avoid test flakiness" does not).
    if (!INVOKED_SKILL_PREFIX.test(text.slice(0, match.index))) {
      const after = text.slice(end);
      if (after && !/^(?:\s*[,.;!?—–]|\s*(?:and|or|nor|but|then|instead|just)\b)/.test(after)) continue;
    }
    references.add(name);
  }
  return references;
}

function namedSkillRequests(task, names) {
  // Consume the longest name first so "clarity-checkpoint" does not also
  // request an unrelated installed skill named "checkpoint".
  const byCue = new Map(names.map((name) => [normalizedCue(name), name]));
  const alternatives = skillNameAlternatives(names);
  const requests = new Map();
  const text = normalizedCue(task);
  let previousEnd;
  if (alternatives) {
    for (const match of text.matchAll(skillAlternation(alternatives))) {
      const prefix = text.slice(0, match.index);
      const invoked = INVOKED_SKILL_PREFIX.test(prefix);
      // A comma between mentions keeps the list ("use clarity-checkpoint,
      // then unslop"); only connectors and the optional "the skill" may appear.
      const continued = previousEnd !== undefined &&
        /^\s*,?\s*(?:(?:the\s+)?skill\s+)*(?:(?:and|then|also|or|plus)\s*,?\s*(?:(?:the\s+)?skill\s+)*)*$/.test(text.slice(previousEnd, match.index));
      if (!invoked && !continued) continue;
      const name = byCue.get(normalizedCue(match[0]));
      if (!requests.has(name)) requests.set(name, match.index);
      previousEnd = match.index + match[0].length;
    }
  }
  return requests;
}

function declaredCapabilities(item) {
  return Array.isArray(item?.capabilities)
    ? item.capabilities
    : String(item?.capabilities || "").split(",").map((value) => value.trim()).filter(Boolean);
}

function normalizedCue(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function cueRequests(taskCue, skillName) {
  const skillCue = normalizedCue(skillName);
  return !!skillCue && (` ${taskCue} `).includes(` ${skillCue} `);
}

function explicitlyRequests(task, skillName) {
  return cueRequests(normalizedCue(task), skillName);
}

// One message for both requested-skill paths (model steps and prose passes):
// say which repair applies instead of conflating profile exclusion with
// incomplete installation.
function requestedSkillGapQuestion(name, item, excluded) {
  const missing = `missing required files: ${missingSkillFiles(item).join(", ") || "undeclared required resources"}`;
  if (!excluded) {
    return `${name} was requested but is incomplete (${missing}). Repair or reinstall the skill before continuing.`;
  }
  const alsoIncomplete = skillIsIncomplete(item) ? ` It is also incomplete (${missing}).` : "";
  return `${name} was requested but the capability profile excludes it.${alsoIncomplete} Enable the skill in the profile before continuing.`;
}

// A human-only skill may be a small router whose sole model-invoked reference
// is the actual engine (for example, a human command that says to run a model
// interview skill). Carry the router's declared capability to that one engine
// so generic requests can select the executable skill without making the
// human-facing description an autonomous routing signal. Multiple references
// stay explicit because DIRF cannot safely guess which one owns the capability.
function withRouterCapabilities(skillIndex) {
  const expanded = Object.fromEntries(Object.entries(skillIndex || {}).map(([name, item]) => [name, { ...item }]));
  for (const router of Object.values(skillIndex || {})) {
    if (router.invocation !== "user") continue;
    const references = (router.references || []).filter((name) => expanded[name] && expanded[name].invocation !== "user");
    if (references.length !== 1) continue;
    const targetName = references[0];
    const target = expanded[targetName];
    if (!target) continue;
    const inherited = declaredCapabilities(router);
    if (!inherited.length) continue;
    expanded[targetName] = {
      ...target,
      capabilities: [...new Set([...declaredCapabilities(target), ...inherited])],
    };
  }
  return expanded;
}

// A named router's engine is normally the reference that claims the capability.
// Skills rarely declare capabilities, and their prose changes between releases,
// so also accept the one reference left once every other one declares some
// different capability, when it also shares a name word with the router
// (grill-with-docs, grilling). Anything else stays a gap: DIRF cannot safely
// guess.
function routerEngine(requirement, selection, context, routerName, referencedIndex) {
  const engine = selectCapability(requirement, selection, context, referencedIndex, { byOverlap: true });
  if (engine) return engine;
  const undeclared = Object.entries(referencedIndex).filter(([, item]) => !declaredCapabilities(item).length);
  if (undeclared.length !== 1) return null;
  const [name, item] = undeclared[0];
  const routerWords = words(routerName);
  if (![...words(name)].some((word) => routerWords.has(word))) return null;
  return selectCapability(requirement, selection, context,
    { [name]: { ...item, capabilities: [requirement.capability] } });
}

function explicitHumanRouter(requirement, task, skillIndex) {
  return Object.entries(skillIndex || {})
    .filter(([name, item]) => item.invocation === "user" && explicitlyRequests(task, name))
    .filter(([, item]) => declaredCapabilities(item).includes(requirement.capability))
    .sort(([a], [b]) => a.localeCompare(b))[0] || null;
}

function fallbackRouterStep(requirement, [name, router]) {
  return {
    stage: requirement.stage,
    capability: requirement.capability || requirement.stage,
    skill: name,
    type: router.type || "skill",
    reason: requirement.reason,
    output: "the user's explicit interview checkpoint is preserved",
    status: "fallback",
    provider: router.provider || "dirf",
    path: router.path,
    invocation: "user",
    human_checkpoint: true,
    references: router.uses || [],
    selection_reason: `bundled fallback for the explicitly requested ${name} — not in the local install`,
    rejected_candidates: [],
  };
}

// Returns the dependency steps and the names that cannot be resolved. A
// dependency whose capability the playbook already requires runs there instead.
function fallbackRouterDependencies(requirement, requirements, [routerName, router], engineName, installed, fallbacks) {
  const usable = (item) => item && item.invocation !== "user" && !skillIsIncomplete(item);
  const steps = [];
  const missing = [];
  for (const name of (router.uses || []).filter((unit) => unit !== engineName)) {
    // An installed copy stays authoritative over the kit's own.
    const local = usable(installed[name]);
    const dependency = local ? installed[name] : fallbacks[name];
    if (!usable(dependency)) {
      missing.push(name);
      continue;
    }
    const capability = declaredCapabilities(dependency)[0] || name;
    if (requirements.some((other) => other !== requirement && other.capability === capability)) continue;
    steps.push({
      stage: requirement.stage,
      capability,
      skill: name,
      type: dependency.type || "skill",
      reason: `Run the dependency declared by ${routerName}.`,
      output: `the ${name} dependency required by ${routerName} is completed`,
      status: local ? "installed" : "fallback",
      provider: dependency.provider || "project",
      path: dependency.path,
      ...(dependency.disclosures?.length ? { disclosures: dependency.disclosures } : {}),
      selection_reason: `dependency declared by explicitly requested ${routerName}`,
      rejected_candidates: [],
    });
  }
  return { steps, missing };
}

function overlapMatches(name, item, capabilityWords, overlap) {
  // Multi-word capabilities refuse incidental one-word overlap. A single-word
  // capability must anchor in the skill's identity (name, category, tags),
  // not a passing mention in its description.
  const identity = words([name, item.category, ...(item.tags || [])].join(" "));
  const required = Math.max(Math.min(2, capabilityWords.size), Math.ceil(capabilityWords.size / 2));
  const anchored = capabilityWords.size > 1 || [...capabilityWords].some((word) => identity.has(word));
  return overlap >= required && anchored;
}

function selectCapability(requirement, selection, context, skillIndex, { byOverlap = false } = {}) {
  const capabilityWords = words(requirement.capability);
  // User-invoked skills (`disable-model-invocation`) are human-only: their
  // descriptions are written for a person, not for routing, so scoring them
  // misroutes. They stay indexed and visible in `skills scan`, but are not
  // candidates for autonomous selection.
  const entries = Object.entries(skillIndex);
  const pool = entries.filter(([, item]) => item.invocation !== "user" && !skillIsIncomplete(item));
  const ranked = pool.map(([name, item]) => {
    const candidate = words([name, item.description, item.summary, item.category, ...(item.applies_to || []), ...(item.tags || [])].join(" "));
    const declared = declaredCapabilities(item);
    const normalizedName = name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const normalizedCapability = requirement.capability.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const directMatch = declared.includes(requirement.capability) || normalizedName === normalizedCapability;
    const overlap = [...capabilityWords].filter((word) => candidate.has(word)).length;
    // Only a declared capability or an exact name binds. Word overlap with a
    // description bound skills that never claimed the step (a benchmark skill
    // on a landing page), so it only breaks ties between direct matches.
    // Exception: picking the engine among the references of a router the user
    // named, where the candidates are already the router's own dependencies.
    if (!directMatch && !(byOverlap && overlapMatches(name, item, capabilityWords, overlap))) {
      return { name, item, score: 0 };
    }
    const score = (declared.includes(requirement.capability) ? 100 : normalizedName === normalizedCapability ? 50 : 0) + overlap * 5;
    return { name, item, score };
  }).filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || String(a.item.path).localeCompare(String(b.item.path)));
  const chosen = ranked[0];
  if (!chosen) return null;
  return {
    stage: requirement.stage,
    capability: requirement.capability || requirement.stage,
    skill: chosen.name,
    type: chosen.item.type || "skill",
    reason: requirement.reason,
    ...(requirement.output ? { output: requirement.output } : {}),
    status: "installed",
    provider: chosen.item.provider || "project",
    path: chosen.item.path,
    ...(chosen.item.disclosures?.length ? { disclosures: chosen.item.disclosures } : {}),
    selection_reason: `best installed match (${chosen.score}) for ${requirement.capability || requirement.stage}`,
    rejected_candidates: ranked.slice(1, 4).map(({ name, score }) => ({ name, score })),
  };
}

function scopedSkillIndex(index, allowedSkills) {
  if (!Array.isArray(allowedSkills)) return index;
  const allowed = new Set(allowedSkills);
  return Object.fromEntries(Object.entries(index || {}).filter(([name]) => allowed.has(name)));
}

// `precomputed` lets buildFlow share its normalized task text and router
// routing text across the scoped and bundled calls instead of re-deriving them.
function withoutNegatedSkills(task, skillIndex, precomputed = {}) {
  const entries = Object.entries(skillIndex || {});
  const taskCue = precomputed.taskCue ?? normalizedCue(task);
  const affirmativeTask = precomputed.affirmativeRouting ?? affirmativeRoutingText(task);
  const affirmativeRequests = affirmativeSkillRequests(affirmativeTask, entries.map(([name]) => name));
  const humanRouters = entries.filter(([, item]) => item.invocation === "user");
  const affirmedRouters = new Set(humanRouters
    .filter(([name]) => cueRequests(affirmativeRequests, name))
    .map(([name]) => name));
  const broadInterviewNegation = negatesInterviewCapability(task);
  const blockedRouters = new Set(humanRouters
    .filter(([name, item]) =>
      (cueRequests(taskCue, name) && !affirmedRouters.has(name)) ||
      (broadInterviewNegation && declaredCapabilities(item).includes("plan interview")))
    .map(([name]) => name));
  const preservedReferences = new Set(humanRouters
    .filter(([name]) => affirmedRouters.has(name))
    .flatMap(([, item]) => item.references || []));
  const negatedReferences = negatedSkillReferences(task, entries.map(([name]) => name));
  const blocked = new Set([...blockedRouters, ...entries
    .filter(([name]) => negatedReferences.has(name) && !cueRequests(affirmativeRequests, name))
    .map(([name]) => name)]);
  if (blockedRouters.size) {
    for (const [name] of humanRouters) {
      if (!affirmedRouters.has(name)) blocked.add(name);
    }
  }
  for (const [name, item] of humanRouters) {
    // Only a router that claims a capability owns its engine. A skill named
    // after an ordinary verb ("do not implement") must not take shared skills
    // such as code-review out of the task.
    if (!blockedRouters.has(name) || !declaredCapabilities(item).length) continue;
    for (const reference of item.references || []) {
      if (!preservedReferences.has(reference)) blocked.add(reference);
    }
  }
  if (broadInterviewNegation) {
    for (const [name, item] of entries) {
      if (declaredCapabilities(item).includes("plan interview") && !affirmedRouters.has(name)) blocked.add(name);
    }
  }
  return Object.fromEntries(entries.filter(([name]) => !blocked.has(name)));
}

export function buildFlow(selection, context = {}, skillIndex = {}) {
  // Refusing "grill me with docs" refuses both interviews it names, so the
  // negation check sees both. "grill me" asked for elsewhere stays affirmed.
  const negationTask = canonicalInterviewRequest(context.task, "grill me grill with docs");
  const negation = { taskCue: normalizedCue(negationTask), affirmativeRouting: affirmativeRoutingText(negationTask) };
  context = { ...context, task: canonicalInterviewRequest(context.task) };
  const flow = selection?.skill_flow;
  if (!flow?.steps) throw new Error(`playbook ${selection?.playbook || "?"}: missing skill_flow`);

  // suppressExplicitRequests: registry scans feed playbook *descriptions* in
  // as the task; description prose like "use X" is not a user request.
  const explicitRequests = context.suppressExplicitRequests !== true;
  const affirmativeTask = affirmativeRoutingText(context.task);
  const requestedTask = explicitRequests ? affirmativeSkillRequests(affirmativeTask, Object.keys(skillIndex)) : "";
  const namedRequests = explicitRequests ? namedSkillRequests(requestedTask, Object.keys(skillIndex)) : new Map();
  const branches = branchesFor(affirmativeTask, context.branches);
  const requirements = flow.steps
    .filter((step) => !step.branch || branches.has(step.branch))
    .map(({ branch: _branch, skill: _legacySkill, ...step }) => ({ ...step, capability: step.capability || step.stage }));
  const steps = [];
  const gaps = [];
  const unbound = [];
  const scoped = scopedSkillIndex(skillIndex, context.allowedSkills);
  const installed = withRouterCapabilities(
    withoutNegatedSkills(negationTask, scoped, negation));
  const explicitlyIncomplete = Object.entries(installed)
    .filter(([name, item]) => skillIsIncomplete(item) && namedRequests.has(name))
    .sort(([a], [b]) => a.localeCompare(b));
  if (explicitlyIncomplete.length) {
    const firstRequirement = requirements[0] || { stage: "route", capability: "skill readiness", reason: "Use the explicitly requested skill." };
    return {
      playbook: selection.playbook,
      label: flow.label,
      steps: [],
      gaps: explicitlyIncomplete.map(([name, incomplete]) => ({
        stage: firstRequirement.stage,
        capability: firstRequirement.capability,
        code: "incomplete_skill",
        blocking: true,
        question: `${name} was explicitly requested but is incomplete. Missing required files: ${missingSkillFiles(incomplete).join(", ") || "undeclared required resources"}. Repair or reinstall the skill before continuing.`,
        reason: firstRequirement.reason,
        requires_approval: true,
        trusted_candidates: [],
      })),
      branches: [...branches],
    };
  }
  // The kit ships zero installed skills; its bundled skills/ folder is a
  // fallback consulted ONLY when the local install has nothing for a
  // capability, and the step is labeled so — never passed off as installed.
  let bundled;
  let unscopedBundled;
  const getBundled = () => (unscopedBundled ??= context.bundledIndex || bundledSkills());
  for (const requirement of requirements) {
    if (negatesInterviewCapability(context.task) && requirement.capability === "plan interview") {
      gaps.push({
        stage: requirement.stage,
        capability: requirement.capability,
        code: "negated_capability",
        question: "The task explicitly excludes an interview, so DIRF left the plan-interview capability unassigned.",
        reason: requirement.reason,
        requires_approval: false,
        trusted_candidates: [],
      });
      continue;
    }
    const explicit = explicitHumanRouter(requirement, affirmativeTask, installed);
    if (explicit) {
      const [routerName, router] = explicit;
      const declaredReferences = router.references || [];
      const references = declaredReferences.filter((name) => installed[name] && installed[name].invocation !== "user" && !skillIsIncomplete(installed[name]));
      const invalidReferences = declaredReferences.filter((name) => !installed[name] || installed[name].invocation === "user" || skillIsIncomplete(installed[name]));
      steps.push({
        stage: requirement.stage,
        capability: requirement.capability || requirement.stage,
        skill: routerName,
        type: router.type || "skill",
        reason: requirement.reason,
        output: "the user's explicit interview checkpoint is preserved",
        status: "installed",
        provider: router.provider || "project",
        path: router.path,
        invocation: "user",
        human_checkpoint: true,
        references: declaredReferences,
        selection_reason: `explicitly requested human-invoked skill for ${requirement.capability || requirement.stage}`,
        rejected_candidates: [],
      });
      if (invalidReferences.length) {
        gaps.push({
          stage: requirement.stage,
          capability: requirement.capability,
          code: "invalid_router_reference",
          blocking: true,
          question: `${routerName} references unavailable, human-only, or incomplete dependencies: ${invalidReferences.map((name) => {
            const dependency = installed[name];
            return skillIsIncomplete(dependency)
              ? `${name} (missing: ${missingSkillFiles(dependency).join(", ") || "unknown"})`
              : name;
          }).join("; ")}. Install or repair every referenced model-invoked dependency before continuing.`,
          reason: requirement.reason,
          requires_approval: true,
          trusted_candidates: [],
        });
        continue;
      }
      const referencedIndex = Object.fromEntries(references.map((name) => [name, installed[name]]));
      const engine = routerEngine(requirement, selection, context, routerName, referencedIndex);
      if (engine) {
        steps.push({
          ...engine,
          reason: `Run the model-invoked engine referenced by ${routerName}.`,
          selection_reason: `model-invoked engine referenced by explicit human router ${routerName}`,
        });
        for (const dependencyName of references.filter((name) => name !== engine.skill)) {
          const dependency = installed[dependencyName];
          const dependencyCapabilities = declaredCapabilities(dependency);
          steps.push({
            stage: requirement.stage,
            capability: dependencyCapabilities[0] || dependencyName,
            skill: dependencyName,
            type: dependency.type || "skill",
            reason: `Run the model-invoked dependency referenced by ${routerName}.`,
            output: `the ${dependencyName} dependency required by ${routerName} is completed`,
            status: "installed",
            provider: dependency.provider || "project",
            path: dependency.path,
            ...(dependency.disclosures?.length ? { disclosures: dependency.disclosures } : {}),
            selection_reason: `model-invoked dependency referenced by explicit human router ${routerName}`,
            rejected_candidates: [],
          });
        }
      } else {
        gaps.push({
          stage: requirement.stage,
          capability: requirement.capability,
          code: "invalid_router_reference",
          blocking: true,
          question: `${routerName} is human-invoked but none of its installed model-invoked references covers ${requirement.capability}. Install or repair its engine reference before continuing.`,
          reason: requirement.reason,
          requires_approval: true,
          trusted_candidates: [],
        });
      }
      continue;
    }
    const getFallbacks = () => (bundled ??= withoutNegatedSkills(negationTask,
      scopedSkillIndex(getBundled(), context.allowedSkills), negation));
    const selected = selectCapability(requirement, selection, context, installed);
    const fallback = selected ? null : selectCapability(requirement, selection, context, getFallbacks());
    // The user named a router that only the kit provides. Keep its checkpoint
    // and dependencies around the engine, or the request silently shrinks to a
    // plain interview.
    const engine = selected || fallback;
    const requestedFallback = engine && explicitRequests
      ? explicitHumanRouter(requirement, affirmativeTask, getFallbacks()) : null;
    const fallbackRouter = requestedFallback && !Object.hasOwn(skillIndex, requestedFallback[0]) ? requestedFallback : null;
    if (fallbackRouter) steps.push(fallbackRouterStep(requirement, fallbackRouter));
    if (selected) steps.push(selected);
    else if (fallback) steps.push({
      ...fallback,
      status: "fallback",
      selection_reason: `bundled fallback for ${requirement.capability || requirement.stage} — no matching skill in the local install`,
    });
    else {
      // No skill covers the step: the agent does it from the workflow text.
      // Ask only when a trusted source offers the capability; otherwise just
      // record it so `dirf setup` can report the gap.
      const trusted = (context.trustedSources || []).filter((source) =>
        (source.capabilities || []).includes(requirement.capability));
      if (!trusted.length) unbound.push({ stage: requirement.stage, capability: requirement.capability, reason: requirement.reason });
      else gaps.push({
        stage: requirement.stage,
        capability: requirement.capability,
        question: `No installed skill covers ${requirement.capability}. A trusted source offers it. Would you like DIRF to suggest it?`,
        reason: requirement.reason,
        requires_approval: true,
        trusted_candidates: trusted,
      });
    }
    if (fallbackRouter) {
      const dependencies = fallbackRouterDependencies(
        requirement, requirements, fallbackRouter, engine.skill, installed, getFallbacks());
      steps.push(...dependencies.steps);
      if (dependencies.missing.length) gaps.push({
        stage: requirement.stage,
        capability: requirement.capability,
        code: "invalid_router_reference",
        blocking: true,
        question: `${fallbackRouter[0]} needs ${dependencies.missing.join(", ")}, which this task or its capability profile excludes. Allow it, or ask for a plain interview instead.`,
        reason: requirement.reason,
        requires_approval: true,
        trusted_candidates: [],
      });
    }
  }

  // Explicit final prose work may not be part of the selected playbook.
  // Resolve by declared capability, keeping installed definitions authoritative.
  const proseCapabilities = new Set(["prose editing", "plain-language repair", "controlled language"]);
  const requestedSteps = [];
  const requestedSkills = Object.entries(skillIndex)
    .filter(([name, item]) => item.invocation !== "user" && namedRequests.has(name))
    .sort(([a], [b]) => namedRequests.get(a) - namedRequests.get(b) || a.localeCompare(b));
  for (const [name, item] of requestedSkills) {
    if (steps.some((step) => step.skill === name) ||
        declaredCapabilities(item).some((capability) => proseCapabilities.has(capability))) continue;
    const capability = declaredCapabilities(item)[0] || "explicit skill";
    if (!installed[name]) {
      // Exclusion is the only way here: an incomplete requested skill already
      // returned earlier with the precise incomplete_skill gap.
      gaps.push({ stage: "requested", capability, code: "unavailable_requested_skill", blocking: true,
        question: requestedSkillGapQuestion(name, item, true),
        reason: "Preserve explicitly requested skill work.", requires_approval: true, trusted_candidates: [] });
      continue;
    }
    requestedSteps.push({ stage: "requested", capability, skill: name, type: item.type || "skill",
      reason: "Apply the explicitly requested skill as part of this task.",
      status: "installed", provider: item.provider || "project", path: item.path,
      ...(item.disclosures?.length ? { disclosures: item.disclosures } : {}),
      selection_reason: "explicitly requested installed model skill", rejected_candidates: [] });
  }
  steps.unshift(...requestedSteps);
  const proseIndex = Object.fromEntries(Object.entries({ ...getBundled(), ...skillIndex })
    .map(([name, item]) => [name, {
      ...item,
      // Same-name bundled metadata supplies vocabulary for older host skills;
      // the installed path, invocation policy, and readiness remain authoritative.
      capabilities: item.capabilities ?? getBundled()[name]?.capabilities,
    }]));
  const proseEntries = Object.entries(proseIndex).filter(([, item]) =>
    declaredCapabilities(item).some((capability) => proseCapabilities.has(capability)));
  // Remove the whole excluded skill list, while retaining a later affirmative
  // request such as "skip wait-what and unslop, then use unslop".
  const proseTask = explicitRequests
    ? affirmativeSkillRequests(affirmativeTask, [...Object.keys(skillIndex), ...proseEntries.map(([name]) => name)])
    : "";
  const requestedProse = explicitRequests ? proseEntries
    .filter(([name]) => explicitlyRequests(proseTask, name))
    .sort(([a], [b]) => proseTask.indexOf(normalizedCue(a)) - proseTask.indexOf(normalizedCue(b))) : [];
  for (const [name, item] of requestedProse) {
    if (steps.some((step) => step.skill === name) && item.references?.length) continue;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].skill === name) steps.splice(i, 1);
    }
    const capability = declaredCapabilities(item).find((value) => proseCapabilities.has(value));
    if ((Array.isArray(context.allowedSkills) && !context.allowedSkills.includes(name)) || skillIsIncomplete(item)) {
      gaps.push({ stage: "prose", capability, code: "unavailable_requested_skill", blocking: true,
        question: requestedSkillGapQuestion(name, item,
          Array.isArray(context.allowedSkills) && !context.allowedSkills.includes(name)),
        reason: "Preserve explicitly requested prose work.", requires_approval: true, trusted_candidates: [] });
      continue;
    }
    // Dependency-bearing human routers need the existing engine-resolution
    // path, rather than being treated as standalone prose instructions.
    if (item.references?.length) {
      gaps.push({ stage: "prose", capability, code: "unresolved_requested_router", blocking: true,
        question: `${name} declares dependencies outside this flow. Include its capability in the workflow before continuing.`,
        reason: "Do not run only part of a requested router.", requires_approval: false, trusted_candidates: [] });
      continue;
    }
    steps.push({ stage: "prose", capability, skill: name, type: item.type || "skill",
      reason: "Apply the explicitly requested prose pass to the final human-facing output.",
      output: "clear prose that preserves the evidence and intended meaning",
      status: skillIndex[name] ? "installed" : "fallback", provider: item.provider || "bundled",
      path: item.path, ...(item.invocation === "user" ? { invocation: "user", human_checkpoint: true } : {}),
      selection_reason: "explicitly requested prose capability", rejected_candidates: [] });
  }

  return {
    playbook: selection.playbook,
    label: flow.label,
    steps,
    gaps,
    ...(unbound.length ? { unbound } : {}),
    branches: [...branches],
  };
}

export function findCapabilityGaps(playbooks, skillIndex, context = {}) {
  const gaps = new Map();
  for (const [name, playbook] of Object.entries(playbooks || {})) {
    // A playbook description is static prose, not a user request: suppress
    // explicit-request plumbing so "use X" in a description cannot fabricate
    // blocking requested-skill gaps.
    const flow = buildFlow({ playbook: name, agents: playbook.agents, skill_flow: playbook.skill_flow },
      { ...context, task: playbook.description, suppressExplicitRequests: true }, skillIndex);
    for (const gap of [...flow.gaps, ...(flow.unbound || [])]) gaps.set(gap.capability, gap);
  }
  return [...gaps.values()].sort((a, b) => a.capability.localeCompare(b.capability));
}
