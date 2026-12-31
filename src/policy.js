// The workflow policy: a core that every attempt loads, plus topics that an
// agent loads when their moment comes. Each topic states its own trigger on a
// "Read when:" line, so the index in policy.md has one source.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { POLICY, POLICY_TOPICS_DIR } from "./paths.js";

const TRIGGER = /^Read when:\s*(.+)$/m;

export function policyTopics(dir = POLICY_TOPICS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".md")).sort().map((file) => {
    const text = readFileSync(join(dir, file), "utf8");
    const when = TRIGGER.exec(text)?.[1]?.trim();
    if (!when) throw new Error(`policies/topics/${file}: missing "Read when:" line`);
    return { name: basename(file, ".md"), when, text };
  });
}

export function policyText(corePath = POLICY, topics = policyTopics()) {
  const core = readFileSync(corePath, "utf8").trimEnd();
  if (!topics.length) return `${core}\n`;
  return [
    core,
    "",
    "## Rules for some work",
    "These files are part of this policy. Read each one before its work starts, also when that work comes up later.",
    ...topics.map(({ name, when }) => `- [${name}](policy/${name}.md): when ${when}.`),
    "",
  ].join("\n");
}

// Every policy file, by its path beside policy.md.
export function policyFiles(corePath = POLICY, topics = policyTopics()) {
  return {
    "policy.md": policyText(corePath, topics),
    ...Object.fromEntries(topics.map(({ name, text }) => [`policy/${name}.md`, text])),
  };
}

// Topics that the routed task is certain or likely to need, named in the
// attempt README so the agent reads them at the start. A false match costs one
// short file. A miss still reaches the agent through the index.
const UI_PLAYBOOKS = new Set(["ui-ux-review", "impeccable-polish", "visual-conformance", "landing-page"]);
const NEEDS = {
  // "Full stop" and "full send" work ends in a pull request that nobody asked
  // for by name.
  "pull-requests": ({ playbooks, task }) => playbooks.some((name) => /^pr-/.test(name)) ||
    /\b(?:prs?|pull[- ]requests?|merg(?:e|es|ed|ing)|full (?:stop|send)|(?:nobody|no one|no-one)(?: is|['’]s| will be)? watch(?:es|ing)|(?:i am|i['’]m|we are|we['’]re) not watching|unattended)\b/.test(task),
  writing: ({ playbooks, capabilities }) => playbooks.includes("documentation") ||
    capabilities.some((name) => /prose|plain-language|controlled language|copywriting/.test(name)),
  models: ({ task }) => /\b(?:ai|llms?|models?|providers?|tts|embeddings?|openai|anthropic|claude|opus|sonnet|haiku|gemini|mistral|llama|grok|gpt(?:-[\w.]+)?)\b/.test(task),
  interface: ({ playbooks, branches }) => branches.includes("ui") || playbooks.some((name) => UI_PLAYBOOKS.has(name)),
  planning: ({ branches }) => branches.includes("multi-session"),
};

export function requiredPolicyTopics(workflow, topics = policyTopics()) {
  const steps = workflow.skill_flow?.steps || [];
  const signals = {
    task: String(workflow.task || "").toLowerCase(),
    playbooks: [workflow.playbook, workflow.continuation?.playbook].filter(Boolean),
    capabilities: steps.map((step) => String(step.capability || "")),
    branches: workflow.skill_flow?.branches || [],
  };
  return topics.filter(({ name }) => NEEDS[name]?.(signals)).map(({ name }) => name);
}

export function policyHash(corePath = POLICY, topics = policyTopics()) {
  const hash = createHash("sha256").update(readFileSync(corePath));
  for (const { name, text } of topics) hash.update(`\0${name}\0${text}`);
  return hash.digest("hex").slice(0, 16);
}
