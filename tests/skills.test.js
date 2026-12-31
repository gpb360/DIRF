// Skill discovery tests via node:test. Run: npm run test:skills
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadJson, SKILLS } from "../src/paths.js";
import * as skills from "../src/skills.js";
import { buildFlow } from "../src/flow.js";

function makeRoot() {
  // Fresh temp project root with a skills/ folder.
  const root = mkdtempSync(join(tmpdir(), "dirf-test-"));
  mkdirSync(join(root, "skills"), { recursive: true });
  return root;
}

function write(folder, name, content) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), content, "utf-8");
}

test("discover finds local SKILL.md skills", () => {
  const root = makeRoot();
  write(join(root, "skills", "demo-skill"), "SKILL.md",
    "---\nname: demo-skill\ndescription: a demo\n---\nbody");
  const idx = skills.discover(root);
  assert.ok("demo-skill" in idx);
  assert.equal(idx["demo-skill"].description, "a demo");
});

test("discover indexes home-repo skills when --path targets another repo", () => {
  const home = makeRoot();
  const target = makeRoot();
  write(join(home, ".claude", "skills", "home-only"), "SKILL.md",
    "---\nname: home-only\ndescription: from home repo\n---\nbody");
  write(join(home, ".claude", "skills", "shared"), "SKILL.md",
    "---\nname: shared\ndescription: home copy\n---\nbody");
  write(join(home, "skills", "plain-home"), "SKILL.md",
    "---\nname: plain-home\ndescription: not a host root\n---\nbody");
  write(join(target, "skills", "shared"), "SKILL.md",
    "---\nname: shared\ndescription: target copy\n---\nbody");

  const idx = skills.discover(target, { invokingRoot: home });
  assert.equal(idx["home-only"].description, "from home repo");
  assert.equal(idx.shared.description, "target copy", "target skill wins a name clash");
  assert.equal(idx["plain-home"], undefined, "plain skills/ in the home repo is not scanned");

  assert.equal(skills.discover(target, { invokingRoot: target })["home-only"], undefined);
  assert.equal(skills.discover(target, { invokingRoot: null })["home-only"], undefined);
});

test("discover retains multiline descriptions and the following invocation policy", () => {
  const root = makeRoot();
  const markers = [">", ">-", ">+", "|", "|-", "|+"];
  for (const [i, marker] of markers.entries()) {
    write(join(root, "skills", `multiline-${i}`), i % 2 ? "README.md" : "SKILL.md",
      ["---", `name: multiline-${i}`, `description: ${marker}`,
        "  Use when the user wants a small change", "  or asks for clear updates. Note: preserve meaning.",
        "disable-model-invocation: true", "---", "These instructions are not metadata."].join("\r\n"));
  }
  const idx = skills.discover(root);
  for (const i of markers.keys()) {
    assert.equal(idx[`multiline-${i}`].description,
      "Use when the user wants a small change or asks for clear updates. Note: preserve meaning.");
    assert.equal(idx[`multiline-${i}`].invocation, "user");
    assert.equal(idx[`multiline-${i}`].body_chars, "These instructions are not metadata.".length);
  }
});

test("discover folds list-shaped block scalars without empty entries", () => {
  const root = makeRoot();
  write(join(root, "skills", "block-list"), "SKILL.md",
    ["---", "name: block-list", "description: d", "capabilities: |", "  reporting", "", "  testing", "---", "body"].join("\n"));
  const idx = skills.discover(root);
  assert.deepEqual(idx["block-list"].capabilities, ["reporting", "testing"]);
});

test("discover distinguishes runnable skills from incomplete packages", () => {
  const root = makeRoot();
  const ready = join(root, "skills", "ready-skill");
  const broken = join(root, "skills", "broken-skill");
  write(ready, "SKILL.md",
    "---\nname: ready-skill\ndescription: ready\nmetadata: {\"required_files\":[\"scripts/run.cjs\"]}\n---\nbody");
  write(join(ready, "scripts"), "run.cjs", "console.log('ready');\n");
  write(broken, "SKILL.md",
    "---\nname: broken-skill\ndescription: broken\nmetadata: {\"required_files\":[\"scripts/run.cjs\"]}\n---\nbody");

  const idx = skills.discover(root);
  assert.equal(idx["ready-skill"].readiness, "ready");
  assert.deepEqual(idx["ready-skill"].required_files, ["scripts/run.cjs"]);
  assert.equal(idx["ready-skill"].missing_files, undefined);
  assert.equal(idx["broken-skill"].readiness, "incomplete");
  assert.deepEqual(idx["broken-skill"].missing_files, ["scripts/run.cjs"]);
});

