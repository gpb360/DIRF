#!/usr/bin/env node
// DIRF — Do It Right First. Unified CLI. Node built-ins only.
//
//   dirf setup [path] [--reserve-percent N]              configure a target repository
//   dirf build  <name> "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST] [--open] [--no-focused-output] [--playbooks DIR]
//   dirf plan   <name> "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST] [--research] [--playbooks DIR]  lifecycle planning attempt
//   dirf create <name> "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST] [--playbooks DIR]  route -> attempt workflow JSON only
//   dirf learn [URL|FILE|TEXT] [--path DIR] [--profile FILE] [--file FILE] create a read-only learning review
//   dirf render <name-or-id> [--path DIR] [--open|--kickoff]  render the latest matching attempt
//   dirf list [--path DIR]                               list saved attempts
//   dirf status [--path DIR] [--json]                    show project and repository state
//   dirf resume <name-or-id> [--path DIR] [--json|--full] claim task and show its next action
//   dirf host setup [--settings FILE] [--skill-dir DIR] [--guard]  one-time host bootstrap: SessionStart + SubagentStart hooks, opt-in edit guard, global dirf skill
//   dirf state active [--path DIR] [--json|--hook] [--unresolved-work-cursor TOKEN]
//   dirf validate                                        validate registries + workflows
//   dirf skills scan [--path DIR] [--skills-scope all]                 scan host, print installed skills + resolved refs
//   dirf review trigger|verify-update ...                 hand off findings to a same-PR fixer
//   dirf validate|graph|run|render <folder>               operate an Eve-style folder DAG
import { writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { collectSources, mutationDigest, runEvidenceMutation } from "./evidence-mutate.js";
import { basename, dirname, join, isAbsolute, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { ROOT, REGISTRY, SKILLS, PLAYBOOKS, PLAYBOOK_DIR, fileHash, folderHash, loadJson } from "./paths.js";
import { collectRoutingFacts, loadPlaybooks, recommend } from "./router.js";
import { detectWorktreeTool } from "./worktree-tool.js";
import { applyJanitor, formatBinReport, formatJanitorReport, formatPurgeReport, listBin, planJanitor, purgeBin, restoreFromBin } from "./worktree-janitor.js";
import { bundledSkills, detectHarnesses, discover, discoverAgents, enrichDiscovered, lintSkillMetadata, loadRegistry, loadTrustedSources, missingSkillFiles, providerForPath, resolveAgentSkills, detectSkillHost, skillClashes, skillIsIncomplete, tokenBudget } from "./skills.js";
import { FOCUSED_OUTPUT_RULES, buildInstructions, buildHtml, kickoffPrompt } from "./renderer.js";
import { main as validateMain, validateSnapshot } from "./validate.js";
import { inspect, detectStackProfile } from "./inspect.js";
import { installationDiagnostics } from "./doctor.js";
import { buildFlow, findCapabilityGaps, reconcile } from "./flow.js";
import { graphLines, renderFolderHtml, resolveGraph } from "./folders.js";
import { createAttempt, findAttempt, listAttempts, loadProjectConfig, projectRoot, repositoryIdentity, setupProject } from "./project.js";
import { resolveReviewProject, recordReviewRound, recordedReviewEntries, resetReviewRounds, assertReviewRoundRecorded, resolveProject, resolveProjectReference, listProjects, registerProject, linkCheckout, readHandoff, writeHandoff, listAttempts as listAttemptsState, getAttempt as getAttemptState, storeHome, storeProjectDir, importHandoff, migrateCleanup, appendObservation, listObservations, promoteObservation, startTrackingAttempt, updateAttemptLifecycle, attemptPhases, attemptContextState, attemptContextStates, projectHandoffContextState, attemptGateState, checkoutOwners, pendingGates, gateIsPending, recordedEvidence, autoAdvance, readSettings, writeSettings, linkAttemptWorktree, claimAttemptCheckout, inspectProjectWorktrees, archiveWorktree, remindArchivedWorktree, removeArchivedWorktree, portfolioSnapshot, setProjectStatus, attemptNextAction, projectWorkSnapshot, observeAttempt, bindExecutionAuthority, syncAttemptFromHandoff, recordProgress, listAttemptArtifacts, recordAttemptArtifact, acceptAttemptArtifact, governingAttemptArtifact, readAttemptSkillBindings, writeAttemptSkillBindings, saveSharedFiles, workflowGates, gateNeedsCapture, completionRefused, handoffHasCompletionEvidence, readAttemptHandoffFile, attemptAudit, runBuiltinCheck, attemptSummary, deriveSlug, checkoutSummary, gitLocation, setAttemptScope } from "./state.js";
import { ARTIFACT_TYPES, explainGoverningArtifact } from "./artifacts.js";
import { exportGraphify, exportObsidian } from "./exports.js";
import {
  DECISION,
  DEFAULT_GOVERNED_EXECUTION_POLICY,
  appendEvidenceLedger,
  digestAction,
  evaluateGovernedAction,
  verifyEvidenceLedger,
} from "./governance.js";
import { DEFAULT_ISSUE_POLICY } from "./issue-governance.js";
import { openFile } from "./open-file.js";
import { policyFiles, policyHash } from "./policy.js";
import { buildModelAdvice, normalizeModelCatalog } from "./model-advice.js";
import { checkoutRoot as skillCheckoutRoot, materializeSkills, removeMaterializedSkills } from "./skill-materialize.js";
import { binding as skillBinding } from "./skill-bindings.js";
import { run as runReviewReport } from "../skills/code-review/scripts/review-report.mjs";
import { run as runReviewLedger } from "../skills/code-review/scripts/review-ledger.mjs";
import { LADDER_STATE_FILE, formatHostView, formatLoopReport, hostView, loopPassed, recordCommand, recordLadderResult, runReviewLadder, runShellCommand, startLadder, stepId } from "./review-loop.js";
import { bindingsFromPlan, refreshSkillBindings } from "./skill-bindings.js";
import { runSteCheck } from "./ste.js";
import { applyCleanup, boardSnapshot, cleanupPlan, formatBoard, formatCleanupPlan, unfinishedWorkNotice } from "./board.js";
import { applySync, formatSync, syncHint, syncSnapshot } from "./sync.js";
import { declaredScopePaths, scopeDecision } from "./scope.js";

const MERGED_REVIEW_NEXT = "Confirm the merged work is complete, then record completion or a new next step.";

const LIFECYCLE = {
  clarify: "Use the best installed interview capability before implementation.",
  prototype: "Prototype only when a question needs a runnable answer.",
  split: "Keep small work in one context; publish a spec and dependency-ordered tickets for multi-session work.",
  implement: "Execute one ticket per fresh context.",
  review: "Review independently against both the specification and repository standards.",
};

function planningContract(includeResearch = false) {
  const phases = [
    "resolve load-bearing decisions",
    "model domain language and durable decisions",
    ...(includeResearch ? ["research unresolved decisions against primary sources"] : []),
    "write the approved specification",
    "split the specification into dependency-ordered tickets",
    "write the execution handoff",
  ];
  const agents = [
    "workflow-orchestrator",
    "knowledge-synthesizer",
    ...(includeResearch ? ["research-analyst"] : []),
    "agent-organizer",
  ];
  const agentContracts = {
    "workflow-orchestrator": {
      phases: ["resolve load-bearing decisions", "write the execution handoff"],
      output: "accepted planning decisions and an exact execution handoff",
      verification: "every unresolved decision is explicit and the handoff names one next action",
    },
    "knowledge-synthesizer": {
      phases: ["model domain language and durable decisions", "write the approved specification"],
      output: "consistent domain language, justified durable decisions, and a build-ready specification",
      verification: "the specification traces every requirement to accepted context or recorded evidence",
    },
    "agent-organizer": {
      phases: ["split the specification into dependency-ordered tickets"],
      output: "dependency-ordered tickets with bounded ownership and verification",
      verification: "every ticket traces to the approved specification and has a checkable result",
    },
  };
  if (includeResearch) {
    agentContracts["research-analyst"] = {
      phases: ["research unresolved decisions against primary sources"],
      output: "provenance-bound evidence for the unresolved planning decisions",
      verification: "every factual recommendation cites a primary source and separates fact from inference",
    };
  }
  return { phases, agents, agentContracts };
}

function enrichAgents(agentNames) {
  // Resolve playbook agent names into full entries (file, tags, skills) from the registry.
  const registry = {};
  for (const a of loadJson(REGISTRY).agents) registry[a.name] = a;
  return agentNames.map((name) => {
    const a = registry[name];
    return a || { name, file: `agents/${name}.md`, tags: [], skills: [], missing: true };
  });
}

// Two-letter words are kept because this domain leans on them (ui, ux, ai, qa,
// db) — only genuine English filler is dropped.
const SHORT_FILLER = new Set(["a", "an", "as", "at", "by", "do", "go", "if", "in", "is", "it", "my", "no", "of", "on", "or", "so", "to", "up", "we"]);

function identityTokens(text) {
  return String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !SHORT_FILLER.has(w));
}

function castAgents(agents, hostAgents) {
  // Cast each playbook role against agents actually installed on the host —
  // same agnostic contract as skills. Exact name match wins; otherwise a host
  // agent qualifies only when EVERY token of the role's name appears in its
  // name + description (precision over recall: a wrong cast silently misroutes
  // work, while a fallback is labeled and user-confirmable). Among qualifying
  // hosts, the widest overlap with the role's tags wins; ties break by name.
  // No match -> the kit's bundled default fills the role, labeled "fallback"
  // so it is never passed off as the user's own agent.
  const hosts = Object.values(hostAgents);
  return agents.map((agent) => {
    const exact = hostAgents[agent.name];
    let matched = exact || null;
    let score = 0;
    if (!matched) {
      const nameTokens = identityTokens(agent.name);
      const tagTokens = new Set((agent.tags || []).flatMap((tag) => identityTokens(tag)));
      for (const host of hosts) {
        const hostText = new Set(identityTokens(`${host.name} ${host.description}`));
        if (!nameTokens.length || !nameTokens.every((w) => hostText.has(w))) continue;
        const overlap = nameTokens.length + [...tagTokens].filter((w) => hostText.has(w)).length;
        if (overlap > score || (overlap === score && matched && host.name < matched.name)) {
          matched = host;
          score = overlap;
        }
      }
    }
    if (matched) return {
      ...agent,
      status: "installed",
      matched: matched.name,
      matched_description: matched.description || "",
      provider: matched.provider,
      source_path: matched.path,
      selection_reason: exact ? "installed agent with the same name" : `installed agent "${matched.name}" overlaps this role (${score})`,
    };
    return {
      ...agent,
      status: "fallback",
      selection_reason: "DIRF bundled default — no matching agent installed on this host",
    };
  });
}

function buildPlan(name, task, path, reservePercent = 5, compaction = null, focusedOutput = true, routing = {}) {
  const { selection, skillFlow, discovered, hostAgents, facts, capabilityProfile, modelAdvice } = assembleTaskRouting(task, path, routing);
  const agents = castAgents(enrichAgents(selection.agents), hostAgents).map((agent) => ({
    ...agent,
    skills: resolveAgentSkills(agent.name, agent.skills, [], discovered),
  }));
  const questions = [...(selection.questions || [])];
  if (capabilityProfile?.missing.length) {
    questions.push(`Capability profile entries are not available on this host: ${capabilityProfile.missing.join(", ")}. They remain visible gaps and are not selected.`);
  }
  if (agents.length && !Object.keys(hostAgents).length) {
    questions.unshift("No installed agents were found on this host. Use DIRF's bundled default agents for this workflow, or point DIRF at your own agents folder and re-run?");
  }
  const now = new Date().toISOString();
  return {
    schema_version: 5,
    name,
    task,
    playbook: selection.playbook,
    playbook_description: selection.playbook_description,
    playbook_source: selection.playbook_source,
    playbook_source_path: selection.playbook_source_path,
    score: selection.score,
    matched_keywords: selection.matched_keywords,
    alternates: selection.alternates,
    continuation: selection.continuation,
    repository: repositoryIdentity(path),
    repository_context: repositoryContext(path),
    workflow: selection.workflow,
    routing_facts: facts,
    skill_flow: skillFlow,
    capability_gaps: skillFlow.gaps,
    ...(capabilityProfile ? { capability_profile: capabilityProfile } : {}),
    ...(modelAdvice ? { model_advice: modelAdvice } : {}),
    agents,
    baseline_skills: [],
    questions,
    policy: "policies/workflow-policy.md",
    issue_policy: DEFAULT_ISSUE_POLICY,
    state: { status: "created", starts: 0 },
    created_at: now,
    source_hashes: {
      agents_registry: fileHash(REGISTRY),
      skills: fileHash(SKILLS),
      playbooks: folderHash(PLAYBOOK_DIR),
      policy: policyHash(),
    },
    lifecycle: LIFECYCLE,
    context_reserve_percent: reservePercent,
    compaction,
    focused_output: focusedOutput,
  };
}

function readCapabilityProfile(file) {
  if (!file) return null;
  let profile;
  try {
    profile = JSON.parse(readFileSync(resolve(file), "utf8"));
  } catch (error) {
    throw new Error(`Capability profile must be readable JSON: ${error.message}`);
  }
  if (!profile || typeof profile !== "object" || Array.isArray(profile) || !Array.isArray(profile.skills)) {
    throw new Error('Capability profile must be an object with a "skills" array');
  }
  if (profile.skills.some((name) => typeof name !== "string" || !name.trim())) {
    throw new Error("Capability profile skills must be non-empty strings");
  }
  if (profile.skills.some((name) => isAbsolute(name.trim()) || /[\\/]/.test(name))) {
    throw new Error("Capability profile skills must be names, not paths");
  }
  return { skills: [...new Set(profile.skills.map((name) => name.trim()))] };
}

function readModelCatalog(file) {
  if (!file) return null;
  let raw;
  let catalog;
  try {
    raw = readFileSync(resolve(file), "utf8");
    catalog = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Model catalog must be readable JSON: ${error.message}`);
  }
  const sha256 = createHash("sha256").update(raw).digest("hex");
  return normalizeModelCatalog(catalog, sha256);
}

// --providers "anthropic,openai" -> ["anthropic","openai"]. Comma-separated,
// trimmed; empty entries dropped. Advisory only: restricts which catalog
// models the preflight advice may pick from.
function requestedProviders(value) {
  if (!value) return null;
  const providers = String(value).split(",").map((p) => p.trim()).filter(Boolean);
  if (!providers.length) throw new Error("--providers requires a comma-separated provider list");
  return providers;
}

function repositoryContext(root) {
  const candidates = [
    "AGENTS.md", "CONTEXT.md", "docs/CONTEXT.md", "docs/context.md",
    "docs/agents/domain/CONTEXT.md", ".gsd/STATE.md", ".planning/STATE.md",
  ];
  return candidates.filter((relative) => existsSync(join(root, relative)));
}

function portableReference(value) {
  if (!value || typeof value !== "object") return value;
  const out = { ...value };
  if (!out.provider && (out.path || out.configured_in)) out.provider = providerForPath(out.path || out.configured_in);
  delete out.path;
  delete out.configured_in;
  return out;
}

function portablePlan(plan) {
  const out = structuredClone(plan);
  out.schema_version = 5;
  delete out.path;
  out.baseline_skills = (out.baseline_skills || []).map(portableReference);
  out.agents = (out.agents || []).map((agent) => {
    const portable = { ...agent, skills: (agent.skills || []).map(portableReference) };
    delete portable.source_path;
    return portable;
  });
  out.skill_flow.steps = (out.skill_flow.steps || []).map(portableReference);
  out.skill_flow.gaps = (out.skill_flow.gaps || []).map((gap) => ({
    ...gap,
    trusted_candidates: (gap.trusted_candidates || []).map(portableReference),
  }));
  out.capability_gaps = out.skill_flow.gaps;
  return out;
}

function assembleTaskRouting(task, path, options = {}) {
  const playbooks = loadPlaybooks({ projectPlaybookDir: options.projectPlaybooks });
  const errors = reconcile(playbooks);
  if (errors.length) throw new Error(`Task Routing reconciliation failed:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
  const targetRoot = path ? (isAbsolute(path) ? path : resolve(process.cwd(), path)) : null;
  const facts = collectRoutingFacts(targetRoot);
  // Profile the target's stack so the router can prefer playbooks that build
  // software for the kind of app that's actually installed (web vs Electron vs
  // node). Null targetRoot or a non-Node repo yields an "unknown" profile and
  // routing degrades to today's keyword+facts behavior. Mirrors the
  // collectRoutingFacts null-guard above.
  const stack = detectStackProfile(targetRoot);
  let selection = recommend(task, facts, playbooks, stack);
  if (options.playbook) {
    const playbook = playbooks[options.playbook];
    if (!playbook) throw new Error(`Unknown playbook ${options.playbook}`);
    selection = {
      ...selection,
      playbook: options.playbook,
      playbook_description: playbook.description,
      playbook_source: playbook.playbook_source,
      playbook_source_path: playbook.playbook_source_path,
      continuation: undefined,
      workflow: playbook.workflow,
      skill_flow: playbook.skill_flow,
      agents: playbook.agents,
      questions: playbook.questions,
    };
  }
  if (options.planningOnly) {
    const planning = planningContract(options.branches?.includes("research"));
    selection.agents = planning.agents;
    selection.workflow = {
      phases: planning.phases,
      agent_contracts: planning.agentContracts,
      output: "approved context, justified ADRs, a build-ready specification, dependency-ordered tickets, and an execution handoff",
      validation: "every ticket traces to the approved specification and every durable decision traces to context, an ADR, or cited research",
      recovery: "if a load-bearing decision remains unresolved, stop in discovery and record the blocker instead of producing speculative tickets",
    };
  }
  const capabilityProfile = readCapabilityProfile(options.profile);
  const allDiscovered = enrichDiscovered(discover(targetRoot));
  const allowed = capabilityProfile ? new Set(capabilityProfile.skills) : null;
  const discovered = allowed
    ? Object.fromEntries(Object.entries(allDiscovered).filter(([name]) => allowed.has(name)))
    : allDiscovered;
  const hostAgents = discoverAgents(targetRoot);
  const trustedSources = loadTrustedSources(targetRoot);
  const bundledIndex = capabilityProfile ? bundledSkills() : undefined;
  const skillFlow = buildFlow(selection, {
    task,
    trustedSources,
    branches: options.branches,
    ...(capabilityProfile ? { allowedSkills: capabilityProfile.skills, bundledIndex } : {}),
  }, discovered);
  const profileSnapshot = capabilityProfile ? {
    skills: capabilityProfile.skills,
    missing: capabilityProfile.skills.filter((name) => !allDiscovered[name] && !bundledIndex[name]),
  } : null;
  if (options.planningOnly) {
    // "requested" and "prose" stay: dropping them would silently discard
    // explicit skill requests and their blocking unavailable_requested_skill
    // gaps.
    const planningStages = new Set(["discover", "model", "research", "specify", "slice", "handoff", "requested", "prose"]);
    skillFlow.steps = skillFlow.steps.filter((step) => planningStages.has(step.stage));
    skillFlow.gaps = skillFlow.gaps.filter((gap) => planningStages.has(gap.stage));
    if (skillFlow.unbound) {
      skillFlow.unbound = skillFlow.unbound.filter((step) => planningStages.has(step.stage));
      if (!skillFlow.unbound.length) delete skillFlow.unbound;
    }
  }
  const blockingGaps = skillFlow.gaps.filter((gap) => gap.blocking === true);
  if (blockingGaps.length) {
    throw new Error(`Task Routing validation failed:\n${blockingGaps.map((gap) => `  - ${gap.question}`).join("\n")}`);
  }
  const modelCatalog = readModelCatalog(options.models);
  const providers = requestedProviders(options.providers);
  if (providers && !options.models) throw new Error("--providers requires --models FILE");
  const modelAdvice = (options.models || skillFlow.steps.some((step) => step.capability === "model selection advice"))
    ? buildModelAdvice(skillFlow, modelCatalog, { providers })
    : null;
  return { selection, discovered, hostAgents, facts, skillFlow, capabilityProfile: profileSnapshot, modelAdvice };
}

function savePlan(plan, attempt, target) {
  const path = join(attempt.folder, "workflow.json");
  plan.attempt = { id: attempt.id, path: attempt.relativePath };
  const snapshot = portablePlan(plan);
  const validationErrors = validateSnapshot(snapshot, `generated workflow ${attempt.id}`);
  if (validationErrors.length) {
    throw new Error(`Generated workflow validation failed:\n${validationErrors.map((error) => `  - ${error}`).join("\n")}`);
  }
  const slug = resolveProject(target).slug;
  writeAttemptSkillBindings(slug, attempt.id, bindingsFromPlan(plan, target));
  writeFileSync(path, JSON.stringify(snapshot, null, 2), "utf-8");
  const handoff = join(attempt.folder, "HANDOFF.md");
  if (!existsSync(handoff)) writeFileSync(handoff, [
    "# DIRF Handoff", "",
    ...(plan.focused_output !== false ? [`> ${FOCUSED_OUTPUT_RULES.join(" ")}`, ""] : []),
    "## Objective", "", plan.task, "", "## Current phase", "", "_(not started)_", "",
    "## Completed", "", "- _(none yet)_", "", "## Decisions and assumptions", "", "- _(none yet)_", "",
    "## Changed files", "", "- _(none yet)_", "", "## Validation", "", "- _(not run)_", "",
    "## Blockers", "", "- _(none)_", "", "## Exact next action", "", "_(start the first workflow phase)_", "",
  ].join("\n"), "utf-8");
  return path;
}

// Writes the Markdown set for the agent and the HTML view for the person who
// looks at the attempt.
function renderPlan(planPath, target, { open = false, quiet = false } = {}) {
  const plan = JSON.parse(readFileSync(planPath, "utf-8"));
  const outDir = dirname(planPath);
  const slug = resolveProject(target).slug;
  const bindings = readAttemptSkillBindings(slug, plan.attempt?.id || basename(outDir));
  buildInstructions(plan, outDir, bindings, { policyDir: saveSharedFiles(slug, "policy", policyFiles()) });
  const kickoffPath = join(outDir, "kickoff.md");
  if (existsSync(kickoffPath)) writeFileSync(kickoffPath, `${kickoffPrompt(plan)}\n`, "utf-8");
  const htmlPath = join(outDir, "instructions.html");
  writeFileSync(htmlPath, buildHtml(plan, bindings), "utf-8");
  if (!quiet) console.log(`Spec kit rendered: ${htmlPath}`);
  if (open) openFile(htmlPath, quiet ? { log: () => {} } : {});
}

// Starting new work first shows what is still open, so unfinished attempts
// and passing-but-unmerged PRs stay visible. It never prompts or blocks, and
// it writes to stderr so --json stdout stays machine-readable.
function surfaceUnfinishedWork(target) {
  if (process.env.DIRF_NO_UNFINISHED_NOTICE === "1") return;
  let project = null;
  try { project = resolveProject(target, { touch: false, migrate: false }); } catch { return; }
  if (!project) return;
  const notice = unfinishedWorkNotice(project.slug, { checkout: target });
  if (notice) console.error(`${notice}\n`);
}

// A saved attempt is only planned. Until it starts, `state active` is idle.
function startHint(attempt, target) {
  const elsewhere = relative(target, projectRoot(".")) !== "";
  return `Start it: dirf resume ${attempt.id}${elsewhere ? ` --path ${shellLiteral(target)}` : ""}`;
}

function cmdBuild(args) {
  const target = projectRoot(args.path);
  const config = loadProjectConfig(target);
  surfaceUnfinishedWork(target);
  const plan = buildPlan(args.name, args.task, target, config.context.reserve_percent, config.compaction, args.focusedOutput !== false, {
    projectPlaybooks: args.playbooks,
    profile: args.profile,
    models: args.models,
    providers: args.providers,
  });
  const attempt = createAttempt(target, args.name);
  const planPath = savePlan(plan, attempt, target);
  if (!args.json) console.log(`Attempt saved: ${attempt.id}`);
  renderPlan(planPath, target, { open: args.open, quiet: args.json });
  if (!args.json) console.log(startHint(attempt, target));
  if (args.json) console.log(JSON.stringify({ attempt: publicAttemptForSlug(resolveProject(target).slug, attempt), workflow: planPath }, null, 2));
}

function cmdPlan(args) {
  if (!args.name || !args.task) throw new Error('usage: dirf plan <name> "<task>" [--path DIR] [--profile FILE] [--research]');
  const target = projectRoot(args.path);
  const config = loadProjectConfig(target);
  surfaceUnfinishedWork(target);
  const branches = ["multi-session", ...(args.research ? ["research"] : [])];
  const plan = buildPlan(args.name, args.task, target, config.context.reserve_percent, config.compaction, args.focusedOutput !== false, {
    playbook: "fullstack-feature",
    branches,
    planningOnly: true,
    projectPlaybooks: args.playbooks,
    profile: args.profile,
    models: args.models,
    providers: args.providers,
  });
  const attempt = createAttempt(target, args.name);
  const planPath = savePlan(plan, attempt, target);
  console.log(`Plan saved: ${attempt.id}`);
  console.log(`Lifecycle: ${plan.skill_flow.steps.map((step) => step.stage).join(" -> ")}`);
  renderPlan(planPath, target, { open: args.open });
  console.log(startHint(attempt, target));
}

function cmdCreate(args) {
  const target = projectRoot(args.path);
  const config = loadProjectConfig(target);
  surfaceUnfinishedWork(target);
  const plan = buildPlan(args.name, args.task, target, config.context.reserve_percent, config.compaction, args.focusedOutput !== false, {
    projectPlaybooks: args.playbooks,
    profile: args.profile,
    models: args.models,
    providers: args.providers,
  });
  const attempt = createAttempt(target, args.name);
  savePlan(plan, attempt, target);
  console.log(`Attempt saved: ${attempt.id}`);
  console.log(startHint(attempt, target));
  console.log(`Routed to playbook: ${plan.playbook} (score ${plan.score})`);
  const installed = (plan.agents || []).filter((agent) => agent.status === "installed");
  const fallback = (plan.agents || []).filter((agent) => agent.status === "fallback");
  if (installed.length) console.log(`Agents (installed): ${installed.map((agent) => agent.matched || agent.name).join(", ")}`);
  if (fallback.length) {
    console.log(`Agents (bundled defaults — no installed match for these roles): ${fallback.map((agent) => agent.name).join(", ")}`);
    if ((plan.questions || []).some((q) => q.startsWith("No installed agents were found"))) {
      console.log("No agents found on this host. DIRF will offer its bundled defaults as a backup — see the questions in the rendered workflow.");
    }
  }
}

function readPipedInput(timeoutMs = 15_000) {
  // A non-TTY stdin that never closes (agent harnesses, CI) must not hang the
  // command forever; fail with a clear usage error once the timeout elapses.
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timed out reading piped stdin; pass a URL, FILE, or TEXT argument instead"));
    }, timeoutMs);
    process.stdin.on("data", (chunk) => { if (!settled) chunks.push(chunk); });
    process.stdin.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function learningInput(args) {
  if (args._.length) return args._.join(" ");
  if (args.file) return "";
  if (process.stdin.isTTY) {
    console.error("Paste the learning source, then send EOF (Ctrl+D on macOS/Linux; Ctrl+Z then Enter on Windows):");
    return readFileSync(0, "utf8");
  }
  return readPipedInput();
}

async function cmdLearn(args) {
  const { ingestLearningSource, learningArtifactRelativePath, writeLearningRequest } = await import("./learn.js");
  const target = projectRoot(args.path);
  const config = loadProjectConfig(target);
  const input = await learningInput(args);
  const name = args.name || "learn-source";
  const task = "Read artifacts/learning-request.md and the provenance-bound artifacts/learning-source.md, compare the source with the current repository, record an evidence-backed recommendation, and only after explicit acceptance implement at most one bounded reversible experiment";
  const plan = buildPlan(name, task, target, config.context.reserve_percent, config.compaction, true, {
    playbook: "methodology-learning",
    branches: ["research"],
    profile: args.profile,
  });
  const attempt = createAttempt(target, name);
  savePlan(plan, attempt, target);
  const slug = resolveProject(target).slug;
  try {
    const source = await ingestLearningSource({
      attemptRoot: attempt.folder,
      input,
      explicitFile: args.file,
      language: args.language,
    });
    const requestPath = writeLearningRequest(attempt.folder, source);
    recordAttemptArtifact(slug, attempt.id, {
      id: "learning-source",
      type: "source",
      path: learningArtifactRelativePath(source.artifactPath),
    });
    recordAttemptArtifact(slug, attempt.id, {
      id: "learning-request",
      type: "research_questions",
      path: learningArtifactRelativePath(requestPath),
    });
    const result = {
      attempt: attempt.id,
      source: { kind: source.kind, title: source.title },
      artifacts: {
        content: learningArtifactRelativePath(source.artifactPath),
        provenance: learningArtifactRelativePath(source.manifestPath),
        request: learningArtifactRelativePath(requestPath),
      },
      repository_modified: false,
      agent_action: "continue_to_decision_gate",
      next: `dirf resume ${attempt.id} --path ${JSON.stringify(target)}`,
    };
    // A resume here is refused while another attempt owns the checkout — by
    // path or by its current branch, the same rule the resume claim enforces —
    // so say who owns it and where the review can start instead.
    const checkout = checkoutRoot(target);
    const owners = checkoutOwners(slug, checkout, {
      branch: gitOutput(checkout, ["branch", "--show-current"]) || null,
      excludeAttemptId: attempt.id,
    }).map((owner) => owner.id);
    let status = "Continuing review unless a decision is needed.";
    if (owners.length) {
      status = `Checkout is owned by ${owners.join(", ")}. Run dirf resume ${attempt.id} from another worktree of this project to start the review.`;
      result.checkout_owner = owners[0];
      result.next = status;
    }
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`DIRF source saved as ${attempt.id}; repo unchanged. ${status}`);
  } catch (error) {
    updateAttemptLifecycle(slug, attempt.id, "block", { reason: `Learning intake failed: ${error.message}` });
    throw error;
  }
}

