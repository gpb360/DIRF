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

test("an idle worktree sheds node_modules before it is old enough to remove", () => {
  const fx = fixture();
  const path = fx.add("idle", { deps: true, commit: true, push: true });
  mkdirSync(join(path, "tools", "node_modules"), { recursive: true });
  const item = find(fx.plan(2), "idle");
  assert.equal(item.action, "shed");
  assert.equal(item.shed_paths.length, 1, "node_modules with no package.json beside it cannot be reinstalled, so it stays");
  assert.ok(item.shed_paths[0].endsWith("idle/node_modules"));
  assert.ok(item.bytes >= 1000);
  assert.equal(existsSync(join(path, "node_modules")), true, "planning deletes nothing");
});

test("a dirty worktree is never removable", () => {
  const fx = fixture();
  const path = fx.add("dirty", { commit: true, push: true });
  writeFileSync(join(path, "scratch.txt"), "uncommitted\n");
  const item = find(fx.plan(5), "dirty");
  assert.equal(item.action, "keep");
  assert.deepEqual(item.blocked_by, ["dirty"]);
});

test("sizes can be skipped", () => {
  const fx = fixture();
  fx.add("idle", { deps: true, commit: true, push: true });
  assert.equal(find(fx.plan(2, { sizes: false }), "idle").bytes, null);
});

test("restore puts a binned worktree back on its branch with its files", () => {
  const fx = fixture();
  const path = fx.add("merged", { deps: true, commit: true, push: true });
  writeFileSync(join(path, ".env.local"), "KEY=shared\n");
  const [{ id }] = applyJanitor(fx.plan(5), { store: fx.store }).binned;
  assert.match(formatBinReport(listBin(fx.store)), /1 worktree\(s\)[\s\S]*on origin\/merged/);

  const receipt = restoreFromBin(fx.store, id);
  assert.equal(receipt.restored_as, "merged");
  assert.equal(readFileSync(join(path, "feature.txt"), "utf8"), "merged\n");
  assert.equal(existsSync(join(path, ".env.local")), true);
  assert.equal(git(path, "status", "--porcelain"), "");
  assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), "merged");
  assert.equal(existsSync(receipt.payload), false);
  assert.throws(() => restoreFromBin(fx.store, id), /already restored/);
});

test("the report names each candidate and the totals", () => {
  const fx = fixture();
  fx.add("merged", { commit: true, push: true });
  fx.add("local-only", { deps: true, commit: true });
  const report = formatJanitorReport(fx.plan(5));
  assert.match(report, /remove\s+1/);
  assert.match(report, /shed\s+1/);
  assert.match(report, /merged/);
  assert.match(report, /unpushed/);
  assert.match(report, /dry run/i);
});

test("a binned branch is not restored over a new branch of the same name", () => {
  const fx = fixture();
  git(fx.main, "branch", "merged-branch", "main");
  const [{ id }] = applyJanitor(fx.plan(5), { store: fx.store, only: "branches" }).branches_binned;
  git(fx.main, "branch", "merged-branch", "main");
  assert.throws(() => restoreFromBin(fx.store, id), /exists again/);
  assert.equal(listBin(fx.store)[0].status, "in_bin");
});

test("proof: deleting dependencies and residue never follows a link out of the folder", () => {
  const fx = fixture();
  const outside = join(fx.root, "..", "..", "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "precious.txt"), "not part of any worktree\n");
  const link = (dir) => { mkdirSync(dir, { recursive: true }); symlinkSync(outside, join(dir, "linked"), "junction"); };
  link(join(fx.add("shed-me", { deps: true, commit: true }), "node_modules"));
  link(join(fx.add("bin-me", { deps: true, commit: true, push: true }), "node_modules"));
  link(join(fx.root, "residue", "node_modules"));

  const result = applyJanitor(fx.plan(5), { store: fx.store });
  assert.deepEqual(result.errors, []);
  assert.equal(result.binned.length, 1);
  assert.equal(result.shed.length, 1);
  assert.equal(result.orphans_removed.length, 1);
  assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "not part of any worktree\n");
});

test("proof: restore refuses an occupied location, and a stale plan changes nothing", () => {
  const fx = fixture();
  const path = fx.add("merged", { commit: true, push: true });
  const plan = fx.plan(5);
  const [{ id, payload }] = applyJanitor(plan, { store: fx.store }).binned;

  const again = applyJanitor(plan, { store: fx.store });
  assert.equal(again.binned.length, 0);
  assert.match(again.errors[0].error, /left untouched/);
  assert.equal(listBin(fx.store).length, 1);

  git(fx.main, "worktree", "add", "-q", path, "merged");
  assert.throws(() => restoreFromBin(fx.store, id), /original location is occupied/);
  assert.equal(existsSync(join(payload, "feature.txt")), true);
  assert.equal(listBin(fx.store)[0].status, "in_bin");
});