test("discover reads skill.json when no SKILL.md (ui-ux-pro-max case)", () => {
  const root = makeRoot();
  write(join(root, "skills", "ui-ux-pro-max"), "skill.json",
    '{"name": "ui-ux-pro-max", "description": "design intelligence"}');
  const idx = skills.discover(root);
  assert.ok("ui-ux-pro-max" in idx);
});

test("discover reads README.md as last resort", () => {
  const root = makeRoot();
  write(join(root, "skills", "readme-only"), "README.md",
    "---\nname: readme-only\ndescription: readme skill\n---\nbody");
  const idx = skills.discover(root);
  assert.ok("readme-only" in idx);
});

test("discover handles null projectRoot (defaults to kit ROOT)", () => {
  // Should not throw; finds global skills on the real host.
  const idx = skills.discover(null);
  assert.ok(typeof idx === "object");
});

test("resolve marks installed vs recommended without persisting runtime paths", () => {
  const discovered = { ponytail: { name: "ponytail", path: "/x", file: "SKILL.md", description: "", provider: "agents" } };
  const resolved = skills.resolveAgentSkills("frontend-developer", ["ponytail", "impeccable"], [], discovered);
  const byName = Object.fromEntries(resolved.map((s) => [s.name, s]));
  assert.equal(byName.ponytail.status, "installed");
  assert.equal(byName.ponytail.path, undefined);
  assert.equal(byName.ponytail.provider, "agents");
  assert.equal(byName.impeccable.status, "recommended");
  assert.equal(byName.impeccable.path, undefined);
});

test("resolve prefers an installed skill's own description over the registry summary", () => {
  const discovered = {
    "code-review": { name: "code-review", path: "/x", file: "SKILL.md", description: "HOST DESC for code-review", provider: "agents" },
  };
  const [resolved] = skills.resolveAgentSkills("reviewer", ["code-review"], [], discovered);
  assert.equal(resolved.status, "installed");
  assert.equal(resolved.summary, "HOST DESC for code-review");
});

test("resolve falls back to the registry summary when the installed description is empty", () => {
  const discovered = {
    "code-review": { name: "code-review", path: "/x", file: "SKILL.md", description: "", provider: "agents" },
  };
  const [resolved] = skills.resolveAgentSkills("reviewer", ["code-review"], [], discovered);
  const registryEntry = (loadJson(SKILLS).skills || []).find((s) => s.name === "code-review");
  assert.equal(resolved.status, "installed");
  assert.equal(resolved.summary, registryEntry.summary);
});

test("resolve reports an incomplete installed package without hiding its missing resources", () => {
  const discovered = {
    "broken-skill": {
      name: "broken-skill",
      path: "/skills/broken-skill",
      file: "SKILL.md",
      description: "broken",
      provider: "agents",
      readiness: "incomplete",
      missing_files: ["scripts/run.cjs"],
    },
  };
  const [resolved] = skills.resolveAgentSkills("worker", ["broken-skill"], [], discovered);
  assert.equal(resolved.status, "incomplete");
  assert.deepEqual(resolved.missing_files, ["scripts/run.cjs"]);
  assert.equal(resolved.path, undefined);
});

test("resolve dedupes baseline and agent-specific", () => {
  const discovered = {};
  const resolved = skills.resolveAgentSkills("ui-designer", ["ponytail", "impeccable"], ["ponytail", "ui-ux-pro-max"], discovered);
  const names = resolved.map((s) => s.name);
  assert.equal(names.filter((n) => n === "ponytail").length, 1);
  assert.deepEqual(new Set(names), new Set(["ponytail", "impeccable", "ui-ux-pro-max"]));
});

