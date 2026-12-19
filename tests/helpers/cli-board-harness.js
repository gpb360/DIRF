import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CLI = join(process.cwd(), "src", "cli.js");

export const GREEN = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];

export const FAKE_GH = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const statePath = process.env.FAKE_GH_STATE;
const args = process.argv.slice(2);
appendFileSync(statePath + ".log", JSON.stringify(args) + "\\n");
const prs = JSON.parse(readFileSync(statePath, "utf8"));
const [group, verb, ...rest] = args;
if (group === "api") {
  console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
  process.exit(0);
}
if (group !== "pr") { console.error("unexpected"); process.exit(1); }
if (verb === "list") {
  const state = rest[rest.indexOf("--state") + 1];
  console.log(JSON.stringify(prs.filter((pr) => state === "all" || pr.state === "OPEN")));
} else if (verb === "view") {
  const pr = prs.find((item) => item.number === Number(rest[0]));
  if (!pr) { console.error("no pull requests found"); process.exit(1); }
  console.log(JSON.stringify(pr));
} else if (verb === "merge") {
  const pr = prs.find((item) => item.number === Number(rest[0]));
  Object.assign(pr, { state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: "f".repeat(40) } });
  writeFileSync(statePath, JSON.stringify(prs));
}
`;

export function review(prNumber, head, base) {
  const axes = ["spec", "correctness", "concurrency", "security", "data", "frontend", "testing", "standards"];
  return {
    schema_version: 2,
    target: { repository: "https://github.com/example/repo.git", pr_number: prNumber, base_sha: base, head_sha: head, mode: "full" },
    walkthrough: [{ area: "board", summary: "Board fixture", files: ["src/board.js"] }],
    axes: Object.fromEntries(axes.map((axis) => [axis, { status: "checked", evidence: `${axis} checked` }])),
    confidence: { quality: 95, evidence: 91 },
    findings: [],
    verification: [{ command: "npm test", status: "passed", result: "all tests passed" }],
    limitations: [],
    completion: { review_complete: true, required_checks: "passed", unresolved_threads: 0 },
  };
}

export function fixture() {
  const home = mkdtempSync(join(tmpdir(), "dirf-cli-board-home-"));
  const dir = mkdtempSync(join(tmpdir(), "dirf-cli-board-repo-"));
  const tools = mkdtempSync(join(tmpdir(), "dirf-cli-board-gh-"));
  const ghScript = join(tools, "gh.mjs");
  writeFileSync(ghScript, FAKE_GH);
  const ghState = join(tools, "prs.json");
  const env = { DIRF_HOME: home, DIRF_GH: ghScript, FAKE_GH_STATE: ghState, DIRF_ORCHESTRATOR_TOKEN: "" };
  const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir, encoding: "utf8", timeout: 30_000, input, env: { ...process.env, ...env },
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  for (const args of [["init", "-q"], ["config", "user.name", "DIRF Test"], ["config", "user.email", "dirf@example.invalid"], ["commit", "--allow-empty", "-q", "-m", "init"], ["remote", "add", "origin", "https://github.com/example/repo.git"]]) {
    git(...args);
  }
  // Real commits, so the board can verify the review base is the PR merge base.
  const base = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-q", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const createdAt = new Date(Date.now() + 60_000).toISOString();
  writeFileSync(ghState, JSON.stringify([
    { number: 12, title: "Ready", state: "OPEN", url: "https://github.com/example/repo/pull/12", headRefName: "feat/ready", headRefOid: head, baseRefOid: base, createdAt, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: GREEN, body: "" },
  ]));
  assert.equal(run(["setup", dir]).status, 0);
  const built = run(["build", "ready-feature", "add a small cli flag", "--json"]);
  assert.equal(built.status, 0, built.stderr);
  const attemptId = JSON.parse(built.stdout).attempt.id;
  // The PR body names the attempt: a structured, strong link (handoff prose is not).
  const prs = JSON.parse(readFileSync(ghState, "utf8"));
  prs[0].body = `DIRF attempt: ${attemptId}`;
  writeFileSync(ghState, JSON.stringify(prs));
  const progress = run(["record-progress", "Opened PR #12", "--attempt", attemptId, "--next", "Merge PR #12 after review"]);
  assert.equal(progress.status, 0, progress.stderr);
  const reviewDir = join(dir, ".scratch", "dirf-review", "pr-12");
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(join(reviewDir, "review.json"), JSON.stringify(review(12, head, base)));
  const trigger = run(["review", "trigger", join(reviewDir, "review.json")]);
  assert.equal(trigger.status, 0, trigger.stderr);
  const calls = () => existsSync(`${ghState}.log`)
    ? readFileSync(`${ghState}.log`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { dir, home, run, attemptId, calls, env, head };
}
