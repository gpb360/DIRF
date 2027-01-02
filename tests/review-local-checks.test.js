import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as report from "../skills/code-review/scripts/review-report.mjs";

const head = "b".repeat(40);
const commands = [["pnpm", "run", "lint"], ["node", "test.mjs"]];
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dirf-local-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = { application: commands, database: [["node", "db.mjs"]] };
  const result = {
    startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:01:00Z",
    commit: head, workingTree: "", passed: true,
    suites: [{ name: "application", status: "passed", checks: commands.map((command) => ({ command, status: "passed", exitCode: 0 })) }],
  };
  const review = {
    schema_version: 2,
    target: { repository: "https://github.com/owner/repo", pr_number: 105, base_sha: "a".repeat(40), head_sha: head, mode: "full" },
    walkthrough: [{ area: "gate", summary: "Verify local evidence", files: ["gate.js"] }],
    axes: Object.fromEntries(report.REVIEW_AXES.map((axis) => [axis, { status: "checked", evidence: "Reviewed" }])),
    confidence: { quality: 96, evidence: 94 }, findings: [], limitations: [],
    verification: [{ command: "pnpm validate:local --suite application", status: "passed", result: "All application checks passed" }],
    completion: { review_complete: true, required_checks: "passed", unresolved_threads: 0 },
    local_checks: { report: "report.json", sha256: "", manifest: "scripts/suites.json", suites: ["application"], reason: "Owner requires local application checks. Database rollout remains held." },
  };
  const save = () => {
    const bytes = JSON.stringify(result);
    writeFileSync(join(root, "report.json"), bytes);
    if (review.local_checks) review.local_checks.sha256 = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(root, "review.json"), JSON.stringify(review));
  };
  let runs = [], statuses = [], threads = [], workflows = 0;
  const io = {
    gitOutput: (args) => {
      if (args[0] === "ls-remote") return args.includes("--exit-code") ? head : "c".repeat(40);
      if (args[0] === "rev-list") return `${"c".repeat(40)} ${"a".repeat(40)} ${head}`;
      if (args[0] === "merge-base") return "a".repeat(40);
      if (args[0] === "status") return "";
      if (args[0] === "diff") return "gate.js\0";
      if (args[0] === "remote") return review.target.repository;
      if (args.join(" ") === "rev-parse --show-toplevel") return root;
      if (args[0] === "rev-parse") return head;
      if (args[0] === "show") { assert.equal(args[1], `${"a".repeat(40)}:scripts/suites.json`); return JSON.stringify(manifest); }
      throw new Error(`Unexpected git: ${args}`);
    },
    gitSucceeds: () => true,
    githubRequest: (args) => {
      if (args.includes("graphql")) return { data: { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false } } } } } };
      if (args.some((arg) => arg.includes("/statuses?"))) return statuses;
      if (args.some((arg) => arg.includes("/actions/runs?"))) return { total_count: workflows, workflow_runs: [] };
      return { total_count: runs.length, check_runs: runs };
    },
  };
  save();
  return { root, result, review, manifest, io, save, ready: () => report.run(["ready", join(root, "review.json")], io),
    hosted: (value) => { runs = value.runs || []; statuses = value.statuses || []; threads = value.threads || []; workflows = value.workflows || 0; } };
}

test("local mode verifies a hash-bound completed suite without hosted runs and names its scope", (t) => {
  const f = fixture(t);
  assert.match(f.ready(), /local suites: application/i);
  assert.match(f.ready(), /excluded suites: database/i);
});

test("default hosted mode still rejects zero checks", (t) => {
  const f = fixture(t);
  delete f.review.local_checks; f.save();
  assert.throws(f.ready, /all live pull-request checks passed/);
});

test("local mode blocks stale, dirty, failed, incomplete and reduced reports", (t) => {
  for (const mutate of [
    (r) => { r.commit = "d".repeat(40); },
    (r) => { r.workingTree = "M src/app.js"; },
    (r) => { r.passed = false; },
    (r) => { delete r.completedAt; },
    (r) => { r.completedAt = r.startedAt.replace("2026", "2025"); },
    (r) => { r.suites[0].status = "running"; },
    (r) => { r.suites[0].checks.pop(); },
    (r) => { r.suites[0].checks[0].exitCode = 1; },
    (r) => { r.suites[0].checks[0].status = "pending"; },
    (r) => { r.suites[0].checks.reverse(); },
    (r) => { r.suites.push(r.suites[0]); },
  ]) {
    const f = fixture(t); mutate(f.result); f.save();
    assert.throws(f.ready, /local/i);
  }
});