test("resolve never fails on missing skill", () => {
  const resolved = skills.resolveAgentSkills("x", ["totally-unknown-skill"], [], {});
  assert.equal(resolved[0].status, "recommended");
  assert.equal(resolved[0].name, "totally-unknown-skill");
});

test("trusted sources come from host configuration", () => {
  const root = makeRoot();
  write(join(root, ".dirf"), "trusted-sources.json", JSON.stringify({
    sources: [{ name: "user-approved", url: "https://example.test/skill", capabilities: ["quality"] }],
  }));
  const sources = skills.loadTrustedSources(root);
  const source = sources.find(({ name }) => name === "user-approved");
  assert.equal(source.url, "https://example.test/skill");
  assert.equal(source.provider, "project");
  assert.equal(source.configured_in, undefined);
});

test("host trusted sources fall back to the legacy home location under DIRF_HOME", () => {
  const store = mkdtempSync(join(tmpdir(), "dirf-store-"));
  const legacy = mkdtempSync(join(tmpdir(), "dirf-legacy-"));
  write(join(legacy), "trusted-sources.json", JSON.stringify({
    sources: [{ name: "legacy-approved", url: "https://example.test/legacy" }],
  }));
  process.env.DIRF_HOME = store;
  process.env.DIRF_LEGACY_HOME = legacy;
  try {
    const sources = skills.loadTrustedSources(undefined);
    const source = sources.find(({ name }) => name === "legacy-approved");
    assert.equal(source.url, "https://example.test/legacy");
    assert.equal(source.provider, "host");
  } finally {
    delete process.env.DIRF_HOME;
    delete process.env.DIRF_LEGACY_HOME;
  }
});

test("a store trusted-sources file wins over the legacy fallback", () => {
  const store = mkdtempSync(join(tmpdir(), "dirf-store-"));
  const legacy = mkdtempSync(join(tmpdir(), "dirf-legacy-"));
  write(join(store), "trusted-sources.json", JSON.stringify({
    sources: [{ name: "store-approved", url: "https://example.test/store" }],
  }));
  write(join(legacy), "trusted-sources.json", JSON.stringify({
    sources: [{ name: "legacy-approved", url: "https://example.test/legacy" }],
  }));
  process.env.DIRF_HOME = store;
  process.env.DIRF_LEGACY_HOME = legacy;
  try {
    const sources = skills.loadTrustedSources(undefined);
    assert.ok(sources.some(({ name }) => name === "store-approved"));
    assert.ok(!sources.some(({ name }) => name === "legacy-approved"));
  } finally {
    delete process.env.DIRF_HOME;
    delete process.env.DIRF_LEGACY_HOME;
  }
});

test("provider hint follows the nearest skill namespace, not an enclosing worktree", () => {
  assert.equal(skills.providerForPath("X:/fixtures/.codex/worktrees/123/repo/.agents/skills/review"), "agents");
});

test("discover never indexes the kit's own bundled skills", () => {
  const bundledRoot = join(ROOT, "skills").replace(/\\/g, "/");
  const idx = skills.discover();
  const leaked = Object.values(idx).filter((item) => String(item.path).replace(/\\/g, "/").startsWith(bundledRoot + "/"));
  assert.deepEqual(leaked, []);
  assert.equal(idx["minimal-implementation"], undefined);
});

test("bundledSkills exposes kit units with declared capabilities", () => {
  const bundled = skills.bundledSkills();
  assert.ok(bundled["minimal-implementation"], "bundled fallback should be readable");
  assert.deepEqual(bundled["minimal-implementation"].capabilities, ["minimalism"]);
  assert.equal(bundled["minimal-implementation"].provider, "dirf");
  assert.ok(bundled["minimal-implementation"].body_lines > 0, "bundled entries carry body size for the lint");
});