function cmdRender(args) {
  const target = projectRoot(args.path);
  const attempt = findAttempt(target, args.name);
  const project = resolveProject(target);
  const planPath = join(attempt.folder, "workflow.json");
  if (!existsSync(planPath)) {
    console.error(`Attempt ${attempt.id} has no workflow.json`);
    process.exit(2);
  }
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  if (args.kickoff) {
    if (args.open) throw new Error("--kickoff prints the startup prompt; it cannot be combined with --open");
    if (![2, 3, 4, 5].includes(plan.schema_version)) throw new Error(`Attempt ${attempt.id} has an old workflow format. Run dirf migrate ${attempt.id} first.`);
    console.log(kickoffPrompt(plan));
    return;
  }
  const bindings = refreshSkillBindings(plan, readAttemptSkillBindings(project.slug, attempt.id), target);
  writeAttemptSkillBindings(project.slug, attempt.id, bindings);
  renderPlan(planPath, target, { open: args.open });
}

function publicAttemptForSlug(slug, attempt, context = null) {
  // One composed read: attemptGateState does a single workflow.json read for
  // the already-loaded attempt (avoid re-looking-up per gate — see M2).
  // A gate whose accepted artifact was mutated or deleted after acceptance
  // throws on read; degrade that single attempt instead of crashing the whole
  // listing, and surface the reason.
  let phases = [];
  let gates = [];
  let gateError = null;
  let audit = { gated: false, unaudited: false };
  try {
    ({ phases, gates } = attemptGateState(slug, attempt));
    audit = attemptAudit(slug, attempt);
  } catch (error) {
    gateError = error.message;
  }
  // The boundary in force, not the stored text: a stored pattern that cannot
  // match voids the scope (src/scope.js), so the guard would ignore it.
  const scope = declaredScopePaths(attempt);
  return {
    id: attempt.id,
    name: attempt.name,
    created_at: attempt.created_at,
    updated_at: attempt.updated_at || attempt.created_at,
    status: attempt.status || "historical",
    tracked: Boolean(attempt.tracked),
    current_phase: attempt.current_phase || null,
    phases,
    worker: attempt.worker || null,
    blocker: attempt.blocker || null,
    abandonment_reason: attempt.abandonment_reason || null,
    abandoned_at: attempt.abandoned_at || null,
    outcome: attempt.outcome || null,
    closed_at: attempt.closed_at || null,
    closure: attempt.closure || null,
    wait: attempt.wait || null,
    worktree_path: attempt.worktree_path || null,
    scope: scope ? { paths: scope } : null,
    gates,
    ...(gateError ? { gate_error: gateError } : {}),
    pending_gates: gates.filter(gateIsPending).map((gate) => gate.phase),
    evidence: attempt.evidence || {},
    ...audit,
    ...(context || attemptContextState(slug, attempt.id)),
  };
}

function cmdList(args) {
  const attempts = listAttempts(projectRoot(args.path));
  const slug = resolveProject(projectRoot(args.path)).slug;
  if (args.json) {
    const contexts = attemptContextStates(slug);
    console.log(JSON.stringify(attempts.map((attempt) => publicAttemptForSlug(slug, attempt, contexts.get(attempt.id))), null, 2));
    return;
  }
  if (!attempts.length) { console.log("(no attempts saved)"); return; }
  console.log("Saved attempts:");
  for (const attempt of attempts) console.log(`  - ${attempt.id}  ${attempt.name}`);
}