test("local mode rejects missing or altered evidence and unsafe paths", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "report.json"), "{}");
  assert.throws(f.ready, /hash/i);
  f.save(); rmSync(join(f.root, "report.json"));
  assert.throws(f.ready, /local/i);
  for (const path of ["../report.json", "C:\\report.json", "/report.json"]) {
    f.review.local_checks.report = path; f.save();
    assert.throws(f.ready, /local_checks.report/);
  }
});

test("local opt-in requires a reason, hash, tracked manifest and nonempty unique suite selection", (t) => {
  for (const mutate of [
    (c) => { c.reason = ""; }, (c) => { c.sha256 = "no"; },
    (c) => { c.manifest = "../suites.json"; }, (c) => { c.suites = []; },
    (c) => { c.suites = ["application", "application"]; }, (c) => { c.suites = ["missing"]; },
  ]) {
    const f = fixture(t); mutate(f.review.local_checks);
    writeFileSync(join(f.root, "review.json"), JSON.stringify(f.review));
    assert.throws(f.ready, /local/i);
  }
  const f = fixture(t);
  const fixtureOutput = f.io.gitOutput;
  f.io.gitOutput = (args) => { if (args[0] === "show") throw new Error("not tracked"); return fixtureOutput(args); };
  assert.throws(f.ready, /local/i);
});

test("suite names that could forge terminal output are refused", (t) => {
  const f = fixture(t);
  f.manifest["db\u001b[2K\nReady: approved"] = commands;
  assert.throws(f.ready, /invalid suite name/);
  const g = fixture(t); g.review.local_checks.suites = ["app\nReady"]; g.save();
  assert.throws(g.ready, /local_checks.suites/);
});

test("local reports cannot escape the checkout through a junction", (t) => {
  const f = fixture(t), other = fixture(t);
  mkdirSync(join(f.root, "scratch"));
  symlinkSync(other.root, join(f.root, "scratch", "outside"), "junction");
  f.review.local_checks.report = "scratch/outside/report.json"; f.save();
  assert.throws(f.ready, /checkout/i);
});

test("local evidence never overrides hosted failures, pending checks or unresolved threads", (t) => {
  for (const value of [
    { runs: [{ id: 1, app: { id: 8329, slug: "vercel" }, name: "preview", started_at: "2026-01-01T00:00:00Z", status: "completed", conclusion: "failure" }] },
    { runs: [{ id: 1, app: { id: 8329, slug: "vercel" }, name: "preview", started_at: "2026-01-01T00:00:00Z", status: "in_progress", conclusion: null }] },
    { statuses: [{ id: 1, context: "preview", created_at: "2026-01-01T00:00:00Z", state: "pending" }] },
    { threads: [{ isResolved: false }] },
    { workflows: 1 },
    { runs: [{ id: 1, app: { id: 8329, slug: "vercel" }, name: "preview", started_at: "2026-01-01T00:00:00Z", status: "completed", conclusion: "skipped" }] },
  ]) {
    const f = fixture(t); f.hosted(value);
    assert.throws(f.ready, /live pull-request/);
  }
});

test("a merged PR still verifies after its local report is deleted", (t) => {
  const f = fixture(t), merge = "c".repeat(40), openOutput = f.io.gitOutput;
  f.io.gitOutput = (args) => {
    if (args[0] !== "ls-remote" || args.includes("--exit-code")) return openOutput(args);
    return args[2].endsWith("/merge") ? "" : `${merge}\trefs/heads/main`;
  };
  f.io.pullRequest = () => ({ state: "MERGED", mergedAt: "2026-01-02T00:00:00Z", mergeCommit: { oid: merge }, headRefOid: head, baseRefOid: "a".repeat(40), baseRefName: "main" });
  rmSync(join(f.root, "report.json"));
  assert.match(f.ready(), /^Verified: the review matches merged PR #105/);
});
