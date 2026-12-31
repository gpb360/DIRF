// Attempts share one copy of the policy. Each attempt has its own HTML view,
// and the kickoff prompt is a separate file only when an attempt had one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TIMEOUT, run } from "./helpers/cli-grill-e2e-harness.js";
import { policyFiles } from "../src/policy.js";
import { saveSharedFiles } from "../src/state.js";

function project() {
  const home = mkdtempSync(join(tmpdir(), "dirf-store-once-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf-store-once-target-"));
  const env = { DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_NO_UNFINISHED_NOTICE: "1" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);
  const build = (name, task) => {
    const built = JSON.parse(run(["build", name, task, "--path", target, "--json"], env, target));
    return { id: built.attempt.id, folder: dirname(built.workflow) };
  };
  return { env, target, build };
}

const policyPath = (folder) => {
  const readme = readFileSync(join(folder, "README.md"), "utf8");
  const link = /Read \[policy\.md\]\(([^)]+)\) before editing/.exec(readme);
  assert.ok(link, "the README links the policy");
  assert.ok(!link[1].includes("\\"), "the link uses forward slashes");
  return resolve(folder, link[1]);
};

test("attempts of one project link the same saved policy", () => {
  const { build } = project();
  const first = build("one", "fix the login bug");
  const second = build("two", "review this pull request");
  const policy = policyPath(first.folder);
  assert.equal(policyPath(second.folder), policy);
  assert.equal(readdirSync(dirname(dirname(policy))).length, 1);
  for (const [name, text] of Object.entries(policyFiles())) {
    assert.equal(readFileSync(join(dirname(policy), name), "utf8"), text, name);
  }
  for (const { folder } of [first, second]) {
    for (const name of ["policy.md", "policy", "kickoff.md"]) {
      assert.equal(existsSync(join(folder, name)), false, name);
    }
  }
  const readme = readFileSync(join(second.folder, "README.md"), "utf8");
  const topic = /\[policy\/pull-requests\.md\]\(([^)]+)\)/.exec(readme);
  assert.ok(existsSync(resolve(second.folder, topic[1])));
});

test("every attempt has a complete HTML view", () => {
  const { env, target, build } = project();
  for (const [name, task] of [["two", "review this pull request"], ["one", "fix the login bug"]]) {
    const { id, folder } = build(name, task);
    const path = join(folder, "instructions.html");
    const html = readFileSync(path, "utf8");
    for (const heading of ["Next step", "Kickoff prompt", "Objective &amp; Definition of Done", "Phases", "Skill flow", "Agent roster", "If blocked"]) {
      assert.ok(html.includes(`<h2>${heading}</h2>`), `${name}: ${heading}`);
    }
    // One file that opens anywhere: its style is inside it.
    assert.match(html, /<style>/);
    assert.doesNotMatch(html, /<link|<script src/);
    // Resume claims the checkout, so only one attempt can do it.
    if (name !== "one") continue;
    rmSync(path);
    run(["resume", id, "--path", target, "--json"], env, target);
    assert.equal(readFileSync(path, "utf8"), html, "resume restores the view");
  }
});

test("changed content gets its own folder, and the earlier version stays", (t) => {
  const before = process.env.DIRF_HOME;
  process.env.DIRF_HOME = mkdtempSync(join(tmpdir(), "dirf-store-once-shared-"));
  t.after(() => { if (before === undefined) delete process.env.DIRF_HOME; else process.env.DIRF_HOME = before; });
  const first = saveSharedFiles("demo", "policy", { "policy.md": "one\n", "policy/a.md": "same\n" });
  const second = saveSharedFiles("demo", "policy", { "policy.md": "two\n", "policy/a.md": "same\n" });
  assert.notEqual(first, second);
  assert.equal(readFileSync(join(first, "policy.md"), "utf8"), "one\n");
  assert.equal(readFileSync(join(second, "policy.md"), "utf8"), "two\n");
  assert.equal(saveSharedFiles("demo", "policy", { "policy/a.md": "same\n", "policy.md": "one\n" }), first, "the order of files does not matter");
  assert.equal(readdirSync(dirname(first)).length, 2);
});

test("a policy changed by hand is restored", () => {
  const { env, target, build } = project();
  const { id, folder } = build("one", "fix the login bug");
  const policy = policyPath(folder);
  writeFileSync(policy, "# Edited\n");
  run(["resume", id, "--path", target, "--json"], env, target);
  assert.equal(readFileSync(policy, "utf8"), policyFiles()["policy.md"]);
});

test("an attempt saved by an earlier version still resumes", () => {
  const { env, target, build } = project();
  const { id, folder } = build("old", "fix the login bug");
  writeFileSync(join(folder, "policy.md"), "# Old copy\n");
  mkdirSync(join(folder, "policy"));
  writeFileSync(join(folder, "policy", "old-topic.md"), "# Old topic\n");
  writeFileSync(join(folder, "kickoff.md"), "old prompt\n");
  writeFileSync(join(folder, "instructions.html"), "old view");
  run(["resume", id, "--path", target, "--json"], env, target);
  assert.equal(existsSync(join(folder, "policy.md")), false);
  assert.equal(existsSync(join(folder, "policy")), false);
  assert.ok(existsSync(policyPath(folder)));
  // Files that the attempt already had stay, with current content.
  assert.match(readFileSync(join(folder, "kickoff.md"), "utf8"), /^You are executing the "old" DIRF workflow/);
  assert.match(readFileSync(join(folder, "instructions.html"), "utf8"), /^<!doctype html>/);
});

test("the kickoff prompt prints without writing files", () => {
  const { env, target, build } = project();
  const { id, folder } = build("one", "fix the login bug");
  const before = readdirSync(folder).sort();
  assert.match(run(["render", id, "--path", target, "--kickoff"], env, target), /^You are executing the "one" DIRF workflow/);
  assert.deepEqual(readdirSync(folder).sort(), before);
  const refused = (args, message) => assert.throws(() => run(args, env, target), (error) => message.test(`${error.message}${error.stderr || ""}${error.stdout || ""}`));
  refused(["render", id, "--path", target, "--kickoff", "--open"], /cannot be combined with --open/);
  refused(["build", "two", "fix it", "--path", target, "--kickoff"], /only with render/);
});