function gitOutput(target, args, { throwOnError = false } = {}) {
  try {
    return execFileSync("git", ["-C", target, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (error) {
    if (throwOnError) throw error;
    return "";
  }
}

function checkoutRoot(target) {
  return gitOutput(target, ["rev-parse", "--show-toplevel"]) || target;
}

function cmdStatus(args) {
  const target = projectRoot(args.path);
  let attempts = [];
  let configured = true;
  try { loadProjectConfig(target); attempts = listAttempts(target); }
  catch { configured = false; }

  const isGit = gitOutput(target, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  const branch = isGit ? gitOutput(target, ["branch", "--show-current"]) : "";
  let changes = null;
  if (isGit) {
    try {
      changes = gitOutput(target, ["status", "--porcelain"], { throwOnError: true }).split(/\r?\n/).filter(Boolean);
    } catch { /* Keep an unavailable working tree inspection distinct from a clean checkout. */ }
  }
  const aheadBehind = gitOutput(target, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]).split(/\s+/).map(Number);
  const hasUpstream = aheadBehind.length === 2 && aheadBehind.every(Number.isFinite);
  // Worktrunk reads its project config at the top of the current checkout.
  const worktreeTool = isGit ? detectWorktreeTool(checkoutRoot(target)) : null;
  const mostRecentlyUpdated = attempts.length
    ? attempts.reduce((latest, attempt) => (String(attempt.updated_at ?? attempt.created_at ?? "") > String(latest.updated_at ?? latest.created_at ?? "") ? attempt : latest), attempts[0]).id
    : null;

  if (args.json) {
    const status = {
      target,
      configured,
      attempts: attempts.length,
      latest_attempt: attempts.length ? attempts.at(-1).id : null,
      most_recently_updated_attempt: mostRecentlyUpdated,
      repository: {
        is_git: isGit,
        branch: branch || null,
        changed_paths: changes?.length ?? null,
        ahead: hasUpstream ? aheadBehind[0] : null,
        behind: hasUpstream ? aheadBehind[1] : null,
        worktree_tool: worktreeTool,
      },
    };
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  console.log("DIRF status");
  console.log(`Target: ${target}`);
  console.log(`Configured: ${configured ? "yes" : "no"}`);
  console.log(`Attempts: ${attempts.length}`);
  if (attempts.length) console.log(`Latest: ${attempts.at(-1).id}`);
  if (!isGit) {
    console.log("Repository: not a Git repository");
    return;
  }
  const workingTree = changes === null ? "working tree status unavailable" : changes.length ? `${changes.length} changed path(s)` : "clean";
  console.log(`Repository: ${branch || "detached HEAD"} (${workingTree})`);
  if (hasUpstream) {
    console.log(`Upstream: ${aheadBehind[0]} ahead, ${aheadBehind[1]} behind`);
  }
  if (worktreeTool?.configured) {
    const how = worktreeTool.tool === "worktrunk" ? `Worktrunk (\`${worktreeTool.command} switch --create <branch>\`)` : "git worktree add";
    console.log(`New worktrees: ${how}; ${worktreeTool.reason}`);
  }
}

function cmdResume(args) {
  const target = projectRoot(args.path);
  const options = summaryOptions(args);
  if (!args.summary && (args.requirementsCursor !== undefined || args.unresolvedWorkCursor !== undefined)) {
    throw new Error("Resume cursors require --summary");
  }
  let attempt, project;
  if (args.summary) {
    if (args.full) throw new Error("Choose --summary or --full");
    if (args.slug) throw new Error("Use --path to select the checkout for resume --summary");
    if (args._.length !== 1) throw new Error("resume --summary requires one explicit attempt ID or unique name");
    project = { slug: resolveSummarySlug(args) };
    // Validate identity and cursors before the existing resume claim can write.
    const selected = attemptSummary(project.slug, args.name, options);
    if (selected.attempt.lifecycle_state === "planned" && (options.requirementsCursor !== undefined || options.unresolvedWorkCursor !== undefined)) {
      throw new Error("Use state summary to page a planned attempt, or resume it before requesting continuation pages");
    }
    // Resume writes ownership. Retain the existing local-handoff conflict guard.
    project = resolveProject(target, { touch: false });
    attempt = getAttemptState(project.slug, selected.attempt.id);
  } else {
    attempt = findAttempt(target, args.name);
    project = resolveProject(target);
  }
  const context = attemptContextState(project.slug, attempt.id, {
    bounded: args.summary || (!args.json && !args.full),
  });
  if (context.needs_refresh) {
    if (context.related_task_requires_reconciliation) {
      if (context.related_task_relation === "conflict") {
        throw new Error(`This task and task ${context.related_attempt_id} point to different PR commits. Check the current PR commit, update the task that matches it, and stop or update the other task before continuing. Other handoff: ${context.related_handoff_path}`);
      }
      throw new Error(`DIRF cannot tell whether this task or task ${context.related_attempt_id} matches the current PR version. Check or fetch the current PR commit, update the task that matches it, and stop or update the other task before continuing. Other handoff: ${context.related_handoff_path}`);
    }
    throw new Error(`This task has older information. Read newer task ${context.newer_attempt_id} at ${context.newer_handoff_path} before continuing.`);
  }
  const stored = claimAttemptCheckout(project.slug, attempt.id, checkoutRoot(target));
  const planPath = join(attempt.folder, "workflow.json");
  if (existsSync(planPath)) {
    const plan = JSON.parse(readFileSync(planPath, "utf8"));
    const bindings = refreshSkillBindings(plan, readAttemptSkillBindings(project.slug, attempt.id), target);
    writeAttemptSkillBindings(project.slug, attempt.id, bindings);
    if ([2, 3, 4, 5].includes(plan.schema_version)) renderPlan(planPath, target, { quiet: true });
    const missing = bindings.filter((binding) => binding.status !== "installed");
    if (missing.length) {
      const detail = missing.map((binding) => skillIsIncomplete(binding)
        ? `${binding.skill} (missing: ${missingSkillFiles(binding).join(", ") || "unknown"})`
        : binding.skill).join(", ");
      throw new Error(`Cannot resume: required skill${missing.length === 1 ? "" : "s"} not installed: ${detail}`);
    }
  }
  // Resume is the "work is starting" signal: a planned attempt auto-starts so
  // the lifecycle can't drift (no phases in its workflow → stays planned).
  let autoStarted = false;
  if (stored?.tracked && stored.status === "planned") {
    try { updateAttemptLifecycle(project.slug, attempt.id, "start"); autoStarted = true; }
    catch { /* attempt workflow has no phases — leave planned */ }
  }
  const readme = join(attempt.folder, "README.md");
  const workflow = existsSync(readme) ? readme : join(attempt.folder, "workflow.json");
  const handoff = join(attempt.folder, "HANDOFF.md");
  if (!existsSync(handoff)) throw new Error(`Attempt ${attempt.id} has no HANDOFF.md; rebuild it before resuming.`);
  if (args.summary) {
    printAttemptSummary(attemptSummary(project.slug, attempt.id, options), args.json);
    return;
  }
  if (!args.json && !args.full) {
    const current = getAttemptState(project.slug, attempt.id);
    const gates = pendingGates(project.slug, attempt.id);
    console.log(`Resume attempt: ${attempt.id}`);
    console.log(`Stage: ${current.current_phase || "not started"}`);
    if (autoStarted) console.log("Lifecycle: started");
    console.log("Use --summary --json for current evidence; --full for project history.");
    console.log(`Load workflow: ${workflow}`);
    console.log(`Load attempt handoff: ${handoff}`);
    if (gates.length) {
      console.log(`Pending decisions or checks: ${gates.length} (see workflow)`);
      const gate = gates.find((item) => item.phase === current.current_phase);
      if (gate) console.log(`Current check: ${gate.phase} (${gate.kind}${gate.status === "denied" ? ", denied" : ""})${gate.comment ? ` — ${gate.comment}` : ""}`);
    }
    if (context.review_integrated) {
      console.log(`Attention: ${context.attention}`);
      console.log(`Next: ${MERGED_REVIEW_NEXT}`);
    } else {
      console.log(`Next: ${context.next_action || "Read the workflow and task handoff for the next action."}`);
    }
    return;
  }
  let config = null;
  try { config = loadProjectConfig(target); }
  catch { /* legacy state can predate canonical config */ }
  const contextPath = config?.context?.path ? join(target, config.context.path) : null;
  const attemptHandoff = readFileSync(handoff, "utf8");
  const projectHandoffState = projectHandoffContextState(project.slug);
  const projectHandoff = projectHandoffState.handoff;
  const projectHandoffPath = join(storeProjectDir(project.slug), "HANDOFF.md");
  const projectBrain = {
    config,
    context: {
      path: config?.context?.path || null,
      content: contextPath && existsSync(contextPath) ? readFileSync(contextPath, "utf8") : null,
    },
    handoff: projectHandoff,
    handoff_attention: projectHandoffState.attention,
    attempts: listAttemptsState(project.slug).map((item) => ({
      id: item.id,
      name: item.name,
      status: item.status || "historical",
      current_phase: item.current_phase || null,
      updated_at: item.updated_at || item.created_at,
    })),
    active_attempt: { id: attempt.id, handoff: attemptHandoff },
    resolution_order: [
      "project.config",
      "project.context",
      "active_attempt",
      "project.handoff",
      "project.attempts",
      "global_fallback",
    ],
  };
  if (args.json) {
    const prompt = `Resume DIRF attempt "${attempt.id}" for "${project?.slug || "project"}" at "${args.path || projectRoot(args.path)}".\nResolve the project brain before any global fallback. The active attempt takes precedence over the canonical project handoff if they conflict.\nContinue from the exact next action; do not restart completed work.`;
    // Re-read after auto-start so the emitted attempt reflects the store.
    const current = getAttemptState(project.slug, attempt.id);
    console.log(JSON.stringify({
      attempt: publicAttemptForSlug(project.slug, current),
      workflow_path: workflow,
      project_brain: projectBrain,
      attempt_handoff: attemptHandoff,
      project_handoff: projectHandoff,
      project_handoff_attention: projectHandoffState.attention,
      pending_gates: pendingGates(project.slug, attempt.id),
      recorded_evidence: recordedEvidence(project.slug, attempt.id),
      resume_prompt: prompt,
      auto_started: autoStarted,
    }, null, 2));
    return;
  }
  console.log(`Resume attempt: ${attempt.id}`);
  if (autoStarted) console.log(`Lifecycle: auto-started (planned → in_progress)`);
  console.log(`Load workflow: ${workflow}`);
  console.log(`Load project config: ${join(storeProjectDir(project.slug), "config.json")}`);
  console.log(`Load project context: ${contextPath || "(not configured)"}`);
  if (projectHandoffState.needs_refresh) {
    console.log(`Skip canonical handoff: ${projectHandoffState.attention} Read task ${projectHandoffState.related_attempt_id} at ${projectHandoffState.related_handoff_path}`);
  } else {
    console.log(`Load canonical handoff: ${projectHandoffPath}`);
  }
  console.log(`Load attempt handoff: ${handoff}\n`);
  // Reconciliation on resume: surface unresolved gates (the reconciler analog)
  // and recorded evidence (replay completed phases — do not re-run them).
  const gates = pendingGates(project.slug, attempt.id);
  if (gates.length) {
    console.log("Pending gates (reconcile before continuing):");
    for (const gate of gates) console.log(`  - ${gate.phase} (${gate.kind}${gate.status === "denied" ? ", denied" : ""})${gate.comment ? ` — ${gate.comment}` : ""}`);
    console.log("");
  }
  const evidence = recordedEvidence(project.slug, attempt.id);
  const recorded = attemptPhases(project.slug, attempt.id).filter((phase) => evidence[phase]);
  if (recorded.length) {
    console.log("Recorded evidence (replay — do not re-run):");
    for (const phase of recorded) console.log(`  - ${phase}: ${evidence[phase].command}${evidence[phase].output ? ` → ${evidence[phase].output}` : ""}`);
    console.log("");
  }
  console.log("Project context:\n");
  console.log(projectBrain.context.content || "(no project context recorded)");
  console.log("Attempt handoff (active scoped context; takes precedence):\n");
  console.log(attemptHandoff);
  if (projectHandoff !== null) {
    console.log("Canonical project handoff (project fallback):\n");
    console.log(projectHandoff);
  }
  console.log("Project attempts (before any global fallback):\n");
  for (const item of projectBrain.attempts) console.log(`  - ${item.id}  ${item.status}${item.id === attempt.id ? "  (active)" : ""}`);
}

function cmdMigrate(name, target) {
  const root = projectRoot(target);
  const attempts = name ? [findAttempt(root, name)] : listAttempts(root);
  const snapshots = attempts.map((attempt) => ({ attempt, path: join(attempt.folder, "workflow.json") })).filter(({ path }) => existsSync(path));
  let migrated = 0;
  for (const { attempt, path } of snapshots) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8"));
      parsed.attempt ??= { id: attempt.id, path: attempt.relativePath };
      parsed.lifecycle ??= LIFECYCLE;
      const plan = portablePlan(parsed);
      writeFileSync(path, JSON.stringify(plan, null, 2), "utf-8");
      if (existsSync(join(dirname(path), "README.md"))) {
        const project = resolveProject(root);
        const bindings = refreshSkillBindings(plan, readAttemptSkillBindings(project.slug, attempt.id), root);
        writeAttemptSkillBindings(project.slug, attempt.id, bindings);
        renderPlan(path, root);
      }
      migrated += 1;
    } catch (error) {
      console.error(`Failed to migrate ${attempt.id}: ${error.message}`);
    }
  }
  console.log(`Migrated ${migrated} workflow snapshot(s) to portable schema version 5.`);
}

function cmdSetup(args) {
  const target = args._[0] || args.path || ".";
  const result = setupProject(target, { tracker: args.tracker, context: args.context, reservePercent: args.reservePercent });
  let authority = null;
  let authorityNote = "";
  if (process.env.DIRF_ORCHESTRATOR_TOKEN) {
    try {
      authority = bindExecutionAuthority(result.slug, process.env.DIRF_ORCHESTRATOR_TOKEN);
    } catch (error) {
      authorityNote = `${error.message}. Live observations with this token stay rejected until the stored authority record is explicitly re-bound.`;
    }
  }
  console.log(`DIRF configured: ${result.root}`);
  console.log(result.created.length ? `Created: ${result.created.join(", ")}` : "Already configured; nothing new to scaffold.");
  if (result.updated.length) console.log(`Updated: ${result.updated.join(", ")}`);
  if (authority) console.log(authority.changed ? "Execution authority initialized." : "Execution authority already initialized.");
  if (authorityNote) console.log(`Execution authority note: ${authorityNote}`);
  const discovered = enrichDiscovered(discover(result.root));
  const gaps = findCapabilityGaps(loadPlaybooks(), discovered);
  console.log(`Detected ${Object.keys(discovered).length} installed skills; no skills were installed.`);
  const harnesses = detectHarnesses(result.root);
  console.log(`Harnesses detected: project ${harnesses.project.join(", ") || "none"}; global ${harnesses.global.join(", ") || "none"}.`);
  if (gaps.length) console.log(`Capability gaps: ${gaps.map((gap) => gap.capability).join(", ")}`);
  else console.log("Capability gaps: none.");
  console.log("Host hint: run `dirf host setup` once to make future agent sessions DIRF-aware (SessionStart hook + global dirf skill).");
}

// --- One-time host bootstrap ---------------------------------------------
// dirf host setup makes every future agent session in DIRF-configured repos
// DIRF-aware: a SessionStart hook that emits the checkout-ownership envelope,
// and a global `dirf` skill any agent can invoke. Both are additive and
// idempotent; neither edits user content without being asked.

const HOST_SKILL_SOURCE = join(ROOT, "host", "dirf-skill", "SKILL.md");

// Without --skill-dir, the skill goes to every host this machine has. Codex
// reads the shared ~/.agents/skills, which is also the fallback for no host.
function defaultSkillDirs() {
  const has = (name) => existsSync(join(homedir(), name));
  const names = [".claude", ".zcode"].filter(has);
  if (has(".agents") || has(".codex") || !names.length) names.push(".agents");
  return names.map((name) => join(homedir(), name, "skills"));
}

const CLI_COMMAND = `node "${join(ROOT, "src", "cli.js")}"`;
const GUARD_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|apply_patch";

function hookCommandLine(event = "SessionStart") {
  return `${CLI_COMMAND} state active --hook${event === "SessionStart" ? "" : ` --event ${event}`}`;
}

function hookGroup(event = "SessionStart") {
  return { hooks: [{ type: "command", command: hookCommandLine(event) }] };
}

function guardGroup() {
  return { matcher: GUARD_MATCHER, hooks: [{ type: "command", command: `${CLI_COMMAND} state guard --hook` }] };
}

// Event -> hook group. SubagentStart reaches subagents, which never see SessionStart.
// The PreToolUse edit guard is opt-in because it blocks work.
function hookGroups({ guard = false } = {}) {
  const groups = { SessionStart: hookGroup("SessionStart"), SubagentStart: hookGroup("SubagentStart") };
  if (guard) groups.PreToolUse = guardGroup();
  return groups;
}

function hookSnippet({ guard = false } = {}) {
  const hooks = Object.fromEntries(Object.entries(hookGroups({ guard })).map(([event, group]) => [event, [group]]));
  return JSON.stringify({ hooks }, null, 2);
}

function installHook(settingsPath, { guard = false } = {}) {
  // Merge DIRF hook groups into an existing settings file without touching
  // anything else. Backs up the original once; re-runs are a no-op.
  // Two host schema shapes are auto-detected from the file's existing hooks:
  //   Claude Code / Codex:  hooks.<Event> = [ { hooks: [...] } ]  (SessionStart, SubagentStart, opt-in PreToolUse guard)
  //   ZCode config:         hooks.events.SessionStart = [ ... ], gated by hooks.enabled (SessionStart only)
  const original = readFileSync(settingsPath, "utf8");
  const settings = JSON.parse(original);
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Error("settings file must contain a JSON object");
  }
  if (settings.hooks !== undefined && (typeof settings.hooks !== "object" || settings.hooks === null || Array.isArray(settings.hooks))) {
    throw new Error(`settings.hooks must be an object, found ${Array.isArray(settings.hooks) ? "an array" : typeof settings.hooks}`);
  }
  if (settings.hooks?.events !== undefined && (typeof settings.hooks.events !== "object" || settings.hooks.events === null || Array.isArray(settings.hooks.events))) {
    throw new Error("settings.hooks.events must be an object");
  }
  const eventsShape = settings.hooks?.events !== undefined;
  const hooks = settings.hooks ?? (settings.hooks = {});
  const target = eventsShape ? (hooks.events ??= {}) : hooks;
  const wanted = Object.entries(eventsShape ? { SessionStart: hookGroup() } : hookGroups({ guard }));
  for (const [event] of wanted) {
    if (target[event] !== undefined && !Array.isArray(target[event])) {
      throw new Error(`${eventsShape ? "settings.hooks.events" : "settings.hooks"}.${event} must be an array or absent`);
    }
  }
  let added = 0;
  for (const [event, group] of wanted) {
    const list = target[event] ?? (target[event] = []);
    const command = group.hooks[0].command;
    const present = list.some((existing) => Array.isArray(existing?.hooks) && existing.hooks.some((entry) => entry?.type === "command" && entry?.command === command));
    if (!present) { list.push(group); added += 1; }
  }
  const guardSkipped = guard && eventsShape;
  if (!added) return { installed: false, enabledChanged: false, guardSkipped };
  let enabledChanged = false;
  if (eventsShape && hooks.enabled !== true) { hooks.enabled = true; enabledChanged = true; }
  const backup = `${settingsPath}.dirf-bak`;
  if (!existsSync(backup)) writeFileSync(backup, original, "utf8");
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  return { installed: true, enabledChanged, guardSkipped };
}

function installHostSkill(skillDir, force = false) {
  if (!existsSync(HOST_SKILL_SOURCE)) throw new Error(`host skill template missing: ${HOST_SKILL_SOURCE}`);
  const source = readFileSync(HOST_SKILL_SOURCE, "utf8");
  const target = join(skillDir, "dirf", "SKILL.md");
  if (existsSync(target)) {
    const current = readFileSync(target, "utf8");
    if (current === source) return "unchanged";
    if (!force) return "edited";
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source, "utf8");
  return "installed";
}

function cmdHost(args) {
  const sub = args._[0] || "setup";
  const guard = Boolean(args.guard);
  if (sub === "hook-snippet") { console.log(hookSnippet({ guard })); return; }
  if (sub !== "setup") {
    console.error("usage: dirf host [setup] [--settings FILE] [--skill-dir DIR] [--skip-hook] [--skip-skill] [--guard] [--force]\n       dirf host hook-snippet [--guard]");
    process.exit(2);
  }

  if (!args.skipHook) {
    if (args.settings) {
      const settingsPath = resolve(args.settings);
      try {
        const result = installHook(settingsPath, { guard });
        if (result.installed) {
          const enabledNote = result.enabledChanged ? " Set hooks.enabled = true (ZCode config requires it for hooks to run)." : "";
          console.log(`Hook installed in ${settingsPath} (backup at ${settingsPath}.dirf-bak).${enabledNote}`);
        } else {
          console.log(`Hook already present in ${settingsPath}; nothing changed.`);
        }
        if (result.guardSkipped) console.error("Edit guard not installed: the ZCode hooks.events schema supports only the SessionStart hook.");
      } catch (error) {
        console.error(`Hook install failed: ${error.message}`);
        process.exitCode = 1;
      }
    } else {
      console.log("DIRF hooks — add to the host's settings file, or re-run with --settings <settings.json> to install:");
      console.log(hookSnippet({ guard }));
    }
  }

  if (!args.skipSkill) {
    const skillDirs = args.skillDir ? [resolve(args.skillDir)] : defaultSkillDirs();
    for (const skillDir of skillDirs) {
      const path = join(skillDir, "dirf", "SKILL.md");
      try {
        const state = installHostSkill(skillDir, Boolean(args.force));
        if (state === "installed") console.log(`Installed global dirf skill at ${path}.`);
        else if (state === "unchanged") console.log(`Global dirf skill already up to date at ${path}.`);
        else console.error(`Not overwriting ${path} — local edits present. Use --force to replace.`);
      } catch (error) {
        console.error(`Skill install failed at ${path}: ${error.message}`);
        process.exitCode = 1;
      }
    }
    const alternate = join(homedir(), ".agents", "skills");
    if (existsSync(alternate) && !skillDirs.includes(alternate)) console.log(`Note: host also reads ${alternate} — install there too with --skill-dir if your CLI loads both.`);
  }
}

function cmdValidate() {
  validateMain();
}

function folderGraph(target) {
  const absolute = resolve(target);
  return resolveGraph(absolute, { allowedRoots: [ROOT, dirname(absolute)] });
}

function cmdFolderValidate(target) {
  const units = folderGraph(target);
  console.log(`Folder validation passed: ${units.length} unit(s)`);
}

function cmdGraph(target) {
  console.log(graphLines(folderGraph(target)).join("\n"));
}

function cmdRun(target, focusedOutput = true) {
  const units = folderGraph(target);
  console.log("Execution order:");
  console.log(graphLines(units).join("\n"));
  console.log("\nExecution handoff:");
  for (const unit of units) console.log(`Read ${join(unit.folder, "README.md")}.`);
  console.log(`Execute ${join(resolve(target), "README.md")} as the root operating workflow.`);
  if (focusedOutput) console.log(`Focused output: ${FOCUSED_OUTPUT_RULES.join(" ")}`);
}

function cmdFolderRender(target) {
  const units = folderGraph(target);
  const output = join(resolve(target), "instructions.html");
  writeFileSync(output, renderFolderHtml(units), "utf-8");
  console.log(`Folder rendered: ${output}`);
}

function cmdSkillsMaterialize(args) {
  if (!args.host) throw new Error("skills materialize requires --host claude|codex|agents");
  if (!args.attempt) throw new Error("skills materialize requires --attempt ID");
  const worktree = skillCheckoutRoot(args.path ? resolve(args.path) : process.cwd());
  const project = resolveProject(worktree);
  if (!project) throw new Error("This checkout has no DIRF project.");
  const bindings = readAttemptSkillBindings(project.slug, args.attempt);
  const bound = new Set(bindings.map(({ skill }) => skill));
  const includes = String(args.include || "").split(",").map((name) => name.trim()).filter((name) => name && !bound.has(name));
  if (includes.length) {
    const installed = enrichDiscovered(discover(worktree));
    const bundled = bundledSkills();
    for (const skill of new Set(includes)) {
      const hit = installed[skill] || bundled[skill];
      bindings.push(hit ? skillBinding({ skill, provider: hit.provider }, hit.path, worktree) : { skill, status: "missing", entry: null });
    }
  }
  const result = materializeSkills({ worktree, host: args.host, bindings });
  if (args.json) { console.log(JSON.stringify(result, null, 2)); return; }
  console.log(`Copied ${result.copied.length} skill(s) to ${result.directory}${result.copied.length ? `: ${result.copied.join(", ")}` : ""}`);
  for (const { skill, reason } of result.skipped) console.log(`  skipped ${skill}: ${reason}`);
  for (const { skill, warning } of result.warnings) console.log(`  warning ${skill}: ${warning}`);
}

function cmdSkillsClean(args) {
  if (!args.host) throw new Error("skills clean requires --host claude|codex|agents");
  const result = removeMaterializedSkills({ worktree: args.path ? resolve(args.path) : process.cwd(), host: args.host });
  console.log(`Removed ${result.removed.length} copied skill(s) from ${result.directory}`);
  for (const { skill, reason } of result.kept) console.log(`  kept ${skill}: ${reason}`);
}

function cmdSkillsScan(args) {
  const scanRoot = args.path ? (isAbsolute(args.path) ? args.path : resolve(process.cwd(), args.path)) : null;
  const idx = discover(scanRoot);
  const incompleteCount = Object.values(idx).filter(skillIsIncomplete).length;
  const host = detectSkillHost();
  const scope = process.env.DIRF_SKILLS_SCOPE || "host";
  const scanned = scope === "all" ? "all home roots" : host ? `${host} home roots` : "agents, claude, and codex home roots";
  console.log(`Discovered ${Object.keys(idx).length} skill packages across project and ${scanned}${incompleteCount ? ` (${incompleteCount} incomplete)` : ""}.`);
  const clashes = skillClashes(scanRoot);
  if (clashes.length) {
    console.log(`\nSame-name skills with different content (${clashes.length}); DIRF binds the first path:`);
    for (const { name, paths } of clashes.slice(0, 20)) console.log(`  ${name}: ${paths.join(" | ")}`);
    if (clashes.length > 20) console.log(`  … and ${clashes.length - 20} more`);
  }
  const agentIdx = discoverAgents(scanRoot);
  const agentNames = Object.keys(agentIdx);
  console.log(`Discovered ${agentNames.length} installed agents${agentNames.length ? `: ${agentNames.slice(0, 12).join(", ")}${agentNames.length > 12 ? ", …" : ""}` : " — DIRF will offer its bundled defaults as a backup."}`);
  console.log("\nRegistry references resolved:");
  for (const ref of loadRegistry().skills || []) {
    const hit = idx[ref.name];
    const status = !hit ? "recommended (not installed)" : skillIsIncomplete(hit) ? "incomplete (not routable)" : "installed";
    const loc = hit ? ` -> ${hit.path}` : "";
    const invocation = hit ? (hit.invocation === "user" ? " [user-invoked — human-only]" : " [model-invoked]") : "";
    const missing = skillIsIncomplete(hit) ? ` [missing: ${missingSkillFiles(hit).join(", ") || "unknown"}]` : "";
    console.log(`  ${ref.name.padEnd(24)} ${status}${loc}${invocation}${missing}`);
  }
  const discoveredList = Object.values(idx);
  // The three counts partition the discovered total: incomplete packages are
  // excluded from both invocation counts, never double-counted.
  const userInvoked = discoveredList.filter((skill) => skill.invocation === "user" && !skillIsIncomplete(skill)).length;
  const routable = discoveredList.filter((skill) => skill.invocation !== "user" && !skillIsIncomplete(skill)).length;
  console.log(`\nInvocation: ${routable} model-invoked (agent-routable), ${userInvoked} user-invoked (human-only), ${incompleteCount} incomplete (not routable).`);
  const referrers = discoveredList.filter((skill) => skill.references?.length);
  if (referrers.length) {
    console.log("\nSkill-to-skill references (backticked /commands in bodies):");
    for (const skill of referrers) {
      const resolved = skill.references.map((ref) => `${ref} (${!idx[ref] ? "referenced, not installed" : skillIsIncomplete(idx[ref]) ? "incomplete" : "installed"})`).join(", ");
      console.log(`  ${skill.name} → ${resolved}`);
    }
  }
  const quality = discoveredList.map((skill) => ({ skill: skill.name, warnings: lintSkillMetadata(skill) })).filter((entry) => entry.warnings.length);
  if (quality.length) {
    console.log("\nSkill quality warnings (spec-level heuristics — read-only):");
    for (const { skill, warnings } of quality.slice(0, 20)) console.log(`  ${skill}: ${warnings.join("; ")}`);
    if (quality.length > 20) console.log(`  … and ${quality.length - 20} more skill(s) with warnings`);
  }
  const budget = tokenBudget(idx);
  console.log(`\nToken budget: ${budget.metadataTokens} tokens always loaded (metadata tier) · ${budget.eagerTokens} if every body were read (progressive disclosure saves ~${budget.savings}%).`);
  if (budget.skills > 35) console.log(`  ${budget.skills} skills exceeds the ~32-36 routing ceiling — consider a router skill or pruning.`);
}

function cmdExportPlaybooks() {
  writeFileSync(PLAYBOOKS, JSON.stringify(loadPlaybooks(), null, 2) + "\n", "utf-8");
  console.log(`Compatibility playbook JSON exported: ${PLAYBOOKS}`);
}

function resolveStateSlug(args, { touch = true } = {}) {
  const reference = args.slug || projectRoot(args.path || ".");
  return resolveProjectReference(reference, { explicitSlug: Boolean(args.slug), touch });
}

function resolveSummarySlug(args) {
  // Resolve an already registered identity. Path resolution with touch:false
  // can still migrate legacy state, which a read-only summary must not do.
  return resolveProjectReference(args.slug || deriveSlug(projectRoot(args.path)), { explicitSlug: true, touch: false });
}

function summaryOptions(args) {
  return { requirementsCursor: args.requirementsCursor, unresolvedWorkCursor: args.unresolvedWorkCursor };
}

function printAttemptSummary(summary, json) {
  if (json) { console.log(JSON.stringify(summary, null, 2)); return; }
  console.log(`DIRF task: ${summary.attempt.id}`);
  console.log(`Stage: ${summary.attempt.current_phase || "not started"} (${summary.attempt.lifecycle_state})`);
  console.log(`Mapping: ${summary.mapping.status}; evidence: ${summary.evidence_completeness}`);
  for (const [label, page, option] of [["Requirements", summary.requirements, "--requirements-cursor"], ["Unresolved work", summary.unresolved_work, "--unresolved-work-cursor"]]) {
    console.log(`${label}: ${page.items.length} shown, ${page.total} total, ${page.omitted} omitted`);
    for (const item of page.items) console.log(item.source
      ? `  ${item.source.requirement_id}: ${item.work_state}, ${item.verification}`
      : `  ${item.attempt_id}: ${item.summary}`);
    if (page.next_cursor) console.log(`Continue ${label.toLowerCase()} with ${option} ${page.next_cursor}`);
  }
  if (summary.warnings.length) console.log(`Warnings: ${[...new Set(summary.warnings.map(warning => warning.code))].join(", ")} (see JSON or attempt details)`);
  console.log(`Next: ${summary.next_action || "Read the referenced attempt details."}`);
}

function cmdStateSummary(args) {
  if (!args.attempt || args._.length) throw new Error("state summary requires --attempt <ID|UNIQUE_NAME>");
  if (args.full) throw new Error("state summary excludes full history; use state read-handoff for that detail");
  printAttemptSummary(attemptSummary(resolveSummarySlug(args), args.attempt, summaryOptions(args)), args.json);
}

function cmdStateWhich(args) {
  const target = projectRoot(args.path || ".");
  const resolved = resolveProject(target);
  if (!resolved) { console.log(`(no project registered for ${target})`); return; }
  // Branch context is load-bearing for resuming work across sessions — two
  // worktrees of one project can sit on different branches.
  const branch = gitOutput(target, ["branch", "--show-current"]);
  console.log(`${resolved.slug}  ->  ${storeProjectDir(resolved.slug)}`);
  console.log(`handoff: ${join(storeProjectDir(resolved.slug), "HANDOFF.md")}`);
  console.log(`branch: ${branch || "(detached HEAD)"}`);
}

function cmdStateList(args = {}) {
  const projects = listProjects();
  if (args.json) { console.log(JSON.stringify(projects, null, 2)); return; }
  if (!projects.length) { console.log("(no projects registered)"); return; }
  console.log("Registered projects:");
  for (const p of projects) console.log(`  ${p.slug}   last_seen ${p.last_seen}   ${p.name}`);
}

function cmdStateRegister(args) {
  const target = projectRoot(args.path || args._[0] || ".");
  const { slug, isNew } = registerProject(target);
  console.log(isNew ? `Registered: ${slug}` : `Already registered: ${slug}`);
  console.log(`  ${storeProjectDir(slug)}`);
}

function cmdStateLink(args) {
  if (!args.slug) { console.error("dirf state link requires --slug SLUG"); process.exit(2); }
  const target = projectRoot(args.path || args._[0] || ".");
  const { slug, isNew } = linkCheckout(args.slug, target);
  console.log(isNew ? `Linked: ${target} -> ${slug}` : `Already linked: ${slug}`);
  console.log(`  ${storeProjectDir(slug)}`);
}

function cmdStateReadHandoff(args) {
  const slug = resolveStateSlug(args);
  const state = projectHandoffContextState(slug);
  const md = state.handoff;
  if (state.needs_refresh) {
    console.log(`DIRF withheld the canonical handoff. ${state.attention} Read task ${state.related_attempt_id} at ${state.related_handoff_path}.`);
    return;
  }
  if (md === null) { console.error(`No HANDOFF.md for ${slug}`); process.exitCode = 1; return; }
  process.stdout.write(md);
}

function cmdStateWriteHandoff(args) {
  const slug = resolveStateSlug(args);
  let md;
  if (args.file === "-") {
    md = readFileSync(0, "utf8"); // stdin
  } else if (args.file) {
    md = readFileSync(args.file, "utf8");
  } else {
    console.error("usage: dirf state write-handoff [--path DIR|--slug S] --file FILE|-");
    process.exitCode = 2; return;
  }
  const { warning } = writeHandoff(slug, md);
  console.log(`Wrote canonical handoff for ${slug}`);
  if (warning) console.error(`Warning: ${warning}`);
}

function cmdStateListAttempts(args) {
  const slug = resolveStateSlug(args);
  const attempts = listAttemptsState(slug);
  if (args.json) {
    const contexts = attemptContextStates(slug);
    console.log(JSON.stringify(attempts.map((attempt) => publicAttemptForSlug(slug, attempt, contexts.get(attempt.id))), null, 2));
    return;
  }
  if (!attempts.length) { console.log("(no attempts saved)"); return; }
  console.log("Saved attempts:");
  for (const a of attempts) console.log(`  - ${a.id}  ${a.name}`);
}

function cmdStateGetAttempt(args) {
  const slug = resolveStateSlug(args);
  const id = args._[0];
  if (!id) { console.error("usage: dirf state get-attempt <id> [--path DIR|--slug S]"); process.exitCode = 2; return; }
  const a = getAttemptState(slug, id);
  if (args.json) { console.log(JSON.stringify(publicAttemptForSlug(slug, a), null, 2)); return; }
  console.log(`id: ${a.id}`);
  console.log(`name: ${a.name}`);
  console.log(`created_at: ${a.created_at}`);
  console.log(`folder: ${a.folder}`);
}

function currentExecutionFromEnv(env) {
  const harness = env.DIRF_HARNESS || (env.CODEX_THREAD_ID ? "codex" : null);
  const sessionId = env.DIRF_SESSION_ID || env.CODEX_THREAD_ID || null;
  if (!harness || !sessionId) return null;
  return {
    harness,
    sessionId,
    authorityToken: env.DIRF_ORCHESTRATOR_TOKEN || null,
    status: env.DIRF_EXECUTION_STATUS || "active",
  };
}

function shellLiteral(value) {
  return process.platform === "win32"
    ? `'${value.replaceAll("'", "''")}'`
    : `'${value.replaceAll("'", "'\\''")}'`;
}

function startupDetailLines(result) {
  const page = result.unresolved_work;
  const lines = [];
  if (page.total) {
    lines.push(`Unresolved work: ${page.items.length} of ${page.total} shown, ${page.omitted} omitted.`);
    lines.push(...page.items.map(row => `  ${row.kind}: ${row.attempt_id}${row.requirement_id ? ` ${row.requirement_id}` : ""}${row.kind === "decision" && row.phase ? ` "${row.phase.slice(0, 80)}"` : ""}${row.idle_days != null ? ` · idle ${row.idle_days}d` : ""} (see ${row.detail_ref.path})`));
    if (page.next_cursor) lines.push(`More: dirf state active --path ${shellLiteral(result.checkout)} --unresolved-work-cursor ${page.next_cursor} --json`);
  }
  // A requirement mapping is optional. Without one there is nothing to verify
  // here, so say that once instead of raising a warning code.
  const codes = new Set(result.warnings.map(warning => warning.code));
  const unmapped = codes.delete("mapping_missing");
  if (result.attempt?.current_phase && codes.delete("phase_mismatch")) {
    lines.push("Warning (phase_mismatch): the handoff names another stage. The stage shown here is right; the next record-progress corrects the handoff.");
  }
  if (codes.size) lines.push(`Warnings: ${[...codes].join(", ")} (see current summary).`);
  if (result.state === "active") {
    lines.push(unmapped
      ? "Evidence: unverified, because this task has no requirement mapping. A mapping is optional; this is not a problem to fix."
      : `Evidence: ${result.evidence_completeness}; related-checkpoint flags do not establish evidence completeness.`);
  }
  return lines;
}

const HOOK_EVENTS = ["SessionStart", "SubagentStart"];
// Configured checkouts only: an unconfigured or scratch folder must not be pushed into DIRF.
const HOOK_DIRECTIVE = "Required: this checkout uses DIRF. Before you edit, build, or do other tracked work, run `dirf state active` (or load the dirf skill) and follow its next action. Work outside a DIRF attempt is not tracked. A subagent reports the attempt id it worked under.";

function hookEvent(args) {
  const event = args.event ?? "SessionStart";
  if (!HOOK_EVENTS.includes(event)) throw new Error(`--event must be ${HOOK_EVENTS.join(" or ")}`);
  return event;
}

// A git checkout resolves from its top level. A configured non-git folder is
// found by walking up, so a file in a subfolder still belongs to it.
function guardProject(dir) {
  const top = gitOutput(dir, ["rev-parse", "--show-toplevel"]);
  if (top) {
    const project = resolveProject(top, { touch: false, migrate: false });
    return project ? { project, checkout: top } : null;
  }
  for (let current = dir; ; current = dirname(current)) {
    const project = resolveProject(current, { touch: false, migrate: false });
    if (project) return { project, checkout: current };
    if (dirname(current) === current) return null;
  }
}

// PreToolUse edit guard. It denies edits in a configured checkout that no attempt
// owns. It never blocks on its own failure: bad input or an error allows the edit.
function cmdStateGuard(args) {
  if (!args.hook) throw new Error("state guard runs as a host hook: dirf state guard --hook");
  let payload;
  try { payload = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  try {
    const file = payload?.tool_input?.file_path || payload?.tool_input?.notebook_path;
    const base = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    let dir = projectRoot(typeof file === "string" && file ? dirname(resolve(base, file)) : base);
    // A Write may create new folders: judge the edit by the nearest folder that exists.
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    const located = guardProject(dir);
    if (!located) return;
    const responsibility = checkoutSummary(located.project.slug, located.checkout).responsibility;
    if (responsibility.state !== "active") {
      const reason = responsibility.state === "conflict"
        ? "DIRF: more than one attempt claims this checkout. Ask the user which attempt owns it, then run `dirf resume <id>`."
        : "DIRF: no attempt owns this checkout. Run `dirf state active`, then `dirf build <name> \"<task>\"` for new work or `dirf resume <id>` for planned work, before you edit.";
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
      return;
    }
    // Ownership first, then the declared scope. An attempt may declare a
    // narrower boundary than its checkout (scope.paths); the guard enforces
    // it on top of ownership. Scope judgment fails open on malformed data.
    // The same resolve(base, file) as above: a relative path is relative to
    // the hook's cwd, not to the checkout.
    const target = typeof file === "string" && file ? resolve(base, file) : null;
    const scope = target ? scopeDecision(responsibility.attempt, target, located.checkout) : { allowed: true, reason: null };
    if (!scope.allowed) {
      const reason = `DIRF: ${scope.reason}. Declare the boundary again with \`dirf attempt scope ${responsibility.attempt.id} --paths "..."\` or clear it with \`--clear\`, or edit inside the declared paths.`;
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
    }
  } catch {
    // Fail open: a guard bug must not stop the host.
  }
}

// What the recorded stage means: whether its decision is already accepted,
// and whether it is the workflow's last one.
function phaseProgress(slug, attempt) {
  let state;
  // The summary already warns about a workflow or artifact it cannot read.
  try { state = attemptGateState(slug, attempt); } catch { return { phase_accepted: false, last_phase: false, completion_refused: false }; }
  const { phases, gates } = state;
  const gate = gates.find((item) => item.phase === attempt.current_phase);
  return {
    phase_accepted: gate?.kind === "decision" && gate.status === "accepted",
    last_phase: Boolean(phases.length) && attempt.current_phase === phases.at(-1),
    completion_refused: completionRefused(gates, attempt.current_phase),
  };
}

function stageText(active) {
  const notes = [...(active.phase_accepted ? ["accepted"] : []), ...(active.last_phase ? ["last stage"] : [])];
  return `${active.current_phase || "not recorded"}${notes.length ? ` (${notes.join(", ")})` : ""}`;
}

function cmdStateActive(args) {
  const event = args.hook ? hookEvent(args) : "SessionStart";
  const target = projectRoot(args.path || ".");
  // Every session start runs this command, so git answers both questions at once.
  const location = gitLocation(target);
  const project = resolveProject(target, { touch: false, migrate: false, commonDir: location.commonDir });
  const checkout = location.toplevel || target;
  if (!project) {
    if (args.unresolvedWorkCursor !== undefined) throw new Error("Cannot page unresolved work for an unconfigured checkout");
    const result = { schema_version: 1, state: "idle", configured: false, project: null, checkout };
    if (args.hook) {
      console.log(JSON.stringify({ hookSpecificOutput: {
        hookEventName: event,
        additionalContext: "DIRF is available, but this checkout is not configured. Run dirf setup before routing new work; do not borrow attempts or context from another project.",
      } }));
    } else if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log("DIRF idle: this checkout is not configured. Run dirf setup before routing new work.");
    return;
  }
  const current = checkoutSummary(project.slug, checkout, { unresolvedWorkCursor: args.unresolvedWorkCursor });
  const projectAttempts = current.attempts;
  const responsibility = current.responsibility;
  const execution = responsibility.attempt ? currentExecutionFromEnv(process.env) : null;
  if (execution?.authorityToken) observeAttempt(project.slug, responsibility.attempt.id, { ...execution, worktreePath: checkout });
  const attempts = responsibility.attempts.map((attempt) => ({
    id: attempt.id,
    name: attempt.name,
    current_phase: attempt.current_phase || null,
    responsibility_path: attempt.responsibility_path,
  }));
  const activeContext = responsibility.attempt
    ? attemptContextState(project.slug, responsibility.attempt.id, {
      bounded: true,
      attempts: projectAttempts,
      attempt: responsibility.attempt,
      readOnly: true,
    })
    : null;
  const active = responsibility.attempt ? {
    ...attempts[0],
    current_phase: current.summary.attempt.current_phase,
    ...phaseProgress(project.slug, responsibility.attempt),
    ...activeContext,
    workflow_path: existsSync(join(responsibility.attempt.folder, "README.md"))
      ? join(responsibility.attempt.folder, "README.md")
      : join(responsibility.attempt.folder, "workflow.json"),
    handoff_path: join(responsibility.attempt.folder, "HANDOFF.md"),
  } : null;
  const result = {
    schema_version: 1,
    state: responsibility.state,
    configured: true,
    project: project.slug,
    checkout,
    ...(active ? { attempt: active } : {}),
    ...(responsibility.state === "conflict" ? { attempts } : {}),
    unresolved_work: current.unresolved_work,
    warnings: (current.summary?.warnings || []).slice(0, 5),
    warnings_total: current.summary?.warnings.length || 0,
    warnings_omitted: Math.max(0, (current.summary?.warnings.length || 0) - 5),
    evidence_completeness: current.summary?.evidence_completeness || "unverified",
  };
  const sync = syncHint(project.slug, { checkout });
  if (sync) result.sync = sync;

  if (args.hook) {
    let additionalContext;
    if (result.state === "active") {
      additionalContext = active.needs_refresh
        ? active.related_task_requires_reconciliation
          ? active.related_task_relation === "conflict"
            ? `Two tasks point to different PR commits. Check the current PR commit, update the task that matches it, and stop or update task ${active.related_attempt_id}. Other handoff: ${active.related_handoff_path}`
            : `DIRF cannot tell which task matches the current PR version. Check or fetch the current PR commit, update the matching task, and stop or update task ${active.related_attempt_id}. Other handoff: ${active.related_handoff_path}`
          : `DIRF found newer work for the same pull request. Do not follow this task's old next step. Read task ${active.newer_attempt_id} at ${active.newer_handoff_path}, update this task, and continue only from the corrected next step.`
        : `DIRF already has work in this checkout. Continue task ${active.id} (${active.name}). Current stage: ${stageText(active)}. ${active.review_integrated ? `${active.attention} Next: ${MERGED_REVIEW_NEXT}` : `Next: ${active.next_action || "continue the current stage"}.`} Load ${active.workflow_path} and ${active.handoff_path} only if needed.`;
    } else if (result.state === "conflict") {
      additionalContext = `DIRF responsibility conflict in this checkout: ${attempts.map(({ id }) => id).join(", ")}. Stop and select the intended attempt explicitly; do not choose the latest.`;
    } else {
      additionalContext = "DIRF is available in this checkout, but no in-progress attempt is bound here. Route genuinely new work through DIRF; do not resume or duplicate unrelated planned, blocked, or other-checkout attempts.";
    }
    const details = startupDetailLines(result);
    if (active?.needs_refresh) additionalContext = `Related-checkpoint warning. ${additionalContext}`;
    if (details.length) additionalContext += `\n${details.join("\n")}`;
    if (sync) additionalContext += `\n${sync}`;
    additionalContext = `${HOOK_DIRECTIVE} ${additionalContext}`;
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } }));
    return;
  }
  if (args.json) { console.log(JSON.stringify(result, null, 2)); return; }
  if (result.state === "active") {
    console.log(`DIRF task: ${active.id} (${active.name})`);
    console.log(`Stage: ${stageText(active)}`);
    console.log(`Workflow: ${active.workflow_path}`);
    console.log(`Handoff: ${active.handoff_path}`);
    for (const line of startupDetailLines(result)) console.log(line);
    if (active.needs_refresh) {
      console.log(`Related-checkpoint warning: ${active.attention}`);
      if (active.related_task_requires_reconciliation) {
        console.log(`Next: Check the current PR commit, update the task that matches it, and stop or update task ${active.related_attempt_id}. Other handoff: ${active.related_handoff_path}`);
      } else {
        console.log(`Next: Read task ${active.newer_attempt_id} at ${active.newer_handoff_path} and replace this task's old next step before continuing.`);
      }
    } else if (active.review_integrated) {
      console.log(`Attention: ${active.attention}`);
      console.log(`Next: ${MERGED_REVIEW_NEXT}`);
    } else {
      console.log(`Next: ${active.next_action || "continue the current stage"}`);
      if (active.phase_accepted && active.last_phase && !active.completion_refused) console.log(`When the work is done, record progress once more, then run: dirf attempt complete ${active.id} --confirm`);
    }
  } else if (result.state === "conflict") {
    console.log(`DIRF conflict: ${attempts.map(({ id }) => id).join(", ")}`);
    for (const line of startupDetailLines(result)) console.log(line);
  } else {
    console.log("DIRF idle: available for new work; no in-progress attempt is bound to this checkout.");
    const planned = projectAttempts.filter((attempt) => attempt.tracked && attempt.status === "planned" && !handoffHasCompletionEvidence(readAttemptHandoffFile(project.slug, attempt.id) || ""));
    if (planned.length) {
      // Attempts are listed oldest first; show the newest few, newest first.
      const shown = planned.slice(-3).reverse();
      console.log(`Saved but not started: ${shown.length} of ${planned.length} shown. Start one only if it is this work: dirf resume <id>`);
      for (const attempt of shown) console.log(`  ${attempt.id} (${attempt.name})`);
    }
    for (const line of startupDetailLines(result)) console.log(line);
  }
  if (sync) console.log(sync);
}