test("discover indexes invocation class from Claude and Codex metadata", () => {
  const root = makeRoot();
  write(join(root, "skills", "user-skill"), "SKILL.md",
    "---\nname: user-skill\ndescription: A one-line summary for a person.\ndisable-model-invocation: true\n---\nRun a session.");
  write(join(root, "skills", "model-skill"), "SKILL.md",
    "---\nname: model-skill\ndescription: Use when the user mentions X or Y.\n---\nbody");
  write(join(root, "skills", "yes-skill"), "SKILL.md",
    "---\nname: yes-skill\ndescription: d\nuser-invocable: false\ndisable-model-invocation: yes\n---\nbody");
  write(join(root, "skills", "codex-user"), "SKILL.md",
    "---\nname: codex-user\ndescription: Human-only in Codex.\n---\nbody");
  write(join(root, "skills", "codex-user", "agents"), "openai.yaml",
    "interface:\n  display_name: Codex User\npolicy:\n  allow_implicit_invocation: false\n");
  write(join(root, "skills", "codex-model"), "SKILL.md",
    "---\nname: codex-model\ndescription: Model-routable in Codex.\n---\nbody");
  write(join(root, "skills", "codex-model", "agents"), "openai.yaml",
    "policy:\n  allow_implicit_invocation: true\n");
  const idx = skills.discover(root);
  assert.equal(idx["user-skill"].invocation, "user");
  assert.equal(idx["model-skill"].invocation, "model");
  // tolerant boolean: "yes" counts as true
  assert.equal(idx["yes-skill"].invocation, "user");
  assert.equal(idx["codex-user"].invocation, "user");
  assert.equal(idx["codex-model"].invocation, "model");
});

test("an unknown human router keeps declared capabilities and binds its engine", () => {
  const root = makeRoot();
  write(join(root, "skills", "clarity-checkpoint"), "SKILL.md",
    "---\nname: clarity-checkpoint\ndescription: Human-only decision checkpoint.\ndisable-model-invocation: true\ncapabilities: [\"plan interview\"]\n---\nRun `/clarity-engine`.");
  write(join(root, "skills", "clarity-engine"), "SKILL.md",
    "---\nname: clarity-engine\ndescription: Resolve planning decisions one at a time.\n---\nAsk one question.");

  const discovered = skills.discover(root);
  assert.deepEqual(discovered["clarity-checkpoint"].capabilities, ["plan interview"]);
  const flow = buildFlow({
    playbook: "improve-plan",
    agents: [],
    skill_flow: {
      label: "decide",
      steps: [{ stage: "decide", capability: "plan interview", reason: "Resolve decisions" }],
    },
  }, { task: "use clarity checkpoint before implementation" }, discovered);
  assert.deepEqual(flow.steps.map(({ skill }) => skill), ["clarity-checkpoint", "clarity-engine"]);
  assert.deepEqual(flow.gaps, []);
});

test("discover indexes progressive-disclosure files and body size", () => {
  const root = makeRoot();
  write(join(root, "skills", "docs-skill"), "SKILL.md",
    "---\nname: docs-skill\ndescription: d\n---\nbody");
  write(join(root, "skills", "docs-skill"), "tests.md", "good tests\nbad tests");
  write(join(root, "skills", "docs-skill"), "mocking.md", "mocking guidance");
  mkdirSync(join(root, "skills", "docs-skill", "scripts"), { recursive: true });
  writeFileSync(join(root, "skills", "docs-skill", "scripts", "run.sh"), "#!/bin/sh\n", "utf-8");
  const idx = skills.discover(root);
  assert.deepEqual(idx["docs-skill"].disclosures, ["mocking.md", "scripts/", "tests.md"]);
  assert.equal(idx["docs-skill"].body_lines, 1);
  // body metrics exclude the frontmatter (L4) — "body" is 4 chars / 1 line
  assert.equal(idx["docs-skill"].body_chars, 4);
});

test("discover skips a human README.md disclosure when SKILL.md is the index", () => {
  const root = makeRoot();
  write(join(root, "skills", "dual"), "SKILL.md",
    "---\nname: dual\ndescription: d\n---\nbody");
  write(join(root, "skills", "dual"), "README.md", "# human readme");
  write(join(root, "skills", "dual"), "tests.md", "tests");
  const idx = skills.discover(root);
  assert.deepEqual(idx["dual"].disclosures, ["tests.md"]);
});

