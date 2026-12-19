import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectProjectWorktrees, registerProject } from "../src/state.js";
import { applyJanitor, formatBinReport, formatJanitorReport, listBin, planJanitor, purgeBin, restoreFromBin, worktreeOwner } from "../src/worktree-janitor.js";
import { DAY, IDENTITY, git, fixture, find, looseBranch, squashMerge, branchPlan, snapshot, reflog } from "./helpers/worktree-janitor-harness.js";

test("a clean, pushed worktree idle past the limit is removable", () => {
  const fx = fixture();
  fx.add("merged", { commit: true, push: true });
  const item = find(fx.plan(5), "merged");
  assert.equal(item.action, "remove");
  assert.deepEqual(item.blocked_by, []);
  assert.deepEqual(item.proof.held_by, ["refs/remotes/origin/merged"]);
  assert.equal(item.proof.merged_into, null, "pushed, but not part of the default branch");
});

test("a worktree owned by a live attempt is kept", () => {
  const fx = fixture();
  fx.add("owned", { deps: true, commit: true, push: true });
  const now = new Date(Date.now() + 5 * DAY);
  const entries = inspectProjectWorktrees(registerProject(fx.main).slug, now)
    .map((entry) => entry.branch === "owned" ? { ...entry, attempt_id: "a1", attempt_status: "in_progress" } : entry);
  const item = find(planJanitor(entries, { now }), "owned");
  assert.equal(item.action, "keep");
  assert.deepEqual(item.blocked_by, ["live attempt"]);
});

test("apply moves a removable worktree to the recycle bin and deletes only dependencies and residue", () => {
  const fx = fixture();
  const merged = fx.add("merged", { deps: true, commit: true, push: true });
  writeFileSync(join(merged, ".env.local"), "KEY=shared\n");
  const dirty = fx.add("dirty", { deps: true, commit: true, push: true });
  writeFileSync(join(dirty, "scratch.txt"), "uncommitted\n");
  const local = fx.add("local-only", { deps: true, commit: true });
  mkdirSync(join(fx.root, "residue", "node_modules"), { recursive: true });
  mkdirSync(join(fx.root, "has-work"));
  writeFileSync(join(fx.root, "has-work", "notes.md"), "keep me\n");
  const head = git(merged, "rev-parse", "HEAD");

  const result = applyJanitor(fx.plan(5), { store: fx.store });
  assert.deepEqual(result.errors, []);
  assert.equal(result.binned.length, 1);
  const [receipt] = listBin(fx.store);
  assert.equal(receipt.status, "in_bin");
  assert.equal(receipt.verified, true);
  assert.equal(receipt.head, head);
  assert.deepEqual(receipt.proof.held_by, ["refs/remotes/origin/merged"]);
  assert.deepEqual(receipt.after, { commit_present: true, branch_at_head: true, branch_free: true, moved: true, dependencies_deleted: true });

  assert.equal(existsSync(merged), false);
  assert.equal(existsSync(join(receipt.payload, "feature.txt")), true, "the folder is kept in the bin");
  assert.equal(existsSync(join(receipt.payload, ".env.local")), true, "ignored files travel with it");
  assert.equal(existsSync(join(receipt.payload, "node_modules")), false);
  assert.equal(git(fx.main, "rev-parse", "refs/heads/merged"), head);
  assert.equal(git(receipt.payload, "rev-parse", "HEAD"), head, "git still knows the binned worktree");
  assert.equal(fx.plan(5).worktrees.some((item) => item.path.includes(".dirf-trash")), false, "a binned worktree is not planned again");
  assert.equal(git(fx.main, "status", "--porcelain"), "");

  assert.equal(existsSync(join(local, "node_modules")), false);
  assert.equal(existsSync(join(local, "feature.txt")), true);
  assert.equal(existsSync(join(dirty, "scratch.txt")), true);
  assert.equal(existsSync(join(dirty, "node_modules")), false);
  assert.equal(existsSync(join(fx.root, "residue")), false);
  assert.equal(existsSync(join(fx.root, "has-work", "notes.md")), true);
  assert.deepEqual(fx.plan(5).orphans.map((item) => item.path.split("/").pop()), ["has-work"], "the bin is not an orphan");
  const actions = readFileSync(join(fx.store, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).action).sort();
  assert.deepEqual(actions, ["bin", "orphan", "shed", "shed"]);
});

test("restore uses a detached HEAD when the branch has moved on", () => {
  const fx = fixture();
  const path = fx.add("merged", { commit: true, push: true });
  const head = git(path, "rev-parse", "HEAD");
  const [{ id }] = applyJanitor(fx.plan(5), { store: fx.store }).binned;
  git(fx.main, "branch", "-f", "merged", "main");
  assert.equal(restoreFromBin(fx.store, id).restored_as, "detached HEAD");
  assert.equal(git(path, "rev-parse", "HEAD"), head);
  assert.equal(git(path, "status", "--porcelain"), "");
});