function artifactProjection(slug, id) {
  const attempt = getAttemptState(slug, id);
  const artifacts = listAttemptArtifacts(slug, id);
  return {
    attempt_id: attempt.id,
    artifacts,
    governing: Object.fromEntries(ARTIFACT_TYPES.map((type) => [type, governingAttemptArtifact(attempt, type)])),
    governance_trace: Object.fromEntries(ARTIFACT_TYPES.map((type) => [type, explainGoverningArtifact(artifacts, type)])),
  };
}

async function cmdEvidence(args) {
  const sub = args._[0];
  if (sub !== "mutate") throw new Error('usage: dirf evidence mutate <attempt> [--command CMD] [--files a,b] [--seed N] [--max N] [--json]');
  const slug = resolveStateSlug(args, { touch: false });
  const id = args._[1];
  if (!id) throw new Error("usage: dirf evidence mutate <attempt> [--command CMD] [--files a,b] [--seed N] [--max N] [--json]");
  const attempt = getAttemptState(slug, id);
  const cwd = args.path || process.cwd();

  let command = args.command;
  if (!command) {
    const evidence = recordedEvidence(slug, id) || {};
    const recorded = Object.entries(evidence)
      .filter(([, e]) => e && typeof e.command === "string" && e.command && (e.exit === undefined || e.exit === 0))
      .sort(([a], [b]) => b.localeCompare(a));
    if (recorded.length) command = recorded[0][1].command;
  }
  if (!command) {
    throw new Error("no recorded exit-0 evidence command on this attempt — pass --command \"CMD\" (use --command explicitly to measure a command other than the recorded one)");
  }
  const explicitFiles = args.files ? String(args.files).split(",").map((f) => f.trim()).filter(Boolean) : undefined;
  const sources = collectSources(cwd, explicitFiles);
  const result = await runEvidenceMutation({
    command,
    cwd,
    sources,
    seed: args.seed === undefined ? 1 : Number(args.seed),
    max: args.max === undefined ? undefined : Number(args.max),
  });
  if (result.refused) {
    if (args.json) { console.log(JSON.stringify({ refused: true, reason: result.reason, warnings: result.warnings }, null, 2)); return; }
    console.log(`Refused: ${result.reason}`);
    for (const w of result.warnings || []) console.log(`  warning: ${w}`);
    return;
  }
  // Millisecond stamp plus random suffix: two runs in the same second must
  // never overwrite each other's artifact content or collide on the id.
  const artifactId = `evidence-mutation-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 17)}-${randomBytes(2).toString("hex")}`;
  const scorePct = result.score === null ? "n/a" : `${Math.round(result.score * 100)}%`;
  const meta = {
    id: artifactId,
    type: "research",
    path: `artifacts/${artifactId}.json`,
    title: `Advisory evidence mutation score: ${scorePct} (${result.killed}/${result.ran} caught)`,
    command,
    seed: result.seed,
    planted: result.planted,
    invalid: result.invalid,
    killed: result.killed,
    survived: result.survived,
    timeout_killed: result.timeoutKilled,
    score: result.score,
    score_without_timeout_kills: result.scoreWithoutTimeoutKills,
    digest: mutationDigest(result),
    advisory: true,
    // The durable record keeps the survivors: the summary tells a reader to
    // read them, so they must survive the console.
    survivors: result.survivors,
    warnings: result.warnings,
    summary: `Advisory mutation check — never a gate. Planted ${result.planted} single-edit defects in temp copies; the evidence command caught ${result.killed}, ${result.survived} survived, ${result.invalid} invalid edits. Only a reader can tell a real gap from an equivalent edit; read the survivors in this artifact before acting.`,
  };
  const artifactPath = join(storeProjectDir(slug), "attempts", attempt.id, "artifacts", `${artifactId}.json`);
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, JSON.stringify(meta, null, 2));
  recordAttemptArtifact(slug, id, meta);
  if (args.json) {
    console.log(JSON.stringify({ artifact: artifactId, ...meta }, null, 2));
    return;
  }
  console.log(`Advisory mutation check (never a gate)`);
  console.log(`  command: ${command}`);
  console.log(`  planted: ${result.planted}   killed: ${result.killed}   survived: ${result.survived}   invalid: ${result.invalid}`);
  console.log(`  score: ${scorePct}${result.timeoutKilled ? ` (timeout-killed: ${result.timeoutKilled}, score without them: ${Math.round((result.scoreWithoutTimeoutKills ?? 0) * 100)}%)` : ""}`);
  for (const r of result.results.filter((r) => r.outcome === "survived")) {
    console.log(`  survived: ${r.defect.path}: ${JSON.stringify(r.defect.find)} -> ${JSON.stringify(r.defect.replace)} (${r.defect.why})`);
  }
  console.log(`  artifact: ${artifactId} recorded (advisory research artifact — accept nothing unless a reader explains the survivors)`);
}

