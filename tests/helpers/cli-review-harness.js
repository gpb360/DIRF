import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const CLI = join(process.cwd(), "src", "cli.js");

export const HOME = mkdtempSync(join(tmpdir(), "dirf-review-home-"));

export function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function run(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", timeout: 30_000, env: { ...process.env, DIRF_HOME: HOME },
  });
}

export function reviewFor(repository, base, head, prNumber = 1) {
  const axes = ["spec", "correctness", "concurrency", "security", "data", "frontend", "testing", "standards"];
  return {
    schema_version: 2,
    target: { repository, pr_number: prNumber, base_sha: base, head_sha: head, mode: "full" },
    walkthrough: [{ area: "workflow", summary: "Checks the updated review workflow", files: ["change.txt"] }],
    axes: Object.fromEntries(axes.map((axis) => [axis, { status: "checked", evidence: `${axis} checked` }])),
    confidence: { quality: 90, evidence: 90 },
    findings: [],
    verification: [{ command: "npm test", status: "passed", result: "all tests passed" }],
    limitations: [],
    completion: { review_complete: true, required_checks: "passed", unresolved_threads: 0 },
  };
}

export function roundsRepo({ register = true } = {}) {
  const work = mkdtempSync(join(tmpdir(), "dirf-rounds-"));
  git(work, ["init", "-q"]);
  git(work, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  git(work, ["-c", "user.email=dirf@example.invalid", "-c", "user.name=DIRF", "commit", "-q", "--allow-empty", "-m", "base"]);
  if (register) assert.equal(run(work, ["state", "register"]).status, 0);
  const send = (pr, char, { clean = false, target = {}, cwd = work } = {}) => {
    const body = reviewFor("https://github.com/owner/repo.git", "a".repeat(40), char.repeat(40), pr);
    body.target = { ...body.target, ...target };
    if (!clean) {
      body.findings = [{
        id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Keep the count",
        file: "change.txt", line: 1, body: "The count restarts after a review.", evidence: ["A fixture shows it"],
      }];
      body.axes.correctness = { status: "finding", evidence: "P2-001" };
    }
    const path = join(work, ".git", "review.json");
    writeFileSync(path, JSON.stringify(body));
    return run(cwd, ["review", "trigger", path]);
  };
  const out = (result) => {
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { work, send, out };
}

export const normalizedPath = (path) => realpathSync(path).replaceAll("\\", "/").toLowerCase();

export function registeredProject(work) {
  const { projects } = JSON.parse(readFileSync(join(HOME, "projects.json"), "utf8"));
  return Object.values(projects).find((project) => {
    try { return normalizedPath(project.main_path) === normalizedPath(work); } catch { return false; }
  });
}

export function subfolderAndWorktree(work) {
  const sub = join(work, "sub", "deep");
  mkdirSync(sub, { recursive: true });
  const worktree = `${work}-wt`;
  git(work, ["worktree", "add", "-q", worktree, "-b", "wt"]);
  return { sub, worktree };
}

export function legacyRepo() {
  const repo = roundsRepo({ register: false });
  mkdirSync(join(repo.work, ".dirf"));
  writeFileSync(join(repo.work, ".dirf", "config.json"), "{}\n");
  writeFileSync(join(repo.work, ".dirf", "HANDOFF.md"), "# Legacy handoff\n");
  return repo;
}

export function hostRepo(prefix) {
  const work = mkdtempSync(join(tmpdir(), prefix));
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  writeFileSync(join(work, "a.txt"), "a");
  git(work, ["add", "a.txt"]);
  git(work, ["commit", "-q", "-m", "a"]);
  assert.equal(run(work, ["state", "register"]).status, 0);
  return work;
}

export const ladderState = (work, pr) => readFileSync(join(work, ".git", "dirf-review-loop", `pr-${pr}`, "loop-state.json"), "utf8");