test("discover hides README.md fallback itself from disclosures", () => {
  const root = makeRoot();
  write(join(root, "skills", "readme-skill"), "README.md",
    "---\nname: readme-skill\ndescription: readme skill\n---\nbody");
  write(join(root, "skills", "readme-skill"), "notes.md", "extra");
  const idx = skills.discover(root);
  assert.deepEqual(idx["readme-skill"].disclosures, ["notes.md"]);
  assert.equal(idx["readme-skill"].invocation, "model");
});

test("discover indexes backticked /skill references from bodies", () => {
  const root = makeRoot();
  write(join(root, "skills", "grill-me"), "SKILL.md",
    "---\nname: grill-me\ndescription: d\ndisable-model-invocation: true\n---\nRun a `/grilling` session, and mention `/domain-modeling` and `/grilling` again.\nCheck /tmp not a ref. https://x.test/a not a ref.");
  write(join(root, "skills", "grilling"), "SKILL.md", "---\nname: grilling\ndescription: d\n---\nbody");
  const idx = skills.discover(root);
  // de-duplicated, sorted, backticked slash-commands only
  assert.deepEqual(idx["grill-me"].references, ["domain-modeling", "grilling"]);
  // no references in its own body → field absent entirely
  assert.equal(idx["grilling"].references, undefined);
});

test("discover indexes direct Skill tool calls as references", () => {
  const root = makeRoot();
  const body = (name, text) => write(join(root, "skills", name), "SKILL.md", `---\nname: ${name}\ndescription: d\n---\n${text}`);
  // The wording that current upstream releases use.
  body("grill-with-docs", 'Call the Skill tool twice, for "grilling" and "domain-modeling".');
  body("implement", "Then call the Skill tool with `code-review` on the branch, and call the Skill tool with \"tdd\".");
  body("prose", 'Do not call the Skill tool with "never-run". Name "quoted-word" in the summary, and which skills to call the Skill tool for. A "plain" quote.');
  const negations = ["Never call", "Don't call", "Do NOT call", "You cannot call", "You can't call", "Do not ever call", "never call"];
  negations.forEach((words, index) => body(`negated-${index}`, `${words} the Skill tool with "never-run".`));
  const idx = skills.discover(root);
  assert.deepEqual(idx["grill-with-docs"].references, ["domain-modeling", "grilling"]);
  negations.forEach((words, index) => assert.equal(idx[`negated-${index}`].references, undefined, words));
  assert.deepEqual(idx.implement.references, ["code-review", "tdd"]);
  assert.equal(idx.prose.references, undefined);
});

test("lintSkillMetadata surfaces spec-level quality warnings, never false on clean skills", () => {
  const clean = { name: "tdd", path: "/s/tdd", description: "Use when the user wants to build features test-first or mentions red-green-refactor", body_lines: 38 };
  assert.deepEqual(skills.lintSkillMetadata(clean), []);
  assert.ok(skills.lintSkillMetadata({ name: "x", path: "/s/x", description: "" }).some((w) => /missing description/.test(w)));
  assert.ok(skills.lintSkillMetadata({ name: "a", path: "/s/b", description: "d" }).some((w) => /does not match parent directory/.test(w)));
  assert.ok(skills.lintSkillMetadata({ name: "x", path: "/s/x", description: "I create things" }).some((w) => /first-person/.test(w)));
  assert.ok(skills.lintSkillMetadata({ name: "x", path: "/s/x", description: `d${"x".repeat(1025)}` }).some((w) => /spec cap 1024/.test(w)));
  assert.ok(skills.lintSkillMetadata({ name: "x", path: "/s/x", description: "d", body_lines: 501 }).some((w) => /keep under 500/.test(w)));
  assert.ok(skills.lintSkillMetadata({ name: "x", path: "/s/x", description: "d <xml>tag</xml>" }).some((w) => /XML tags/.test(w)));
  assert.ok(skills.lintSkillMetadata({ name: "x", path: "/s/x", description: "d", readiness: "incomplete", missing_files: ["scripts/run.cjs"] }).some((w) => /missing required files: scripts\/run\.cjs/.test(w)));
});

test("tokenBudget reports metadata vs eager-load economics", () => {
  const budget = skills.tokenBudget({
    a: { name: "a", description: "abcd", body_chars: 40 },
    b: { name: "b", description: "efgh", body_chars: 40 },
  });
  assert.deepEqual(budget, { skills: 2, metadataTokens: 3, eagerTokens: 20, savings: 85 });
  assert.deepEqual(skills.tokenBudget({}), { skills: 0, metadataTokens: 0, eagerTokens: 0, savings: 0 });
});