function cmdArtifact(args) {
  const slug = resolveStateSlug(args);
  const action = args._[0];
  const id = args._[1];
  if (!id || !["list", "record", "add", "accept"].includes(action)) {
    throw new Error("usage: dirf artifact <list|record|accept> <attempt> [artifact-id] [--file metadata.json] [--json]");
  }

  if (action === "record" || action === "add") {
    if (!args.file) throw new Error("artifact record requires --file metadata.json");
    const source = args.file === "-" ? readFileSync(0, "utf8") : readFileSync(args.file, "utf8");
    let artifact;
    try { artifact = JSON.parse(source); }
    catch { throw new Error(`artifact metadata must contain valid JSON: ${args.file}`); }
    recordAttemptArtifact(slug, id, artifact);
  } else if (action === "accept") {
    const artifactId = args._[2];
    if (!artifactId) throw new Error("usage: dirf artifact accept <attempt> <artifact-id>");
    // Advisory artifacts (mutation scores) must stay advisory: accepting one
    // inside an attempt whose gates bind type "research" could hijack the
    // governing artifact, so accepting one needs an explicit override.
    // `advisory` lives in the artifact's content file, not the attempt record.
    const recorded = (getAttemptState(slug, id).artifacts || []).find((a) => a.id === artifactId);
    if (recorded?.path) {
      let advisory = false;
      try {
        const content = JSON.parse(readFileSync(join(storeProjectDir(slug), "attempts", getAttemptState(slug, id).id, ...recorded.path.split("/")), "utf8"));
        advisory = Boolean(content.advisory);
      } catch {}
      if (advisory && !args.allowAdvisory) {
        throw new Error(`${artifactId} is marked advisory (advisory mutation score) — accepting it can make it the governing research artifact of this attempt's decision gates. Only accept it if a reader has explained every survivor; pass --allow-advisory to accept it anyway.`);
      }
      if (advisory && !args.json) {
        console.log(`Accepted advisory artifact ${artifactId} via --allow-advisory.`);
      }
    }
    acceptAttemptArtifact(slug, id, artifactId);
  }

  const projection = artifactProjection(slug, id);
  if (args.json) {
    console.log(JSON.stringify(projection, null, 2));
    return;
  }
  if (!projection.artifacts.length) {
    console.log("(no artifacts recorded)");
    return;
  }
  console.log(`Artifacts for ${projection.attempt_id}:`);
  for (const artifact of projection.artifacts) {
    const status = artifact.accepted_at ? "accepted" : "recorded";
    const governing = projection.governing[artifact.type]?.id === artifact.id ? ` · governing: ${artifact.id}` : "";
    console.log(`  - ${artifact.id}  ${artifact.type}  ${status}  ${artifact.path}${governing}`);
  }
  for (const [type, trace] of Object.entries(projection.governance_trace)) {
    if (!trace.governing) continue;
    const superseded = trace.superseded.length
      ? `; superseded: ${trace.superseded.map(({ id, by }) => `${id} by ${by.join(", ")}`).join("; ")}`
      : "";
    console.log(`  ${type}: ${trace.governing.id} selected by ${trace.selected_by}; candidates: ${trace.candidates.join(", ")}${superseded}`);
  }
}

// Deterministic gate evidence. --run makes the CLI execute the command itself
// and record the exit code plus an output digest: the gate opens on a fact the
// CLI captured, not on a claim the model typed. Built-in check gates execute
// inside DIRF (no shell at all). Legacy --evidence text stays compatible but
// marks the attempt unaudited (derived in state.js attemptAudit).
const RUN_OUTPUT_STORED_CHARS = 4000;

