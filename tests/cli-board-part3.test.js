import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, GREEN, FAKE_GH, review, fixture } from "./helpers/cli-board-harness.js";

test("dirf cleanup is a dry run by default and merges nothing", () => {
  const f = fixture();
  const result = f.run(["cleanup"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Cleanup \(dry run\) — 2 proposed action\(s\)/);
  assert.match(result.stdout, /\[merge\] Squash-merge PR #12/);
  assert.match(result.stdout, /\[close\] Close ready-feature as shipped/);
  assert.match(result.stdout, /Nothing changed/);
  assert.equal(f.calls().some((args) => args[1] === "merge"), false);
  const json = JSON.parse(f.run(["cleanup", "--json"]).stdout);
  assert.equal(json.applied, false);
  assert.deepEqual(json.actions.map((action) => action.kind), ["merge", "close"]);
});

test("dirf attempt close records shipped work with manual evidence", () => {
  const f = fixture();
  assert.notEqual(f.run(["attempt", "close", f.attemptId]).status, 0);
  const result = f.run(["attempt", "close", f.attemptId, "--prs", "#12", "--commits", "abc1234", "--evidence", "merged by hand"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updated .*: closed/);
  const attempt = JSON.parse(f.run(["state", "get-attempt", f.attemptId, "--json"]).stdout);
  assert.deepEqual(attempt.closure.prs.map((pr) => pr.number), [12]);
  assert.deepEqual(attempt.closure.commits, ["abc1234"]);
  assert.equal(attempt.closure.verified_by, "manual");
});