test("backticked references are precise: single-token commands only, self-refs dropped", () => {
  const root = makeRoot();
  write(join(root, "skills", "benchmark"), "SKILL.md",
    "---\nname: benchmark\ndescription: d\n---\nRun `/benchmark` for the suite. Execute `/bin/bash` and `/tmp/x` — never `/scripts/setup.sh`.");
  write(join(root, "skills", "grill-me"), "SKILL.md",
    "---\nname: grill-me\ndescription: d\n---\nRun a `/grilling` session.");
  const idx = skills.discover(root);
  // multi-segment backticked paths never match; own-name reference dropped
  assert.equal(idx["benchmark"].references, undefined);
  assert.deepEqual(idx["grill-me"].references, ["grilling"]);
});

test("discoverAgents indexes project agent files but never the kit's bundled agents/", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-agents-"));
  mkdirSync(join(root, ".claude", "agents"), { recursive: true });
  writeFileSync(join(root, ".claude", "agents", "my-dev.md"), "---\nname: my-dev\ndescription: builds things\n---\nbody\n", "utf-8");
  const idx = skills.discoverAgents(root);
  assert.equal(idx["my-dev"].description, "builds things");
  assert.equal(idx["my-dev"].provider, "claude");
  // kit root: bundled agents/ must not appear as installed
  const bundledRoot = join(ROOT, "agents").replace(/\\/g, "/");
  const kitIdx = skills.discoverAgents();
  assert.equal(Object.values(kitIdx).some((a) => String(a.path).startsWith(bundledRoot + "/")), false);
});

test("a required_files declaration the parser cannot read is flagged, never silent", () => {
  const root = makeRoot();
  write(join(root, "skills", "block-yaml-skill"), "SKILL.md",
    "---\nname: block-yaml-skill\ndescription: declares required files in block YAML\nmetadata:\n  required_files:\n    - scripts/missing.md\n---\nbody");
  const idx = skills.discover(root);
  const entry = idx["block-yaml-skill"];
  assert.equal(entry.required_files_unreadable, true, "unreadable declaration must be flagged on the index entry");
  assert.equal(entry.readiness, undefined, "an unreadable declaration must not manufacture a readiness verdict");
  const warnings = skills.lintSkillMetadata(entry);
  assert.ok(
    warnings.some((warning) => /required_files is declared but cannot be read/.test(warning)),
    `lint must surface the unreadable declaration, got: ${JSON.stringify(warnings)}`,
  );
});

test("an in-folder symlinked required file resolves through containment", () => {
  const root = makeRoot();
  const folder = join(root, "skills", "linked-skill");
  write(folder, "SKILL.md",
    "---\nname: linked-skill\ndescription: uses a symlink\nmetadata: {\"required_files\": [\"link.md\"]}\n---\nbody");
  write(folder, "real.md", "real bytes");
  try {
    symlinkSync(join(folder, "real.md"), join(folder, "link.md"), "file");
  } catch {
    return; // symlink privileges unavailable in this environment
  }
  const idx = skills.discover(root);
  assert.equal(idx["linked-skill"].readiness, "ready", "an in-folder symlink must not be reported missing");
});

function fakeHome() {
  // One copy of `shared` per home root, each with its own description, plus
  // one skill unique to each root.
  const home = mkdtempSync(join(tmpdir(), "dirf-home-"));
  const roots = { agents: ".agents/skills", claude: ".claude/skills", codex: ".codex/skills" };
  for (const [tag, rel] of Object.entries(roots)) {
    write(join(home, rel, "shared"), "SKILL.md", `---\nname: shared\ndescription: ${tag} copy\n---\n${tag} body`);
    write(join(home, rel, `${tag}-only`), "SKILL.md", `---\nname: ${tag}-only\ndescription: only in ${tag}\n---\nbody`);
  }
  write(join(home, ".zcode", "cli", "plugins", "cache", "plugin", "1.0", "skills", "zcode-only"), "SKILL.md",
    "---\nname: zcode-only\ndescription: from the zcode cache\n---\nbody");
  return home;
}