function captureRun(command) {
  const result = spawnSync(command, { shell: true, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  // The digest always covers the full capture; the stored tail is bounded so
  // a chatty command cannot bloat attempt.json.
  const stored = output.length > RUN_OUTPUT_STORED_CHARS ? output.slice(-RUN_OUTPUT_STORED_CHARS) : output;
  return {
    exit: result.status === null ? 1 : result.status,
    output: stored,
    output_sha256: createHash("sha256").update(output).digest("hex"),
    ...(output.length > RUN_OUTPUT_STORED_CHARS ? { truncated: true } : {}),
  };
}

function gateEvidenceForPhase(slug, id, phase, args) {
  const gate = workflowGates(slug, id)[phase];
  if (gate?.check) {
    const result = runBuiltinCheck(slug, id, gate.check);
    if (!result.ok) throw new Error(`Built-in check "${gate.check}" failed — the gate stays pending:\n${result.output}`);
    return { command: `builtin:${gate.check}`, mode: "builtin", check: gate.check, ok: true, exit: 0, output: result.output };
  }
  if (args.run) {
    const captured = captureRun(args.run);
    if (captured.exit !== 0) {
      throw new Error(`Recorded run exited ${captured.exit} — the gate stays pending: ${args.run}\n${captured.output.slice(-800)}`);
    }
    return { ...captured, command: args.run, mode: "run" };
  }
  return args.evidence ? { command: args.evidence, output: args.output } : undefined;
}

// Deterministic recorder identity for gate records: the agent harness that
// executed the command. Sourced from the explicit DIRF_* overrides
// (DIRF_HARNESS / DIRF_SESSION_ID / DIRF_MODEL — a superset of what attempt
// observe trusts) and session-scoped harness env markers: CODEX_THREAD_ID
// for codex; CLAUDECODE or CLAUDE_CODE_ENTRYPOINT for claude; CURSOR_AGENT
// or CURSOR_TRACE_ID for cursor. ANTHROPIC_MODEL fills the model when the
// host exports it. Persistent configuration variables (e.g. CODEX_HOME) are
// deliberately not markers: a machine's setup is not the executor. Null when
// the host provides nothing.
// Resolution order is explicit-over-detected: DIRF_HARNESS wins, then known
// harness env markers, then the dot-folder scan (project + global). Model and
// session come from env only — DIRF never guesses them.
function envHarnessMarker(env) {
  if (env.CODEX_THREAD_ID) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) return "cursor";
  return null;
}

function recorderIdentityFromEnv(env, detected = { project: [], global: [] }) {
  const installed = [...new Set([...(detected.project || []), ...(detected.global || [])])].sort();
  const harness = env.DIRF_HARNESS || envHarnessMarker(env) || (installed.length ? installed.join("+") : null);
  const sessionId = env.DIRF_SESSION_ID || env.CODEX_THREAD_ID || null;
  const model = env.DIRF_MODEL || env.ANTHROPIC_MODEL || null;
  if (!harness && !sessionId && !model) return null;
  const who = `${harness || "unknown"}${sessionId ? `/${sessionId}` : ""}`;
  return model ? `${who} on ${model}` : who;
}

// A phase that needs captured verification but holds only text someone typed.
function typedEvidenceOnly(slug, id, attempt, phase) {
  const gate = workflowGates(slug, id)[phase];
  const record = attempt.evidence?.[phase];
  return Boolean(gate && gateNeedsCapture(gate) && record && record.exit === undefined && record.mode !== "builtin");
}

function cmdAttempt(args) {
  // Attempt mutations serialize in the project lock. Avoid racing on the
  // shared registry's last_seen before those operations acquire their lock.
  const slug = resolveStateSlug(args, { touch: false });
  const action = args._[0];
  const id = args._[1];
  if (!action) throw new Error("usage: dirf attempt <start-tracking|start|assign|advance|block|abandon|close|reopen|complete|link|scope|observe|gate|sync-from-handoff> <id> [options]");
  if (action === "sync-from-handoff") {
    // One attempt, or the whole project when no id is given. Backfills
    // attempt.json status from completion evidence in HANDOFF.md.
    const ids = id ? [id] : listAttemptsState(slug).map((attempt) => attempt.id);
    const outcomes = ids.map((attemptId) => syncAttemptFromHandoff(slug, attemptId));
    if (args.json) {
      console.log(JSON.stringify(outcomes.map((o) => ({ id: o.id, name: o.name, status: o.status, changed: o.changed, reason: o.reason || null })), null, 2));
      return;
    }
    for (const o of outcomes) {
      console.log(o.changed ? `${o.id}: → done (completed ${o.completed_at})` : `${o.id}: unchanged (${o.reason})`);
    }
    console.log(`Backfilled ${outcomes.filter((o) => o.changed).length} of ${outcomes.length} attempt(s) from handoff evidence.`);
    return;
  }
  if (!id) throw new Error("usage: dirf attempt <start-tracking|start|assign|advance|block|abandon|close|reopen|complete|link|scope|observe|gate|sync-from-handoff> <id> [options]");
  let result;
  let extra = null;
  const leaving = action === "advance" ? getAttemptState(slug, id).current_phase : null;
  if (action === "start-tracking") result = startTrackingAttempt(slug, id);
  else if (action === "link") result = linkAttemptWorktree(slug, id, args.worktree);
  else if (action === "scope") {
    // Declare (or clear) the attempt's edit boundary before work starts.
    // Comma-separated globs, judged by the opt-in edit guard relative to the
    // owned checkout. See src/scope.js for the matching grammar.
    if (!args.clear && args.paths === undefined) {
      throw new Error([
        'usage: dirf attempt scope <id> --paths "PATTERN,..." | --clear',
        "Patterns are relative to the checkout. A comma separates patterns: write ? for a comma inside a name (a?b.js), and ./ before a name that starts with -- (./--name).",
      ].join("\n"));
    }
    if (args.clear && args.paths !== undefined) {
      throw new Error("dirf attempt scope takes either --paths or --clear, not both");
    }
    // An empty entry (a trailing comma) names nothing and is dropped.
    const paths = args.clear ? [] : String(args.paths).split(",").map((item) => item.trim()).filter(Boolean);
    if (!args.clear && !paths.length) {
      throw new Error("--paths requires at least one non-empty path pattern");
    }
    result = setAttemptScope(slug, id, paths);
  }
  else if (action === "close") {
    const list = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
    result = updateAttemptLifecycle(slug, id, "close", {
      outcome: args.outcome || "shipped",
      prs: list(args.prs).map((value) => Number(value.replace(/^#/, ""))),
      commits: list(args.commits),
      note: args.evidence || args.reason,
      verifiedBy: "manual",
    });
  }
  else if (action === "observe") {
    const owner = currentExecutionFromEnv(process.env);
    if (!owner) throw new Error("attempt observe requires trusted harness identity in DIRF_HARNESS and DIRF_SESSION_ID (or CODEX_THREAD_ID)");
    if (!owner.authorityToken) throw new Error("attempt observe requires DIRF_ORCHESTRATOR_TOKEN from the trusted harness adapter");
    let snapshot = {};
    if (args.file) {
      try { snapshot = JSON.parse(readFileSync(args.file, "utf8")); }
      catch { throw new Error(`execution snapshot must contain valid JSON: ${args.file}`); }
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("execution snapshot must be a JSON object");
    }
    result = observeAttempt(slug, id, {
      ...owner,
      status: args.executionStatus || snapshot.status || owner.status,
      worktreePath: args.worktree || checkoutRoot(projectRoot(args.path || ".")),
      observedAt: args.observedAt,
      transferReason: args.transferReason,
      ...(snapshot.children !== undefined ? { children: snapshot.children } : {}),
    });
  }
  else if (action === "gate") {
    const phase = args._[2];
    const decision = args._[3];
    if (!phase || !decision) throw new Error('usage: dirf attempt gate <id> <phase> accept|deny [--comment "..."]');
    const detected = detectHarnesses(projectRoot(args.path || "."));
    result = updateAttemptLifecycle(slug, id, "gate", { phase, decision, comment: args.comment, worker: args.worker, recordedBy: recorderIdentityFromEnv(process.env, detected) });
  } else if (action === "advance" && args.auto) {
    // Guard before autoAdvance runs: throwing after it would leave the
    // auto-advanced lifecycle writes in place behind a failed command.
    if (args.run) {
      throw new Error(`--run cannot be combined with --auto: auto-advance cannot capture a per-phase run. Advance the gated phase once with --run, then use --auto.`);
    }
    const outcome = autoAdvance(slug, id, {
      strict: args.strict,
      evidence: args.evidence ? { command: args.evidence, output: args.output } : undefined,
    });
    result = outcome.attempt;
    extra = { advanced: outcome.advanced, stopped_at_gate: outcome.stopped_at_gate };
  } else {
    let evidence;
    if (action === "advance") {
      const attempt = getAttemptState(slug, id);
      evidence = gateEvidenceForPhase(slug, id, attempt.current_phase, args);
    } else if (action === "complete") {
      const phases = attemptPhases(slug, id);
      evidence = gateEvidenceForPhase(slug, id, phases.at(-1), args);
    } else if (args.run) {
      throw new Error(`--run applies to attempt advance and attempt complete, not "${action}"`);
    }
    result = updateAttemptLifecycle(slug, id, action, {
      worker: args.worker,
      reason: args.reason || args._[2],
      authorityToken: action === "abandon" ? process.env.DIRF_ORCHESTRATOR_TOKEN : undefined,
      confirm: args.confirm,
      evidence,
      strict: args.strict,
      wait: args.wait,
    });
  }
  if (leaving && result.current_phase !== leaving && typedEvidenceOnly(slug, id, result, leaving)) {
    console.error(`Warning: "${leaving}" was crossed with typed --evidence, so this attempt can no longer be completed. Use --run "<command>" on verify gates. To finish this one, close it with its proof: dirf attempt close ${result.id} --evidence "..."`);
  }
  if (args.json) {
    const publicResult = publicAttemptForSlug(slug, result);
    console.log(JSON.stringify(extra ? { ...publicResult, ...extra } : publicResult, null, 2));
    return;
  }
  let line = `Updated ${result.id}: ${result.status}`;
  if (action === "advance" && !extra?.advanced) line += ` · stage: ${result.current_phase}`;
  if (extra?.advanced) line += ` · auto-advanced ${extra.advanced} phase(s) → ${result.current_phase}`;
  if (extra?.stopped_at_gate) line += ` · stopped at gate "${extra.stopped_at_gate}"`;
  console.log(line);
}

function cmdSettings(args) {
  if (args._[0] === "get") { console.log(JSON.stringify(readSettings(), null, 2)); return; }
  if (args._[0] !== "set") throw new Error("usage: dirf settings <get|set> [options]");
  const patch = {};
  if (args.staleDays !== undefined) patch.stale_worktree_days = args.staleDays;
  if (args.staleProjectDays !== undefined) patch.stale_project_days = args.staleProjectDays;
  if (args.staleAttemptDays !== undefined) patch.stale_attempt_days = args.staleAttemptDays;
  if (args.archiveReminderDays !== undefined) patch.archive_reminder_days = args.archiveReminderDays;
  if (args.dirfCliPath !== undefined) patch.dirf_cli_path = args.dirfCliPath;
  console.log(JSON.stringify(writeSettings(patch), null, 2));
}

function cmdWorktree(args) {
  const slug = resolveStateSlug(args);
  const action = args._[0];
  const path = args.worktree || args._[1];
  let result;
  const binStore = join(storeProjectDir(slug), "worktree-bin");
  const print = (value, text) => console.log(args.json ? JSON.stringify(value, null, 2) : text);
  if (action === "janitor") {
    const plan = planJanitor(inspectProjectWorktrees(slug), { shedDays: args.shedDays, removeDays: args.removeDays, sizes: args.sizes !== false, branches: args.branches !== false });
    if (args.apply) plan.applied = applyJanitor(plan, { store: binStore, only: args.only });
    print(plan, formatJanitorReport(plan));
    if (plan.applied?.errors.length) process.exitCode = 1;
    return;
  }
  if (action === "bin") {
    const receipts = listBin(binStore);
    return print(receipts, formatBinReport(receipts));
  }
  if (action === "restore") {
    const receipt = restoreFromBin(binStore, args._[1]);
    return print(receipt, `Restored ${receipt.path} on ${receipt.restored_as}. Its dependencies were deleted when it was binned; install them again.`);
  }
  if (action === "purge") {
    const purge = purgeBin(binStore, { keepDays: args.keepDays, apply: args.apply });
    print(purge, formatPurgeReport(purge));
    if (purge.errors.length) process.exitCode = 1;
    return;
  }
  if (action === "list") result = inspectProjectWorktrees(slug);
  else if (action === "archive") result = archiveWorktree(slug, path);
  else if (action === "remind") result = remindArchivedWorktree(slug, path);
  else if (action === "remove") result = removeArchivedWorktree(slug, path, { approved: args.approved });
  else throw new Error("usage: dirf worktree <list|janitor|bin|restore|purge|archive|remind|remove> [path|id]");
  console.log(JSON.stringify(result, null, 2));
}

function cmdStateImportHandoff(args) {
  const target = projectRoot(args.path || ".");
  // Resolve the slug WITHOUT tripping the newer-local-HANDOFF conflict check that
  // resolveProject would surface — import-handoff is the RESOLUTION of that
  // conflict, so it must reach the promotion step even from the conflict state.
  // registerProject is idempotent and never throws on handoff conflicts.
  const slug = args.slug ? resolveStateSlug(args) : registerProject(target).slug;
  if (!slug) throw new Error(`DIRF has no project registered for ${target}. Run: dirf setup "${target}"`);
  if (!args.force) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`Promote local HANDOFF.md into the store for ${slug}? [y/N] `, (answer) => {
      rl.close();
      if (!/^y/i.test(answer.trim())) { console.log("aborted"); return; }
      const { warning } = importHandoff(target, slug, { force: true });
      console.log(`Promoted local HANDOFF.md for ${slug}`);
      if (warning) console.error(`Warning: ${warning}`);
    });
  } else {
    const { warning } = importHandoff(target, slug, { force: true });
    console.log(`Promoted local HANDOFF.md for ${slug}`);
    if (warning) console.error(`Warning: ${warning}`);
  }
}

function cmdStateMigrateCleanup(args) {
  const target = projectRoot(args.path || ".");
  const { removed } = migrateCleanup(target);
  console.log(removed ? `Removed ${removed} migration backup(s) under ${target}` : "No migration backups to remove.");
}

// ─── Portfolio (`dirf portfolio`, `dirf project`, `dirf export obsidian|graphify`) ──
// Cross-project view of the central store. `dirf portfolio --json` is the
// machine-readable backbone (also consumable by the flow-board app); the
// exports render it into human-facing artifacts.

function formatPortfolioSummary(snapshot) {
  const parts = [];
  for (const status of ["active", "idle", "completed", "stale", "archived", "empty"]) {
    const n = snapshot.summary[status] || 0;
    if (n) parts.push(`${n} ${status}`);
  }
  return parts.length ? parts.join(", ") : "no projects";
}

function cmdPortfolio(args) {
  const snapshot = portfolioSnapshot();
  if (args.json) { console.log(JSON.stringify(snapshot, null, 2)); return; }
  console.log(`DIRF portfolio — ${snapshot.summary.projects} project(s), staleness threshold ${snapshot.stale_project_days}d`);
  console.log("");
  for (const project of snapshot.projects) {
    const a = project.attempts;
    const activity = project.days_since_activity === null ? "—" : `${project.days_since_activity}d`;
    const explicit = project.explicit_status ? ` (${project.explicit_status})` : "";
    console.log(`  ${project.status.padEnd(9)}${explicit.padEnd(11)} ${project.slug.padEnd(30)} ${project.name.padEnd(20)} attempts ${a.tracked}/${a.total}  last ${activity}`);
  }
  console.log("");
  console.log(`Summary: ${formatPortfolioSummary(snapshot)}`);
}

// ─── Board and cleanup (`dirf board`, `dirf cleanup`) ─────────────────────────
// One project's open attempts and their PRs, and a dry-run-first cleanup that
// merges reviewed PRs and closes shipped attempts only with --apply.

function boardTarget(args) {
  // Read-only: never registers, migrates, or touches the project.
  const slug = resolveSummarySlug(args);
  const checkout = args.path ? projectRoot(args.path) : (args.slug ? null : process.cwd());
  return { slug, checkout };
}

function cmdBoard(args) {
  const { slug, checkout } = boardTarget(args);
  const board = boardSnapshot(slug, { checkout });
  console.log(args.json ? JSON.stringify(board, null, 2) : formatBoard(board));
}

function lineReader() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  return {
    ask: async (question) => {
      process.stdout.write(question);
      const next = await lines.next();
      if (!process.stdin.isTTY) process.stdout.write("\n");
      return next.done ? "" : next.value;
    },
    close: () => rl.close(),
  };
}

async function cmdCleanup(args) {
  const { slug, checkout } = boardTarget(args);
  const board = boardSnapshot(slug, { checkout });
  const actions = cleanupPlan(board);
  if (!args.apply) {
    if (args.json) { console.log(JSON.stringify({ applied: false, github: board.github, actions }, null, 2)); return; }
    if (!board.github.available) console.log(`GitHub: unavailable (${board.github.reason}); only attempt actions are listed.`);
    console.log(formatCleanupPlan(actions));
    return;
  }
  if (!actions.length) { console.log(args.json ? JSON.stringify({ applied: true, results: [] }, null, 2) : "Nothing to clean up."); return; }
  if (!args.json) console.log(formatCleanupPlan(actions, { apply: true }));
  const reader = args.yes ? null : lineReader();
  try {
    const results = await applyCleanup(slug, actions, {
      checkout: checkout || board.project.main_path,
      ask: reader ? reader.ask : async () => "",
      yes: Boolean(args.yes),
      authorityToken: process.env.DIRF_ORCHESTRATOR_TOKEN,
      log: args.json ? () => {} : console.log,
    });
    if (args.json) { console.log(JSON.stringify({ applied: true, results }, null, 2)); return; }
    const counts = {};
    for (const result of results) counts[result.result] = (counts[result.result] || 0) + 1;
    console.log(`Done: ${Object.entries(counts).map(([key, value]) => `${value} ${key}`).join(", ")}.`);
    if (counts.failed) process.exitCode = 1;
  } finally {
    reader?.close();
  }
}

async function cmdSync(args) {
  const { slug, checkout } = boardTarget(args);
  const sinceDays = args.sinceDays === undefined ? undefined : Number(args.sinceDays);
  if (sinceDays !== undefined && (!Number.isInteger(sinceDays) || sinceDays < 1)) throw new Error("--since-days must be a positive whole number");
  const snapshot = syncSnapshot(slug, { checkout, ...(sinceDays ? { sinceDays } : {}) });
  if (!args.apply) {
    console.log(args.json ? JSON.stringify({ applied: false, ...snapshot }, null, 2) : formatSync(snapshot));
    return;
  }
  if (!args.json) console.log(formatSync(snapshot, { apply: true }));
  const results = await applySync(slug, snapshot, {
    checkout: checkout || snapshot.project.main_path,
    log: args.json ? () => {} : console.log,
  });
  if (args.json) { console.log(JSON.stringify({ applied: true, ...snapshot, results }, null, 2)); return; }
  const counts = {};
  for (const result of results) counts[result.result] = (counts[result.result] || 0) + 1;
  console.log(results.length ? `Done: ${Object.entries(counts).map(([key, value]) => `${value} ${key}`).join(", ")}.` : "Done: no attempt to close.");
  if (counts.failed) process.exitCode = 1;
}

function cmdProject(args) {
  const action = args._[0];
  if (!action) throw new Error("usage: dirf project <complete|reopen|archive|status> [--slug S|--path DIR]");
  const slug = resolveStateSlug(args);
  if (action === "status") {
    const entry = portfolioSnapshot().projects.find((p) => p.slug === slug);
    if (!entry) throw new Error(`Unknown DIRF project ${slug}`);
    const work = projectWorkSnapshot(slug);
    if (args.json) { console.log(JSON.stringify(work, null, 2)); return; }
    console.log(`status: ${entry.status}${entry.explicit_status ? ` (explicit ${entry.explicit_status})` : " (derived)"}`);
    console.log(`work: ${Object.entries(work.summary).filter(([key]) => key !== "total").map(([key, value]) => `${key}: ${value}`).join(", ")}`);
    for (const attempt of work.attempts.filter(({ live_state }) => !["completed", "shipped", "planned", "historical"].includes(live_state))) {
      const owner = attempt.execution ? ` · ${attempt.execution.harness}:${attempt.execution.session_id}` : "";
      const location = attempt.worktree_path ? ` · ${attempt.worktree_path}${attempt.execution?.branch ? ` [${attempt.execution.branch}]` : ""}` : "";
      console.log(`  ${attempt.live_state.padEnd(10)} ${attempt.id}  ${attempt.name}${owner}${location}`);
      for (const child of attempt.execution?.children || []) {
        const blocker = child.blocker ? ` · blocker: ${child.blocker}` : "";
        console.log(`    child ${child.status.padEnd(9)} ${child.harness}:${child.session_id} · ${child.assignment}${blocker}`);
      }
      if (attempt.abandonment_reason) console.log(`    abandoned: ${attempt.abandonment_reason}`);
      if (attempt.handoff_path) console.log(`    handoff: ${attempt.handoff_path}`);
      if (attempt.next_action) console.log(`    next: ${attempt.next_action}`);
    }
    if (work.continuation) console.log(`continue: ${work.continuation.handoff_path}${work.continuation.next_action ? ` · ${work.continuation.next_action}` : ""}`);
    return;
  }
  if (action === "complete") { setProjectStatus(slug, "complete"); console.log(`Marked ${slug} complete (explicit).`); return; }
  if (action === "archive") { setProjectStatus(slug, "archived"); console.log(`Archived ${slug} (explicit).`); return; }
  if (action === "reopen") { setProjectStatus(slug, null); console.log(`Reopened ${slug} — status is derived again.`); return; }
  throw new Error("usage: dirf project <complete|reopen|archive|status> [--slug S|--path DIR]");
}

// Locate the active Obsidian vault from its config registry (obsidian.json
// lists all vaults; the one with "open": true is the live target). Returns
// null when Obsidian isn't configured — callers then require --out.
function defaultObsidianVault() {
  const configs = [];
  if (process.env.APPDATA) configs.push(join(process.env.APPDATA, "obsidian", "obsidian.json"));
  configs.push(join(homedir(), ".config", "obsidian", "obsidian.json"));
  for (const config of configs) {
    if (!existsSync(config)) continue;
    try {
      const data = JSON.parse(readFileSync(config, "utf8"));
      const vaults = Object.values(data.vaults || {});
      const open = vaults.find((v) => v.open) || vaults[0];
      if (open?.path && existsSync(open.path)) return open.path;
    } catch { /* malformed config: keep probing */ }
  }
  return null;
}

function cmdExportObsidian(args) {
  const outDir = args.out ? resolve(args.out) : defaultObsidianVault();
  if (!outDir) throw new Error("No Obsidian vault found. Pass --out <folder> to export anywhere.");
  const written = exportObsidian(portfolioSnapshot(), { outDir });
  console.log(`Obsidian portfolio exported to ${join(outDir, "DIRF Portfolio")}`);
  for (const file of written) console.log(`  ${file}`);
}

// The graphify CLI renders graph.json into an interactive HTML graph. Prefer
// PATH resolution, then the common per-user install location (~/.local/bin).
function graphifyCli() {
  const candidates = ["graphify", join(homedir(), ".local", "bin", "graphify")];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true, stdio: "ignore" });
      return candidate;
    } catch { /* keep probing */ }
  }
  return null;
}

