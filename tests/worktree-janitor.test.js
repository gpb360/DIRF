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

test("owner is read from the worktree path", () => {
  const main = "E:/code/proj";
  assert.equal(worktreeOwner("D:/tools/.t3/worktrees/proj/t3-1", main), "t3");
  assert.equal(worktreeOwner("D:/tools/.codex/worktrees/x/proj", main), "codex");
  assert.equal(worktreeOwner("E:/code/proj/.claude/worktrees/x", main), "claude");
  assert.equal(worktreeOwner("D:/tools/.archon/workspaces/o/proj/worktrees/x", main), "archon");
  assert.equal(worktreeOwner("E:/code/proj/.worktrees/x", main), "repo-local");
  assert.equal(worktreeOwner("E:/code/proj-fix", main), "sibling");
  assert.equal(worktreeOwner("D:/elsewhere/x", main), "other");
});

test("maintenance that rewrites the reflog or touches node_modules does not reset the idle clock", () => {
  const fx = fixture();
  const path = fx.add("maintained", { deps: true, commit: true, push: true });
  const later = new Date(Date.now() + 5 * DAY);
  const reflog = join(git(path, "rev-parse", "--absolute-git-dir"), "logs", "HEAD");
  utimesSync(reflog, later, later);
  utimesSync(join(path, "node_modules"), later, later);
  assert.equal(find(fx.plan(5), "maintained").action, "remove");
});

test("ignored files that exist only in the worktree block removal; copies of the main checkout's do not", () => {
  const fx = fixture();
  const copy = fx.add("env-copy", { commit: true, push: true });
  writeFileSync(join(copy, ".env.local"), "KEY=shared\n");
  const unique = fx.add("env-unique", { commit: true, push: true });
  writeFileSync(join(unique, ".env.local"), "KEY=only-here\n");
  const plan = fx.plan(5);
  assert.equal(find(plan, "env-copy").action, "remove");
  assert.equal(find(plan, "env-unique").action, "keep");
  assert.deepEqual(find(plan, "env-unique").blocked_by, ["local-only ignored files: .env.local"]);
});

test("apply leaves a worktree untouched when it changed after the plan", () => {
  const fx = fixture();
  const path = fx.add("merged", { commit: true, push: true });
  const plan = fx.plan(5);
  writeFileSync(join(path, "late.txt"), "written after planning\n");
  const result = applyJanitor(plan, { store: fx.store });
  assert.match(result.errors[0].error, /changes appeared after the plan/);
  assert.equal(existsSync(join(path, "late.txt")), true);
  assert.deepEqual(listBin(fx.store), []);
});

test("purge deletes old bin entries only while their commit is held elsewhere", () => {
  const fx = fixture();
  fx.add("kept-on-remote", { commit: true, push: true });
  fx.add("lost", { commit: true, push: true });
  applyJanitor(fx.plan(5), { store: fx.store });
  const payload = (branch) => listBin(fx.store).find((receipt) => receipt.branch === branch).payload;
  git(fx.main, "branch", "-D", "lost");
  git(fx.main, "update-ref", "-d", "refs/remotes/origin/lost");

  assert.deepEqual(purgeBin(fx.store, { apply: true }).purged, [], "nothing is older than the default 14 days");
  const dryRun = purgeBin(fx.store, { keepDays: 0 });
  assert.equal(dryRun.due.length, 1);
  assert.equal(existsSync(payload("kept-on-remote")), true, "a dry run deletes nothing");

  const result = purgeBin(fx.store, { keepDays: 0, apply: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.purged.length, 1);
  assert.equal(existsSync(payload("kept-on-remote")), false);
  assert.match(result.blocked[0].reason, /no longer on any branch or remote/);
  assert.equal(existsSync(join(payload("lost"), "feature.txt")), true);
  assert.deepEqual(listBin(fx.store).map((receipt) => receipt.status).sort(), ["in_bin", "purged"], "receipts outlive the purge");
});

test("a binned branch keeps its history and upstream, and comes back by id", () => {
  const fx = fixture();
  const head = looseBranch(fx, "squashed", { push: true });
  squashMerge(fx, "squashed");
  const history = git(fx.main, "reflog", "--format=%H", "squashed");

  const result = applyJanitor(fx.plan(5), { store: fx.store, only: "branches" });
  assert.deepEqual(result.errors, []);
  const [{ id }] = result.branches_binned;
  const [receipt] = listBin(fx.store);
  assert.equal(receipt.verified, true);
  assert.throws(() => git(fx.main, "rev-parse", "--verify", "refs/heads/squashed"));
  assert.equal(git(fx.main, "rev-parse", `refs/heads/${receipt.binned_as}`), head);
  assert.equal(fx.plan(5).branches.some((item) => item.branch.startsWith("dirf-trash/")), false, "a binned branch is not planned again");
  assert.match(formatBinReport(listBin(fx.store)), /0 worktree\(s\), 1 branch\(es\)[\s\S]*squash-merged into origin\/main  branch squashed/);

  restoreFromBin(fx.store, id);
  assert.equal(git(fx.main, "rev-parse", "refs/heads/squashed"), head);
  assert.equal(git(fx.main, "reflog", "--format=%H", "squashed").endsWith(history), true, "the branch's own history is intact");
  assert.equal(git(fx.main, "config", "branch.squashed.remote"), "origin");
});

test("proof: an untracked file on a path longer than Windows allows blocks removal", () => {
  const fx = fixture();
  const path = fx.add("long-untracked", { commit: true, push: true });
  const deep = join(path, "notes", "a".repeat(100), "b".repeat(100), "c".repeat(100));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "idea.md"), "never committed\n");
  const item = fx.plan(5).worktrees.find((entry) => entry.path.endsWith("long-untracked"));
  assert.equal(item.action, "keep");
  assert.deepEqual(item.blocked_by, ["dirty"]);
});

test("proof: binning one worktree does not touch another whose folder is missing", () => {
  const fx = fixture();
  const gone = fx.add("gone", { commit: true });
  const record = git(gone, "rev-parse", "--absolute-git-dir");
  rmSync(gone, { recursive: true, force: true });
  fx.add("merged", { commit: true, push: true });
  assert.equal(applyJanitor(fx.plan(5), { store: fx.store }).binned.length, 1);
  assert.equal(existsSync(join(record, "logs", "HEAD")), true, "git still holds the missing worktree's record and history");
});
