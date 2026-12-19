import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, GREEN, FAKE_GH, review, fixture } from "./helpers/cli-board-harness.js";

test("dirf board --json shows the attempt, its PR, and review confidence at the current head", () => {
  const f = fixture();
  const result = f.run(["board", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const board = JSON.parse(result.stdout);
  assert.equal(board.github.available, true);
  const attempt = board.attempts.find((item) => item.id === f.attemptId);
  assert.ok(attempt, "attempt is on the board");
  assert.equal(attempt.next_action, "Merge PR #12 after review");
  const pr = attempt.prs.find((item) => item.number === 12);
  assert.equal(pr.review.at_current_head, true);
  assert.deepEqual(pr.review.confidence, { quality: 95, evidence: 91 });
  assert.equal(pr.checks, "passing");
  assert.equal(pr.ready_to_merge, true);

  const human = f.run(["board"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /DIRF board — .* 1 open attempt\(s\) · 0 stale \(>7d\) · 1 PR\(s\) ready to merge/);
  assert.match(human.stdout, /READY PR #12 · review PASS q95\/e91 @head · checks passing · mergeable/);
});

test("dirf cleanup --apply asks per item and declining leaves everything open", () => {
  const f = fixture();
  const result = f.run(["cleanup", "--apply"], "n\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Merge PR #12\? \[y\/N\]/);
  assert.equal(f.calls().some((args) => args[1] === "merge"), false);
  const attempt = JSON.parse(f.run(["state", "get-attempt", f.attemptId, "--json"]).stdout);
  assert.notEqual(attempt.status, "closed");
});

test("dirf build surfaces unfinished work on stderr without blocking", () => {
  const f = fixture();
  const result = f.run(["build", "another-idea", "add another flag", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  JSON.parse(result.stdout);
  assert.match(result.stderr, /Unfinished work in this project: 1 open attempt\(s\), 1 PR\(s\) passing review but not merged\./);
  assert.match(result.stderr, /PR #12 ready to merge/);
  assert.match(result.stderr, /See all: dirf board · Close finished work: dirf cleanup/);
  const plan = f.run(["plan", "planned-idea", "plan a feature"]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stderr, /Unfinished work in this project: 2 open attempt\(s\)/);
});
