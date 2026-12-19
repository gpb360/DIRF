import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, TIMEOUT, run, writeSkill, writeAgent } from "./helpers/cli-grill-e2e-harness.js";

test("a broken explicit human router fails validation before an attempt is created", () => {
  const home = mkdtempSync(join(tmpdir(), "dirf-grill-broken-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf-grill-broken-target-"));
  const env = { ...process.env, DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_SKILLS_SCOPE: "all" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/fixture/dirf-grill-broken.git"], { cwd: target, timeout: TIMEOUT });
  run(["setup", target], env, target);
  writeSkill(
    home,
    "grill-me",
    "A human command that starts a decision interview",
    "Run a `/missing-engine` session.",
    "disable-model-invocation: true",
  );

  const result = spawnSync(process.execPath, [
    CLI, "build", "broken-grill", "Review PR 47 and grill me about the risks first", "--path", target,
  ], { cwd: target, encoding: "utf8", timeout: TIMEOUT, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Task Routing validation failed/);
  assert.match(result.stderr, /grill-me references unavailable, human-only, or incomplete dependencies: missing-engine/);
  const slug = readdirSync(join(home, "projects"))[0];
  const attempts = join(home, "projects", slug, "attempts");
  assert.equal(existsSync(attempts) ? readdirSync(attempts).length : 0, 0);
});