function cmdExportGraphify(args) {
  const outDir = args.out ? resolve(args.out) : join(storeHome(), "export");
  const result = exportGraphify(portfolioSnapshot(), { outDir });
  console.log(`Graphify export: ${result.graphPath}`);
  console.log(`  ${result.nodeCount} nodes, ${result.edgeCount} edges`);
  if (args.skipRender) { console.log("Skipped HTML render (--skip-render)."); return; }
  const cli = graphifyCli();
  if (!cli) {
    console.log(`No graphify CLI found on PATH. Render manually:\n  graphify cluster-only ${result.graphDir} --no-label`);
    return;
  }
  try {
    // cluster-only re-clusters graph.json deterministically (Louvain) and writes
    // graph.html + GRAPH_REPORT.md; --no-label keeps community naming LLM-free.
    execFileSync(cli, ["cluster-only", result.graphDir, "--graph", result.graphPath, "--no-label"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    console.log(`Rendered: ${join(result.graphDir, "graph.html")}`);
    console.log(`Report: ${join(result.graphDir, "GRAPH_REPORT.md")}`);
  } catch (error) {
    console.log(`graphify render failed: ${error.stderr?.trim() || error.message}`);
    console.log(`Graph data is ready at ${result.graphPath}; render manually with:\n  graphify cluster-only ${result.graphDir} --no-label`);
  }
}

// `dirf notice` — a non-derailing side-observation channel. Park anything NOT
// the current task (a side bug, a doc staleness, a "fix later") without acting
// on it or polluting HANDOFF.md. Default target: the checkout owner.

function cmdNoticeAppend(args, text) {
  const slug = resolveStateSlug(args);
  const opts = { checkoutPath: projectRoot(args.path) };
  if (args.project) opts.project = true;
  if (args.attempt) opts.attemptId = args.attempt;
  const { n, ts, file } = appendObservation(slug, text, opts);
  const scope = args.project ? "project" : (args.attempt || "current attempt");
  console.log(`Noted #${n} (${scope}) at ${ts}`);
  console.log(`  ${text}`);
}

function cmdNoticeList(args) {
  const slug = resolveStateSlug(args);
  const opts = { checkoutPath: projectRoot(args.path) };
  if (args.project) opts.project = true;
  if (args.attempt) opts.attemptId = args.attempt;
  const entries = listObservations(slug, opts);
  const scope = args.project ? "project" : (args.attempt || "current attempt");
  if (!entries.length) { console.log(`(no observations for ${scope})`); return; }
  console.log(`Observations (${scope}):`);
  for (const e of entries) console.log(`  ${e.n}. ${e.ts} — ${e.text}`);
}

function cmdNoticePromote(args, entryN) {
  const slug = resolveStateSlug(args);
  const opts = { checkoutPath: projectRoot(args.path) };
  if (args.attempt) opts.attemptId = args.attempt;
  const n = Number(entryN);
  if (!Number.isInteger(n) || n < 1) { console.error("usage: dirf notice promote <N> [--attempt ID]"); process.exitCode = 2; return; }
  const { promoted, from, text } = promoteObservation(slug, n, opts);
  console.log(`Promoted #${promoted} from ${from} to project-level.`);
  console.log(`  ${text}`);
}

function cmdRecordProgress(args) {
  const message = args._.join(" ") || "Progress made";
  const target = projectRoot(args.path);

  try {
    let requirementUpdate;
    if (args.requirementUpdateFile !== undefined) {
      try { requirementUpdate = JSON.parse(readFileSync(resolve(args.requirementUpdateFile), "utf8")); }
      catch (error) { throw new Error(`Requirement update file must be readable JSON: ${error.message}`); }
      if (!args.attempt) throw new Error("--requirement-update-file requires --attempt <ID|UNIQUE_NAME>");
    }
    // Progress owns its own project lock. Avoid the normal last_seen registry
    // write here so concurrent checkpoints cannot race before serialization.
    if (args.requirementUpdateFile !== undefined) resolveSummarySlug({ path: args.path });
    const project = resolveProject(target, { touch: false });
    if (!project) {
      throw new Error(`DIRF is not configured for ${target}. Run: dirf setup "${target}"`);
    }

    // Build update
    const updateData = {
      message,
      timestamp: args.timestamp || null,
      phase: args.phase || null,
      next: args.next || "Continue work",
      files: args.files ? args.files.split(",") : [],
      decisions: args.decisions || [],
      attemptId: args.attempt || null,
      workItem: args.workItem ?? null,
      reviewRevision: args.reviewRevision || null,
      ...(args.requirementUpdateFile !== undefined ? { requirementUpdate } : {}),
    };

    const outcome = recordProgress(project.slug, updateData);
    const synced = outcome.lifecycle;
    if (synced) console.log(`   Lifecycle: ${synced.status}${synced.current_phase ? ` · phase: ${synced.current_phase}` : ""}`);

    if (!outcome.accepted) {
      const detail = outcome.reason || "canonical handoff rejected the checkpoint";
      if (outcome.recorded) {
        console.error(`Task progress saved. Shared summary unchanged (${detail}). Do not repeat this checkpoint.`);
      } else {
        console.error(`Progress not recorded; handoffs and lifecycle unchanged (${detail}).`);
      }
      process.exitCode = 1;
      return;
    }

    console.log("✅ Progress recorded:");
    console.log(`   ${message}`);
    if (updateData.phase) console.log(`   Phase: ${updateData.phase}`);
    console.log(`   Next: ${updateData.next}`);
    if (outcome.warning) console.error(`Warning: ${outcome.warning}`);

  } catch (error) {
    console.error(`Failed to record progress: ${error.message}`);
    process.exitCode = 1;
  }
}

function parse(argv) {
  const [cmd, ...rest] = argv;
  const out = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--path") { out.path = rest[++i]; continue; }
    if (a === "--tracker") { out.tracker = rest[++i]; continue; }
    if (a === "--context") { out.context = rest[++i]; continue; }
    if (a === "--reserve-percent") { out.reservePercent = Number(rest[++i]); continue; }
    if (a === "--open") { out.open = true; continue; }
    if (a === "--file") { out.file = rest[++i]; continue; }
    if (a === "--name") { out.name = rest[++i]; continue; }
    if (a === "--language") { out.language = rest[++i]; continue; }
    if (a === "--playbooks") { out.playbooks = rest[++i]; continue; }
    if (a === "--skills-scope") {
      const scope = rest[++i];
      if (scope !== "host" && scope !== "all") throw new Error("--skills-scope requires host or all");
      out.skillsScope = scope;
      continue;
    }
    if (a === "--profile") {
      const file = rest[++i];
      if (!file || file.startsWith("--")) throw new Error("--profile requires FILE");
      out.profile = file;
      continue;
    }
    if (a === "--models") {
      const file = rest[++i];
      if (!file || file.startsWith("--")) throw new Error("--models requires FILE");
      out.models = file;
      continue;
    }
    if (a === "--providers") {
      const list = rest[++i];
      if (!list || list.startsWith("--")) throw new Error("--providers requires a comma-separated provider list");
      out.providers = list;
      continue;
    }
    if (a === "--force") { out.force = true; continue; }
    if (a === "--settings") { out.settings = rest[++i]; continue; }
    if (a === "--skill-dir") { out.skillDir = rest[++i]; continue; }
    if (a === "--skip-hook") { out.skipHook = true; continue; }
    if (a === "--guard") { out.guard = true; continue; }
    if (a === "--paths") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error("--paths requires a value");
      out.paths = value;
      continue;
    }
    if (a === "--clear") { out.clear = true; continue; }
    if (a === "--allow-advisory") { out.allowAdvisory = true; continue; }
    if (a === "--event") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error("--event requires a value");
      out.event = value;
      continue;
    }
    if (a === "--skip-skill") { out.skipSkill = true; continue; }
    if (a === "--project") { out.project = true; continue; }
    if (a === "--slug") { out.slug = rest[++i]; continue; }
    if (a === "--attempt") { out.attempt = rest[++i]; continue; }
    if (a === "--worker") { out.worker = rest[++i]; continue; }
    if (a === "--reason") { out.reason = rest[++i]; continue; }
    if (["--pr", "--reviewer", "--fixer", "--check"].includes(a)) {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error(`${a} requires a value`);
      out[a.slice(2)] = a === "--pr" ? Number(value) : value;
      continue;
    }
    if (a === "--host") { out.host = rest[++i]; continue; }
    if (a === "--include") { out.include = rest[++i]; continue; }
    if (a === "--worktree") { out.worktree = rest[++i]; continue; }
    if (a === "--execution-status") { out.executionStatus = rest[++i]; continue; }
    if (a === "--observed-at") { out.observedAt = rest[++i]; continue; }
    if (a === "--transfer-reason") { out.transferReason = rest[++i]; continue; }
    if (a === "--stale-days") { out.staleDays = Number(rest[++i]); continue; }
    if (a === "--stale-project-days") { out.staleProjectDays = Number(rest[++i]); continue; }
    if (a === "--stale-attempt-days") { out.staleAttemptDays = Number(rest[++i]); continue; }
    if (a === "--apply") { out.apply = true; continue; }
    if (a === "--yes" || a === "-y") { out.yes = true; continue; }
    if (["--outcome", "--prs", "--commits"].includes(a)) {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error(`${a} requires a value`);
      out[a.slice(2)] = value;
      continue;
    }
    if (a === "--archive-reminder-days") { out.archiveReminderDays = Number(rest[++i]); continue; }
    if (a === "--dirf-cli") { out.dirfCliPath = rest[++i]; continue; }
    if (a === "--out") { out.out = rest[++i]; continue; }
    if (a === "--skip-render") { out.skipRender = true; continue; }
    if (a === "--confirm") { out.confirm = true; continue; }
    if (a === "--approved") { out.approved = true; continue; }
    if (a === "--no-sizes") { out.sizes = false; continue; }
    if (a === "--no-branches") { out.branches = false; continue; }
    if (a === "--shed-days") { out.shedDays = Number(rest[++i]); continue; }
    if (a === "--remove-days") { out.removeDays = Number(rest[++i]); continue; }
    if (a === "--keep-days") { out.keepDays = Number(rest[++i]); continue; }
    if (a === "--since-days") { out.sinceDays = rest[++i]; continue; }
    if (a === "--only") { out.only = rest[++i]; continue; }
    if (a === "--json") { out.json = true; continue; }
    if (a === "--full") { out.full = true; continue; }
    if (a === "--summary") { out.summary = true; continue; }
    if (["--requirements-cursor", "--unresolved-work-cursor", "--requirement-update-file"].includes(a)) {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error(`${a} requires a value`);
      if (a === "--requirements-cursor") out.requirementsCursor = value;
      else if (a === "--unresolved-work-cursor") out.unresolvedWorkCursor = value;
      else out.requirementUpdateFile = value;
      continue;
    }
    if (a === "--hook") { out.hook = true; continue; }
    if (a === "--research") { out.research = true; continue; }
    if (a === "--no-focused-output") { out.focusedOutput = false; continue; }
    if (a === "--phase") { out.phase = rest[++i]; continue; }
    if (a === "--next") { out.next = rest[++i]; continue; }
    if (a === "--files") { out.files = rest[++i]; continue; }
    if (a === "--decision") {
      const decision = rest[++i];
      if (!decision?.trim() || decision.startsWith("--")) throw new Error("--decision requires text");
      (out.decisions ??= []).push(decision);
      continue;
    }
    if (a === "--command") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error("--command requires CMD");
      out.command = value;
      continue;
    }
    if (a === "--seed") { out.seed = Number(rest[++i]); continue; }
    if (a === "--max") { out.max = Number(rest[++i]); continue; }
    if (a === "--timestamp") { out.timestamp = rest[++i]; continue; }
    if (a === "--work-item") { out.workItem = rest[++i]; continue; }
    if (a === "--review-revision") { out.reviewRevision = rest[++i]; continue; }
    if (a === "--evidence") { out.evidence = rest[++i]; continue; }
    if (a === "--run") { out.run = rest[++i]; continue; }
    if (a === "--output") { out.output = rest[++i]; continue; }
    if (a === "--policy") { out.policy = rest[++i]; continue; }
    if (a === "--ledger") { out.ledger = rest[++i]; continue; }
    if (a === "--now") { out.now = rest[++i]; continue; }
    if (a === "--strict") { out.strict = true; continue; }
    if (a === "--reset") { out.reset = true; continue; }
    if (a === "--step") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error("--step requires the step from record_with, for example 1, check-1, or fix");
      out.step = value;
      continue;
    }
    if (a === "--status") {
      const value = rest[++i];
      if (value !== "passed" && value !== "failed") throw new Error("--status requires passed or failed");
      out.status = value;
      continue;
    }
    if (a === "--auto") { out.auto = true; continue; }
    if (a === "--kickoff") { out.kickoff = true; continue; }
    if (a === "--wait") { out.wait = rest[++i]; continue; }
    if (a === "--comment") { out.comment = rest[++i]; continue; }
    if (a === "--words") {
      // A missing value is a usage error that `dirf ste` reports with exit 2.
      const file = rest[i + 1];
      if (file && !file.startsWith("--")) { out.words = file; i++; } else out.words = "";
      continue;
    }
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    out._.push(a);
  }
  return { cmd, args: out };
}

function validateCompactOptions(cmd, args) {
  if (args.kickoff && cmd !== "render") throw new Error("--kickoff is available only with render");
  if (args.summary && cmd !== "resume") throw new Error("--summary is available with resume; use state summary for a read-only query");
  if (args.decisions && cmd !== "record-progress") throw new Error("--decision is available only with record-progress");
  if (args.requirementUpdateFile !== undefined && cmd !== "record-progress") throw new Error("--requirement-update-file is available only with record-progress");
  if ((args.requirementsCursor !== undefined || args.unresolvedWorkCursor !== undefined)
    && !(cmd === "resume" && args.summary) && !(cmd === "state" && args._[0] === "summary")
    && !(cmd === "state" && args._[0] === "active" && args.requirementsCursor === undefined)) {
    throw new Error("Continuation cursors require state summary, resume --summary, or state active --unresolved-work-cursor");
  }
}

const HELP = `DIRF — Do It Right First

Usage:
  dirf setup [path] [--tracker local] [--context single|multi] [--reserve-percent 5]
  dirf build  <name> "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST] [--open] [--no-focused-output] [--playbooks DIR]
  dirf plan   <name> "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST] [--research] [--open] [--no-focused-output] [--playbooks DIR]
  dirf create <name> "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST] [--playbooks DIR]   JSON only
  dirf learn [URL|FILE|TEXT] [--path DIR] [--profile FILE] [--file FILE] [--language CODE] [--name NAME] [--json]
                                                      ingest a source; implementation requires an accepted recommendation and decision
  dirf render <name-or-id> [--path DIR] [--open|--kickoff]  re-render an attempt; --kickoff prints a startup prompt
  dirf validate <folder>                              validate a folder DAG
  dirf graph <folder>                                 print ordered folder DAG
  dirf run <folder> [--no-focused-output]             print deterministic execution handoff
  dirf list [--path DIR]                               list saved attempts
  dirf status [--path DIR] [--json]                    show project and repository state (machine-readable)
  dirf resume <name-or-id> [--path DIR] [--full|--summary] [--json]  claim task; --summary uses compact current state; legacy --json keeps full fields
  dirf record-progress "<message>" [--path DIR] [--attempt ID|UNIQUE_NAME] [--phase PHASE] [--next ACTION] [--decision TEXT]... [--files FILES] [--work-item ITEM] [--review-revision SHA] [--requirement-update-file FILE]
    --requirement-update-file passes an explicit RequirementMappingUpdate JSON file to the core; requires --attempt; prose never grants acceptance
                                                      record progress, update HANDOFF.md and sync the attempt lifecycle
  dirf attempt <action> <id> [--path DIR]              update lifecycle or execution ownership
                                                      (advance: [--run "CMD" | --evidence "TEXT"] [--strict] [--auto] — verify gates complete only with captured --run/built-in evidence; soft checks need none; completion needs a synced handoff)
                                                      (complete: --confirm [--evidence "CMD" [--output F]] [--strict])
                                                      (gate <phase> accept|deny [--comment "..."]; block [--wait input|blocker])
                                                      (scope: [--paths "PATTERN,..." | --clear] — declare or clear the attempt's edit boundary; enforced by the opt-in edit guard. A comma separates patterns: write ? for a comma inside a name, and ./ before a name that starts with --)
                                                      (close: --outcome shipped [--prs 12,13] [--commits SHA,...] [--evidence "note"] — shipped work without faked phase evidence)
                                                      (abandon: --reason "..." + DIRF_ORCHESTRATOR_TOKEN; observe: trusted harness env + DIRF_ORCHESTRATOR_TOKEN + active|idle|unknown [--file SNAPSHOT] [--transfer-reason "..."])
                                                      (sync-from-handoff: backfill done from handoff evidence; no id = all)
  dirf artifact list <attempt> [--json]                list typed artifacts and governing versions
  dirf artifact record <attempt> --file FILE [--json] record one metadata JSON object (add is an alias)
  dirf artifact accept <attempt> <artifact-id> [--json] explicitly accept a recorded artifact
  dirf evidence mutate <attempt> [--command CMD] [--files a,b] [--seed N] [--max N] [--json]
                                                      advisory: plant seeded single-edit defects in temp copies and record how many the attempt's evidence command catches (a typed artifact; never a gate)
  dirf worktree <list|archive|remind|remove> [path]   inspect or clean worktrees
  dirf worktree janitor [--apply [--only remove|shed|orphans|branches]] [--shed-days N] [--remove-days N] [--no-sizes] [--no-branches] [--json]
                                                      report idle worktrees and merged branches; --apply sheds node_modules and moves clean, pushed worktrees and merged branches to the recycle bin
  dirf worktree bin [--json]                           list binned worktrees and branches with the proof that their work is kept
  dirf worktree restore <id>                           put a binned worktree or branch back where it was
  dirf worktree purge [--keep-days N] [--apply]        delete bin entries older than N days (default 14) for good
  dirf settings <get|set>                              read or update cleanup settings (--stale-attempt-days N for board/cleanup)
  dirf migrate [<name>]                                remove runtime paths from saved snapshots
  dirf validate                                        validate registries
  dirf skills scan [--path DIR] [--skills-scope all]   show installed skills (host roots by default)
  dirf skills materialize --attempt ID --host HOST [--path DIR] [--include a,b] [--json]
                                                      copy an attempt's skills into a checkout for spawned agents
  dirf skills clean --host HOST [--path DIR]          remove only the copied skills
  dirf board [--path DIR] [--json]                    this project's open attempts with linked PRs, review at head, checks, mergeability
  dirf cleanup [--path DIR] [--apply] [--yes] [--json] dry run by default: merge reviewed PRs, close shipped attempts, triage stale ones
  dirf sync [--path DIR] [--apply] [--since-days N] [--json]  compare DIRF with GitHub: shipped attempts, merged PRs no attempt records, a stale CLI; --apply closes shipped attempts only
  dirf portfolio [--json]                             cross-project status view (active/stale/completed/...)
  dirf project <complete|reopen|archive|status> [...] explicit project status or reconciled --json view
  dirf export playbooks                                regenerate legacy playbooks JSON
  dirf export obsidian [--out DIR]                     export portfolio into an Obsidian vault (notes + canvas)
  dirf export graphify [--out DIR] [--skip-render]    export portfolio as a graphify graph (+ HTML render)
  dirf doctor [--path DIR] [--json]                  show executable, revision, version, and store identity
  dirf inspect [<path>]                                detect a project's optimization stack + suggest gaps
  dirf flow "<task>" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST]
                                                      show the ordered skill flow and optional diagnostic model advice
  dirf govern <digest|evaluate|append|verify> [...]    decide actions and maintain a hash-linked evidence ledger
  dirf review <validate|render|ready> review.json     validate, render, or prove a PR review is ready
  dirf review trigger review.json                    record the review round and emit the next action
  dirf review reset-rounds <pr> --reason "..."       restart the round count after a person decides
  dirf review next --pr N [--check CMD] [--reset] [--json]  print the next Review Ladder step for the host to run with its own visible agent (a run keeps its --check)
  dirf review record --pr N --step ID [--status passed|failed] [--output TEXT] [--json]  record the finished step (--step is required) and print the next one
  dirf review loop --pr N --reviewer CMD --fixer CMD [--check CMD] [--json]
                                                      run the Review Ladder once for this checkout, then report
  dirf review verify-update request.json updated-review.json  compare the report targets
  dirf ste check <file-or-dir>... [--words FILE] [--json]  check prose against ASD-STE100 writing rules
  dirf ste rules                                       list the STE rules the checker tests
  dirf state which [--path DIR]                       what project am I in? (slug + store path)
  dirf state list                                      list all registered projects
  dirf state register [--path DIR]                    register a project explicitly
  dirf state link --slug S [--path DIR]               join this machine's checkout to a shared-store project
  dirf state read-handoff [--path DIR|--slug S]       print the canonical handoff
  dirf state write-handoff --file FILE|- [...]        write the canonical handoff
  dirf state list-attempts [--path DIR|--slug S]      list attempts for a project
  dirf state get-attempt <id> [...]                   show one attempt
  dirf state active [--path DIR] [--json|--hook [--event SessionStart|SubagentStart]] [--unresolved-work-cursor TOKEN]  report ownership and bounded unresolved work without claiming it
  dirf state guard --hook                             PreToolUse edit guard: deny edits in a configured checkout no attempt owns, and edits outside an owning attempt's declared scope (opt-in via host setup --guard)
  dirf state summary --attempt ID|UNIQUE_NAME [--path DIR|--slug SLUG] [--json]  read compact current state without claiming or changing files
    summary pages use --requirements-cursor TOKEN and --unresolved-work-cursor TOKEN (also available with resume --summary)
    page planned attempts with state summary; start them before using resume --summary continuation cursors
    compact JSON excludes history; resume --json retains project_handoff, attempt_handoff, and project_brain; resume --full shows text details
  dirf state import-handoff [--path DIR] [--force]    promote a local HANDOFF.md into the store
  dirf state migrate-cleanup [--path DIR]            remove migration backup(s) after confirming the store works
  dirf host setup [--settings FILE] [--skill-dir DIR] [--skip-hook] [--skip-skill] [--force]
                                                     one-time host bootstrap: SessionStart hook + global dirf skill
  dirf host hook-snippet                             print the SessionStart hook JSON only

Side observations (park non-task notes without derailing):
  dirf notice "<text>"                                log an observation to the current attempt
  dirf notice "<text>" --attempt <id|name>           log to a specific attempt
  dirf notice "<text>" --project                      log to the project-level list (survives sessions)
  dirf notice list [--project|--attempt <id>]         read observations back
  dirf notice promote <N>                             copy entry N from current attempt to project-level

Plain language (natural-English aliases for the same commands):
  dirf where am i                                     → state which
  dirf show me the projects                           → state list
  dirf show me the portfolio                          → portfolio
  dirf show me the handoff                            → state read-handoff
  dirf show me the attempts                           → state list-attempts
  dirf save the handoff --file FILE                   → state write-handoff --file FILE
  dirf start work on "<task>"                         → build <auto-name> "<task>"
  (dirf plan is a real lifecycle command, not an alias — use 'dirf flow' to preview)
  dirf what can i do                                  → this help
`;

