import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, GREEN, FAKE_GH, review, fixture } from "./helpers/cli-board-harness.js";

test("dirf board works without gh", () => {
  const f = fixture();
  const result = spawnSync(process.execPath, [CLI, "board"], {
    cwd: f.dir, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, ...f.env, DIRF_GH: join(f.dir, "missing-gh-binary") },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /GitHub: unavailable \(gh is not installed\)/);
  assert.match(result.stdout, /ready-feature/);
});

test("dirf cleanup --apply merges with the reviewed head and closes the attempt as shipped", () => {
  const f = fixture();
  const result = f.run(["cleanup", "--apply"], "y\ny\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PR #12: merged \(fffffff\)/);
  assert.match(result.stdout, /ready-feature: closed \(shipped\)/);
  const merge = f.calls().find((args) => args[1] === "merge");
  assert.deepEqual(merge, ["pr", "merge", "12", "--squash", "--match-head-commit", f.head]);
  const attempt = JSON.parse(f.run(["state", "get-attempt", f.attemptId, "--json"]).stdout);
  assert.equal(attempt.status, "closed");
  assert.equal(attempt.outcome, "shipped");
  assert.equal(attempt.closure.prs[0].merge_commit, "f".repeat(40));
  const status = f.run(["project", "status"]);
  assert.doesNotMatch(status.stdout, /ready-feature/);
  assert.match(f.run(["board"]).stdout, /0 open attempt\(s\)/);
});

test("dirf settings sets stale_attempt_days", () => {
  const f = fixture();
  const result = f.run(["settings", "set", "--stale-attempt-days", "3"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).stale_attempt_days, 3);
  assert.match(f.run(["board"]).stdout, /stale \(>3d\)/);
});