test("a branch is removable only when the default branch holds its work", () => {
  const fx = fixture();
  fx.add("checked-out", { commit: true, push: true });
  git(fx.main, "branch", "merged-branch", "main");
  looseBranch(fx, "only-copy");
  looseBranch(fx, "open", { push: true });
  looseBranch(fx, "squashed", { push: true });
  squashMerge(fx, "squashed");
  looseBranch(fx, "abandoned", { push: true });
  git(fx.main, "push", "-q", "origin", "--delete", "abandoned");

  const objectsBefore = git(fx.main, "count-objects", "-v");
  const plan = fx.plan(5);
  assert.equal(git(fx.main, "count-objects", "-v"), objectsBefore, "planning writes nothing into the repository");
  assert.deepEqual([branchPlan(plan, "merged-branch").action, branchPlan(plan, "merged-branch").proof], ["remove", { merged_into: "refs/remotes/origin/main" }]);
  assert.deepEqual([branchPlan(plan, "squashed").action, branchPlan(plan, "squashed").proof], ["remove", { squash_merged_into: "refs/remotes/origin/main" }]);
  assert.match(branchPlan(plan, "only-copy").reason, /never pushed/);
  assert.equal(branchPlan(plan, "open").reason, "pushed, not merged");
  assert.match(branchPlan(plan, "abandoned").reason, /remote branch is gone/);
  assert.equal(branchPlan(plan, "checked-out").reason, "checked out in a worktree");
  assert.equal(branchPlan(plan, "main").action, "keep");
  assert.deepEqual(plan.totals.branches, { count: 7, removable: 2 });
  assert.equal(branchPlan(fx.plan(0), "merged-branch").reason, "recent");
  assert.match(formatJanitorReport(plan), /squashed: \w{7} squash-merged into origin\/main[\s\S]*BRANCHES kept/);
  assert.deepEqual(fx.plan(5, { branches: false }).branches, []);
});

test("proof: a bin and restore round trip returns every file and all git state unchanged", () => {
  const fx = fixture();
  const path = fx.add("round-trip", { commit: true, push: true });
  mkdirSync(join(path, "src", "nested"), { recursive: true });
  writeFileSync(join(path, "src", "nested", "ünïcødé name.txt"), "non-ASCII file name\n");
  writeFileSync(join(path, "src", "crlf.txt"), "line one\r\nline two\r\n");
  writeFileSync(join(path, "src", "binary.bin"), Buffer.from([0, 255, 1, 254, 13, 10, 0]));
  writeFileSync(join(path, "src", "read-only.txt"), "read-only\n");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "more work");
  git(path, "push", "-q");
  chmodSync(join(path, "src", "read-only.txt"), 0o444);
  writeFileSync(join(path, ".env.local"), "KEY=shared\n");
  // An ignored build output whose full path is longer than the 260 characters Windows allows by default.
  const deep = join(path, "dist", "a".repeat(100), "b".repeat(100), "c".repeat(100));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "bundle.js"), "built\n");
  // Stashed work lives in the shared repository, not in the worktree.
  writeFileSync(join(path, "README.md"), "# stashed edit\n");
  git(path, "stash", "-q");
  const before = snapshot(path);
  const historyBefore = reflog(path);
  assert.ok(Object.keys(before.files).length >= 9);

  const result = applyJanitor(fx.plan(5), { store: fx.store });
  assert.deepEqual(result.errors, []);
  assert.equal(existsSync(path), false);
  restoreFromBin(fx.store, result.binned[0].id);

  assert.deepEqual(snapshot(path), before);
  assert.deepEqual(reflog(path).slice(-historyBefore.length), historyBefore, "the worktree's own history is intact");
  git(path, "stash", "pop", "-q");
  assert.equal(readFileSync(join(path, "README.md"), "utf8"), "# stashed edit\n");
});

test("proof: a worktree that a running program uses is left untouched", { skip: process.platform !== "win32" && "only Windows refuses to move a folder that is in use" }, async () => {
  const fx = fixture();
  const path = fx.add("in-use", { deps: true, commit: true, push: true });
  const before = snapshot(path);
  const program = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: path, stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    const result = applyJanitor(fx.plan(5), { store: fx.store });
    assert.match(result.errors[0].error, /left untouched/);
    assert.deepEqual(result.binned, []);
    assert.deepEqual(listBin(fx.store), []);
    assert.deepEqual(snapshot(path), before);
    assert.equal(existsSync(join(path, "node_modules", "pkg", "index.js")), true, "dependencies stay when the move is refused");
  } finally {
    program.kill();
  }
});

test("proof: many worktrees round trip in one run, twice", () => {
  const fx = fixture();
  const names = Array.from({ length: 6 }, (_, index) => `batch-${index}`);
  const before = Object.fromEntries(names.map((name) => [name, snapshot(fx.add(name, { deps: true, commit: true, push: true }))]));
  for (const round of [1, 2]) {
    const result = applyJanitor(fx.plan(5), { store: fx.store });
    assert.deepEqual(result.errors, [], `round ${round}`);
    assert.equal(result.binned.length, names.length);
    for (const item of result.binned) restoreFromBin(fx.store, item.id);
    for (const name of names) {
      const after = snapshot(join(fx.root, name));
      // Dependencies are deleted by design, so git no longer reports the ignored folder.
      assert.deepEqual({ ...after, status: "" }, { ...before[name], status: "" }, `${name}, round ${round}`);
    }
  }
});