function cmdFlow(args) {
  const task = args._.join(" ");
  if (!task) { console.error("usage: dirf flow \"<task>\" [--path DIR] [--profile FILE] [--models FILE] [--providers LIST]"); process.exit(2); }
  const { skillFlow: flow, capabilityProfile, modelAdvice } = assembleTaskRouting(task, projectRoot(args.path), { profile: args.profile, models: args.models, providers: args.providers });
  console.log(`Flow: ${flow.label}`);
  console.log(`Playbook: ${flow.playbook}${flow.branches.length ? ` (branches: ${flow.branches.join(", ")})` : ""}\n`);
  if (capabilityProfile) {
    console.log(`Profile skills: ${capabilityProfile.skills.join(", ") || "(none)"}`);
    if (capabilityProfile.missing.length) console.log(`Profile gaps: ${capabilityProfile.missing.join(", ")}`);
  }
  let lastStage = "";
  for (const s of flow.steps) {
    if (s.stage !== lastStage) { console.log(`\n[${s.stage}]`); lastStage = s.stage; }
    const mark = s.status === "installed" ? "✅" : "⚠️";
    const note = s.status === "installed" ? "" : " (recommended — not installed)";
    const prefix = s.invocation === "user" ? "[user checkpoint]" : mark;
    console.log(`  ${prefix} ${s.skill}${note}`);
    console.log(`      ${s.reason}`);
  }
  if (flow.gaps.length) {
    console.log("\n[gaps]");
    for (const gap of flow.gaps) console.log(`  ${gap.question}`);
  }
  if (modelAdvice) {
    console.log("\n[model advice — diagnostic preflight]");
    console.log(`  ${modelAdvice.rationale}`);
    for (const recommendation of modelAdvice.recommendations) {
      console.log(`  ${recommendation.model} (${recommendation.cost_tier}): ${recommendation.capabilities.join(", ")}`);
    }
    if (modelAdvice.uncovered_capabilities.length) {
      console.log(`  Uncovered: ${modelAdvice.uncovered_capabilities.join(", ")}`);
    }
    console.log("  Preflight advice only; DIRF did not invoke a model, monitor a session, query live pricing, or authorize spend.");
  }
}

function cmdInspect(args) {
  const target = args._[0] || args.path || ".";
  const { findings, suggestions, summary } = inspect(target);
  console.log(`Inspected: ${target}`);
  console.log(`Summary: ${summary}\n`);

  // group findings by category
  const byCat = {};
  for (const f of findings) (byCat[f.category] ||= []).push(f);
  for (const [cat, items] of Object.entries(byCat)) {
    console.log(`[${cat}]`);
    for (const f of items) console.log(`  ✅ ${f.item} — ${f.path}`);
    console.log("");
  }

  if (suggestions.length) {
    console.log("Suggestions (deterministic — based on detected gaps):");
    for (const s of suggestions) {
      console.log(`\n  [${s.priority}] ${s.gap}`);
      console.log(`      → ${s.suggestion}`);
    }
  } else {
    console.log("No gaps detected — the optimization stack looks complete.");
  }
}

function cmdDoctor(args) {
  const info = installationDiagnostics(projectRoot(args.path));
  if (args.json) { console.log(JSON.stringify(info, null, 2)); return; }
  console.log(`DIRF ${info.version} · Node ${info.node}`);
  console.log(`CLI: ${info.cli}`);
  console.log(`Revision: ${info.revision || "unavailable (not a Git checkout)"}`);
  console.log(`Uncommitted changes: ${info.dirty === null ? "unknown" : info.dirty ? "yes" : "no"}`);
  console.log(`Target: ${info.target}`);
  console.log(`Project store: ${info.project_store}`);
}

// Natural-language aliases — plain-English entry points that rewrite to the
// canonical command form. Pure sugar over the existing surface: no new logic,
// no parallel handlers. Keep phrases unambiguous and don't collide with the
// real command verbs (setup/build/state/...). Anything unrecognized falls
// through to normal dispatch (and errors there if truly unknown).
function readGovernanceJson(path, label) {
  if (!path) throw new Error(`Missing ${label} JSON path`);
  const source = path === "-" ? readFileSync(0, "utf-8") : readFileSync(resolve(path), "utf-8");
  try { return JSON.parse(source); }
  catch (error) { throw new Error(`Invalid ${label} JSON: ${error.message}`); }
}

function governUsage() {
  return [
    "usage:",
    "  dirf govern digest <request.json>",
    "  dirf govern evaluate <request.json> [--policy policy.json] [--now ISO]",
    "  dirf govern append <event.json> [--ledger ledger.json] [--now ISO]",
    "  dirf govern verify <ledger.json>",
    "",
    "evaluate exits 0=allow, 3=require_approval, 4=deny; verify exits 0=valid, 1=invalid.",
  ].join("\n");
}

function cmdGovern(args) {
  const sub = args._[0];
  const input = args._[1];
  if (!sub || !input) { console.error(governUsage()); process.exitCode = 2; return; }

  if (sub === "digest") {
    const request = readGovernanceJson(input, "request");
    console.log(JSON.stringify({ actionDigest: digestAction(request) }, null, 2));
    return;
  }
  if (sub === "evaluate") {
    const request = readGovernanceJson(input, "request");
    const policy = args.policy ? readGovernanceJson(args.policy, "policy") : DEFAULT_GOVERNED_EXECUTION_POLICY;
    const result = evaluateGovernedAction(request, policy, args.now ? { now: args.now } : {});
    console.log(JSON.stringify(result, null, 2));
    if (result.decision === DECISION.REQUIRE_APPROVAL) process.exitCode = 3;
    else if (result.decision === DECISION.DENY) process.exitCode = 4;
    return;
  }
  if (sub === "append") {
    const event = readGovernanceJson(input, "event");
    const ledger = args.ledger ? readGovernanceJson(args.ledger, "ledger") : [];
    const output = appendEvidenceLedger(ledger, event, args.now ? { recordedAt: args.now } : {});
    console.log(JSON.stringify(output, null, 2));
    return;
  }
  if (sub === "verify") {
    const ledger = readGovernanceJson(input, "ledger");
    const result = verifyEvidenceLedger(ledger);
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exitCode = 1;
    return;
  }

  console.error(`unknown govern subcommand: ${sub}\n\n${governUsage()}`);
  process.exitCode = 2;
}

// The checkout, store project, loop folder, and git/ledger operations that
// both ladder drivers share.
function reviewLadderContext(args) {
  if (!Number.isInteger(args.pr) || args.pr < 1) throw new Error("dirf review requires --pr with a pull-request number");
  const checkout = args.path ? resolve(args.path) : process.cwd();
  const git = (...gitArgs) => execFileSync("git", ["-C", checkout, ...gitArgs], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const gitDir = git("rev-parse", "--absolute-git-dir");
  const project = resolveProject(checkout, { migrate: false });
  // Fail before any check or reviewer runs: every review must reach the ledger.
  if (!project) throw new Error("This checkout has no DIRF project, so dirf review loop cannot record reviews. Run dirf state register from the main checkout, or dirf state link for a shared store.");
  const outDir = join(gitDir, "dirf-review-loop", `pr-${args.pr}`);
  return {
    checkout,
    outDir,
    statePath: join(outDir, LADDER_STATE_FILE),
    deps: {
      run: (command, env) => runShellCommand(command, env, checkout),
      head: () => git("rev-parse", "HEAD"),
      descends: (ancestor, descendant) => spawnSync("git", ["-C", checkout, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore" }).status === 0,
      trigger: (review) => recordReviewRound(resolveReviewProject(checkout, review), review),
      recorded: (pr, head) => recordedReviewEntries(project.slug, pr, head),
    },
  };
}

function cmdReviewLoop(args) {
  const context = reviewLadderContext(args);
  const report = runReviewLadder({
    pr: args.pr,
    reviewer: args.reviewer,
    fixer: args.fixer,
    check: args.check,
    outDir: context.outDir,
  }, context.deps);
  console.log(args.json ? JSON.stringify(report, null, 2) : formatLoopReport(report));
  if (!loopPassed(report)) process.exitCode = 1;
}

function readLadderState(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`The review ladder state is damaged: ${path}. Run dirf review next --reset to start a new run.`);
  }
}

function printHostView(state, args) {
  const view = hostView(state);
  console.log(args.json ? JSON.stringify(view, null, 2) : formatHostView(view));
  if (view.done && !loopPassed(view.report)) process.exitCode = 1;
}

// Host mode: DIRF chooses the step, the host runs it with its own visible
// agent feature, and `dirf review record` stores the result.
function cmdReviewNext(args) {
  const context = reviewLadderContext(args);
  if (args.reset) rmSync(context.statePath, { force: true });
  let state = readLadderState(context.statePath);
  if (!state) {
    state = startLadder({ pr: args.pr, check: args.check, outDir: context.outDir }, context.deps);
    writeFileSync(context.statePath, JSON.stringify(state, null, 2) + "\n");
  } else {
    // A run keeps the check it started with; a different --check is never dropped silently.
    if (args.check !== undefined && args.check !== state.check) {
      const started = state.check ? `with --check ${JSON.stringify(state.check)}` : "without --check";
      throw new Error(`The review ladder run for PR #${args.pr} was started ${started}. Nothing changed. Run dirf review next --pr ${args.pr} --reset --check ${JSON.stringify(args.check)} to start a new run with this check.`);
    }
    // A finished run is for its own head too: a later commit was never reviewed.
    if (!state.pending || state.pending.kind !== "fix") assertLadderHead(context, state, args.pr);
  }
  printHostView(state, args);
}

// Only a fix step may move the checkout. Any other move happened outside the ladder.
function assertLadderHead(context, state, pr) {
  const head = context.deps.head().toLowerCase();
  const expected = state.observed_head || state.head;
  if (head !== expected) {
    throw new Error(`The checkout moved from ${expected} to ${head} outside the ladder. Run dirf review next --pr ${pr} --reset to start a new run.`);
  }
}

function cmdReviewRecord(args) {
  const context = reviewLadderContext(args);
  const state = readLadderState(context.statePath);
  if (!state) throw new Error(`No review ladder run exists for PR #${args.pr}. Run dirf review next --pr ${args.pr} first.`);
  // Every refusal below leaves the state unchanged, so the host can correct
  // the call and record again.
  if (!state.pending) {
    throw new Error(`The review ladder run for PR #${args.pr} is finished (${state.outcome}). Nothing was recorded. Run dirf review next --pr ${args.pr} to see the outcome.`);
  }
  const pending = state.pending;
  // --step is required: a retried record without it could otherwise land on the next step.
  if (args.step === undefined) {
    throw new Error(`dirf review record needs --step; the pending step is ${stepId(pending)}. Nothing was recorded. Run ${recordCommand(state, pending)}.`);
  }
  if (args.step !== stepId(pending)) {
    throw new Error(`--step ${args.step} is not the pending step ${stepId(pending)}. Nothing was recorded. Run dirf review next --pr ${args.pr} to see the pending step.`);
  }
  if (pending.kind !== "fix") assertLadderHead(context, state, args.pr);
  if (pending.kind === "check" && !args.status) throw new Error("A check step needs --status passed or --status failed");
  if (pending.kind === "review" && args.status !== "failed" && !existsSync(pending.write_to)) {
    throw new Error(`Review step ${pending.step} has no review at ${pending.write_to} yet. Nothing was recorded. Write the review there, then run ${recordCommand(state, pending)}.`);
  }
  const result = args.status ? { status: args.status === "passed" ? 0 : 1, output: args.output || "" } : {};
  recordLadderResult(state, result, context.deps);
  writeFileSync(context.statePath, JSON.stringify(state, null, 2) + "\n");
  printHostView(state, args);
}

function cmdReview(args) {
  const subcommand = args._[0];
  if (subcommand === "loop") { cmdReviewLoop(args); return; }
  if (subcommand === "next") { cmdReviewNext(args); return; }
  if (subcommand === "record" && args.pr !== undefined) { cmdReviewRecord(args); return; }
  const files = args._.slice(1);
  if (!subcommand || !files.length) {
    console.error("usage: dirf review <validate|render|ready> review.json");
    console.error("       dirf review trigger review.json");
    console.error("       dirf review verify-update request.json updated-review.json");
    console.error('       dirf review reset-rounds <pr> --reason "..."');
    console.error("       dirf review next --pr N [--check CMD] [--reset] [--json]");
    console.error("       dirf review record --pr N --step ID [--status passed|failed] [--json]");
    console.error("       dirf review loop --pr N --reviewer CMD --fixer CMD [--check CMD] [--json]");
    process.exitCode = 2;
    return;
  }
  const reviewPath = args.path ? resolve(args.path) : process.cwd();
  if (subcommand === "trigger") {
    const review = JSON.parse(readFileSync(resolve(files[0]), "utf8"));
    console.log(JSON.stringify(recordReviewRound(resolveReviewProject(reviewPath, review), review), null, 2));
    return;
  }
  if (subcommand === "reset-rounds") {
    const project = resolveProject(reviewPath, { migrate: false });
    if (!project) throw new Error("This checkout has no DIRF project, so it has no review rounds.");
    resetReviewRounds(project.slug, Number(files[0]), args.reason);
    console.log(`Review rounds reset for PR #${files[0]}. The next review is round 1.`);
    return;
  }
  if (subcommand === "verify-update") {
    console.log(JSON.stringify(runReviewLedger([subcommand, ...files]), null, 2));
    return;
  }
  if (files.length !== 1) {
    console.error("usage: dirf review <validate|render|ready> review.json");
    process.exitCode = 2;
    return;
  }
  console.log(runReviewReport([subcommand, files[0]], {
    requireLedgerEntry: (review) => assertReviewRoundRecorded(deriveSlug(reviewPath), review),
  }));
}

function plainName(task) {
  // Short, filesystem-safe name from a task sentence, for `start work on`.
  return String(task || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "task";
}

function translatePlainLanguage(argv) {
  if (!argv.length) return argv;
  const joined = argv.join(" ");
  // Each phrase: match the leading words, return a rewritten canonical argv.
  // Order longest-first where prefixes could overlap.
  if (joined.startsWith("where am i")) return ["state", "which", ...argv.slice(3)];
  if (joined.startsWith("show me the projects")) return ["state", "list", ...argv.slice(4)];
  if (joined.startsWith("show me the portfolio")) return ["portfolio", ...argv.slice(4)];
  if (joined.startsWith("show me the handoff")) return ["state", "read-handoff", ...argv.slice(4)];
  if (joined.startsWith("show me the attempts")) return ["state", "list-attempts", ...argv.slice(4)];
  if (joined.startsWith("save the handoff")) return ["state", "write-handoff", ...argv.slice(3)];
  // NOTE: a plain-language `plan` alias is intentionally omitted — `dirf plan`
  // is a real lifecycle command (create a planning attempt with --research).
  // Use `dirf flow "<task>"` to preview the routed skill flow.
  if (joined.startsWith("start work on ")) {
    // Auto-generate a name from the task so the user doesn't have to.
    const task = argv.slice(3).join(" ");
    return ["build", plainName(task), task];
  }
  if (joined.startsWith("what can i do") || joined === "help me") return ["--help"];
  return argv;
}

async function main() {
  const argv = translatePlainLanguage(process.argv.slice(2));
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") { console.log(HELP); return; }
  const { cmd, args } = parse(argv);
  if (args.help) { console.log(HELP); return; }
  validateCompactOptions(cmd, args);
  // Every discover() call reads the scope from the environment, so one flag
  // covers build, plan, create, and skills scan.
  if (args.skillsScope) process.env.DIRF_SKILLS_SCOPE = args.skillsScope;

  if (cmd === "setup") cmdSetup(args);
  else if (cmd === "host") cmdHost(args);
  else if (cmd === "build") { args.name = args._[0]; args.task = args._.slice(1).join(" "); cmdBuild(args); }
  else if (cmd === "plan") { args.name = args._[0]; args.task = args._.slice(1).join(" "); cmdPlan(args); }
  else if (cmd === "create") { args.name = args._[0]; args.task = args._.slice(1).join(" "); cmdCreate(args); }
  else if (cmd === "learn") { await cmdLearn(args); }
  else if (cmd === "render") {
    const target = args._[0];
    const explicitFolder = target && !args.path && (isAbsolute(target) || target.startsWith(".") || /[\\/]/.test(target));
    if (explicitFolder && existsSync(resolve(target))) cmdFolderRender(target);
    else { args.name = target; cmdRender(args); }
  }
  else if (cmd === "list") cmdList(args);
  else if (cmd === "status") cmdStatus(args);
  else if (cmd === "resume") { args.name = args._[0]; cmdResume(args); }
  else if (cmd === "record-progress") { cmdRecordProgress(args); }
  else if (cmd === "migrate") cmdMigrate(args._[0], args.path);
  else if (cmd === "validate") args._[0] ? cmdFolderValidate(args._[0]) : cmdValidate();
  else if (cmd === "graph") cmdGraph(args._[0]);
  else if (cmd === "run") cmdRun(args._[0], args.focusedOutput !== false);
  else if (cmd === "skills") {
    const sub = args._[0];
    if (sub === "scan") cmdSkillsScan(args);
    else if (sub === "materialize") cmdSkillsMaterialize(args);
    else if (sub === "clean") cmdSkillsClean(args);
    else { console.log("usage: dirf skills <scan|materialize|clean> [--path DIR]"); process.exit(2); }
  }
  else if (cmd === "export" && args._[0] === "playbooks") cmdExportPlaybooks();
  else if (cmd === "export" && args._[0] === "obsidian") cmdExportObsidian(args);
  else if (cmd === "export" && args._[0] === "graphify") cmdExportGraphify(args);
  else if (cmd === "portfolio") cmdPortfolio(args);
  else if (cmd === "board") cmdBoard(args);
  else if (cmd === "cleanup") await cmdCleanup(args);
  else if (cmd === "sync") await cmdSync(args);
  else if (cmd === "artifact") cmdArtifact(args);
  else if (cmd === "evidence") await cmdEvidence(args);
  else if (cmd === "project") cmdProject(args);
  else if (cmd === "inspect") { args._ = args._.length ? args._ : [args.path]; cmdInspect(args); }
  else if (cmd === "doctor") cmdDoctor(args);
  else if (cmd === "flow") { cmdFlow(args); }
  else if (cmd === "govern") { cmdGovern(args); }
  else if (cmd === "review") { cmdReview(args); }
  else if (cmd === "ste") { process.exitCode = runSteCheck(args); }
  else if (cmd === "state") {
    const sub = args._[0];
    const subArgs = { ...args, _: args._.slice(1) };
    if (sub === "which") cmdStateWhich(subArgs);
    else if (sub === "list") cmdStateList(subArgs);
    else if (sub === "register") cmdStateRegister(subArgs);
    else if (sub === "link") cmdStateLink(subArgs);
    else if (sub === "read-handoff") cmdStateReadHandoff(subArgs);
    else if (sub === "write-handoff") cmdStateWriteHandoff(subArgs);
    else if (sub === "list-attempts") cmdStateListAttempts(subArgs);
    else if (sub === "get-attempt") cmdStateGetAttempt(subArgs);
    else if (sub === "active") cmdStateActive(subArgs);
    else if (sub === "guard") cmdStateGuard(subArgs);
    else if (sub === "summary") cmdStateSummary(subArgs);
    else if (sub === "import-handoff") cmdStateImportHandoff(subArgs);
    else if (sub === "migrate-cleanup") cmdStateMigrateCleanup(subArgs);
    else { console.error(`unknown state subcommand: ${sub}\n\n${HELP}`); process.exit(2); }
  }
  else if (cmd === "notice") {
    // dirf notice "<text>"            -> append to current attempt
    // dirf notice list [--project]    -> list observations
    // dirf notice promote <N>         -> lift entry N to project level
    const sub = args._[0];
    if (sub === "list") cmdNoticeList(args);
    else if (sub === "promote") {
      const entryN = args._[1];
      if (!entryN) { console.error("usage: dirf notice promote <N> [--attempt ID]"); process.exit(2); }
      cmdNoticePromote(args, entryN);
    }
    else {
      // Everything else is the observation text (so multi-word notes work
      // without quotes: `dirf notice Sidebar still uses text-white`).
      const text = args._.join(" ");
      if (!text) { console.error('usage: dirf notice "<text>" [--attempt ID | --project]'); process.exit(2); }
      cmdNoticeAppend(args, text);
    }
  }
  else if (cmd === "attempt") cmdAttempt(args);
  else if (cmd === "settings") cmdSettings(args);
  else if (cmd === "worktree") cmdWorktree(args);
  else { console.error(`unknown command: ${cmd}\n\n${HELP}`); process.exit(2); }
}

try { await main(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