test("discover scans only the running host's home roots by default", () => {
  const home = fakeHome();
  const project = makeRoot();
  const claude = skills.discover(project, { home, host: "claude", invokingRoot: null });
  assert.ok(claude["claude-only"] && claude["agents-only"]);
  assert.equal(claude["codex-only"], undefined, "Codex root is not scanned under Claude");
  assert.equal(claude["zcode-only"], undefined, "zcode cache needs opt-in");
  assert.equal(claude.shared.description, "claude copy", "host root wins a clash");

  const codex = skills.discover(project, { home, host: "codex", invokingRoot: null });
  assert.ok(codex["codex-only"] && codex["agents-only"]);
  assert.equal(codex["claude-only"], undefined, "Claude root is not scanned under Codex");
  assert.equal(codex.shared.description, "codex copy", "host root wins a clash");
});

test("discover scans every home root with scope all, host copy still wins", () => {
  const home = fakeHome();
  const project = makeRoot();
  const idx = skills.discover(project, { home, host: "claude", scope: "all", invokingRoot: null });
  for (const name of ["agents-only", "claude-only", "codex-only", "zcode-only"]) assert.ok(idx[name], name);
  assert.equal(idx.shared.description, "claude copy");
});

test("discover with an unknown host scans the three host roots, not the zcode cache", () => {
  const home = fakeHome();
  const idx = skills.discover(makeRoot(), { home, host: null, invokingRoot: null });
  for (const name of ["agents-only", "claude-only", "codex-only"]) assert.ok(idx[name], name);
  assert.equal(idx["zcode-only"], undefined);
});

test("project skills still win over the host home root", () => {
  const home = fakeHome();
  const project = makeRoot();
  write(join(project, "skills", "shared"), "SKILL.md", "---\nname: shared\ndescription: project copy\n---\nbody");
  assert.equal(skills.discover(project, { home, host: "claude", invokingRoot: null }).shared.description, "project copy");
});

test("the host's copy wins a clash between project host roots", () => {
  const home = mkdtempSync(join(tmpdir(), "dirf-home-"));
  const project = makeRoot();
  for (const tag of ["claude", "codex"]) {
    write(join(project, `.${tag}`, "skills", "twin"), "SKILL.md", `---\nname: twin\ndescription: ${tag} project copy\n---\nbody`);
  }
  // A plain skills/ or nested <root>/X/skills source copy must not beat the
  // host's installed copy.
  write(join(project, "skills", "twin"), "SKILL.md", "---\nname: twin\ndescription: plain project copy\n---\nbody");
  write(join(project, "plugin", "skills", "twin"), "SKILL.md", "---\nname: twin\ndescription: nested source copy\n---\nbody");
  for (const host of ["claude", "codex"]) {
    const opts = { home, host, invokingRoot: null };
    assert.equal(skills.discover(project, opts).twin.description, `${host} project copy`, host);
    const twin = skills.skillClashes(project, opts).find((c) => c.name === "twin");
    assert.match(twin.paths[0].replace(/\\/g, "/"), new RegExp(`\\.${host}/skills/twin$`), host);
  }
});

test("skillClashes lists same-name copies that differ, winner first", () => {
  const home = fakeHome();
  const project = makeRoot();
  const clashes = skills.skillClashes(project, { home, host: "claude", invokingRoot: null });
  const shared = clashes.find((c) => c.name === "shared");
  assert.ok(shared, "shared differs between .agents and .claude");
  assert.match(shared.paths[0].replace(/\\/g, "/"), /\.claude\/skills\/shared$/);
  assert.equal(shared.paths.length, 2, "Codex copy is not scanned under Claude");

  const same = mkdtempSync(join(tmpdir(), "dirf-home-"));
  for (const rel of [".agents/skills", ".claude/skills"]) {
    write(join(same, rel, "twin"), "SKILL.md", "---\nname: twin\ndescription: same\n---\nbody");
  }
  assert.deepEqual(skills.skillClashes(makeRoot(), { home: same, host: "claude", invokingRoot: null }), []);
});
