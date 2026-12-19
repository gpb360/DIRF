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

test("a fresh worktree is kept and the main checkout is never a candidate", () => {
  const fx = fixture();
  fx.add("fresh", { deps: true, commit: true, push: true });
  const plan = fx.plan(0);
  assert.equal(find(plan, "fresh").action, "keep");
  assert.equal(find(plan, "fresh").owner, "t3");
  assert.equal(find(fx.plan(30), "main").action, "keep");
});

test("unpushed commits block removal but not shedding", () => {
  const fx = fixture();
  fx.add("local-only", { deps: true, commit: true });
  const item = find(fx.plan(5), "local-only");
  assert.equal(item.action, "shed");
  assert.deepEqual(item.blocked_by, ["unpushed"]);
});

test("folders in a worktree root that git does not list are orphans", () => {
  const fx = fixture();
  fx.add("listed", { commit: true, push: true });
  mkdirSync(join(fx.root, "residue", "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(fx.root, "residue", "node_modules", "pkg", "index.js"), "x".repeat(500));
  mkdirSync(join(fx.root, "has-work"));
  writeFileSync(join(fx.root, "has-work", "notes.md"), "keep me\n");
  mkdirSync(join(fx.root, "logs-only"));
  writeFileSync(join(fx.root, "logs-only", "test.log"), "evidence\n");
  // A folder that holds another project's checkout is not this project's orphan.
  mkdirSync(join(fx.root, "container", "other-project", ".git"), { recursive: true });
  const plan = fx.plan(0);
  const byName = Object.fromEntries(plan.orphans.map((item) => [item.path.split("/").pop(), item]));
  assert.deepEqual(Object.keys(byName).sort(), ["has-work", "logs-only", "residue"]);
  assert.equal(byName.residue.action, "remove");
  assert.equal(byName["has-work"].action, "report");
  assert.equal(byName["logs-only"].action, "report");
  assert.equal(byName.residue.owner, "t3");
});

test("apply can be limited to one step", () => {
  const fx = fixture();
  fx.add("merged", { commit: true, push: true });
  const local = fx.add("local-only", { deps: true, commit: true });
  mkdirSync(join(fx.root, "residue", "node_modules"), { recursive: true });
  const result = applyJanitor(fx.plan(5), { store: fx.store, only: "remove" });
  assert.deepEqual([result.binned.length, result.shed.length, result.orphans_removed.length, result.errors.length], [1, 0, 0, 0]);
  assert.equal(existsSync(join(local, "node_modules")), true);
  assert.equal(existsSync(join(fx.root, "residue")), true);
  assert.throws(() => applyJanitor(fx.plan(5), { store: fx.store, only: "everything" }), /--only takes one of/);
});

test("the CLI reports a dry run, bins on --apply and restores by id", () => {
  const fx = fixture();
  const path = fx.add("merged", { commit: true, push: true });
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, "worktree", ...args], { cwd: fx.main, encoding: "utf8" });
  const janitor = (...flags) => run("janitor", "--no-sizes", "--shed-days", "0", "--remove-days", "0", ...flags);
  const report = janitor();
  assert.match(report, /dry run/);
  assert.match(report, /remove\s+1/);
  assert.match(report, /on origin\/merged/);
  assert.equal(existsSync(path), true);
  assert.match(janitor("--apply"), /Moved 1 worktree\(s\) to the recycle bin/);
  assert.equal(existsSync(path), false);
  const [{ id }] = JSON.parse(run("bin", "--json"));
  assert.match(run("purge"), /Nothing in the recycle bin is old enough/);
  assert.match(run("restore", id), /Restored/);
  assert.equal(existsSync(join(path, "feature.txt")), true);
});

test("purge deletes a binned branch only while the default branch still holds its work", () => {
  const fx = fixture();
  git(fx.main, "branch", "merged-branch", "main");
  git(fx.main, "branch", "moved-in-bin", "main");
  const other = looseBranch(fx, "only-copy");
  applyJanitor(fx.plan(5), { store: fx.store, only: "branches" });
  const receipt = (branch) => listBin(fx.store).find((item) => item.branch === branch);
  git(fx.main, "update-ref", `refs/heads/${receipt("moved-in-bin").binned_as}`, other);
  git(fx.main, "branch", "merged-branch", "main");

  assert.equal(purgeBin(fx.store, { keepDays: 0 }).due.length, 1);
  const result = purgeBin(fx.store, { keepDays: 0, apply: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.purged.map((item) => item.path), ["branch merged-branch"]);
  assert.match(result.blocked[0].reason, /changed while it was in the bin/);
  assert.throws(() => git(fx.main, "rev-parse", "--verify", `refs/heads/${receipt("merged-branch").binned_as}`));
  assert.equal(git(fx.main, "rev-parse", `refs/heads/${receipt("moved-in-bin").binned_as}`), other);
  assert.throws(() => restoreFromBin(fx.store, receipt("merged-branch").id), /already purged/);
});

test("proof: commits that only the worktree's history holds survive the bin and garbage collection", () => {
  const fx = fixture();
  const path = fx.add("amended", { commit: true, push: true });
  writeFileSync(join(path, "abandoned.txt"), "work that was reset away\n");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "abandoned");
  const abandoned = git(path, "rev-parse", "HEAD");
  git(path, "reset", "-q", "--hard", "HEAD~1");

  const [{ id }] = applyJanitor(fx.plan(5), { store: fx.store }).binned;
  git(fx.main, "gc", "-q", "--prune=now");
  git(fx.main, "cat-file", "-e", `${abandoned}^{commit}`);
  restoreFromBin(fx.store, id);
  assert.ok(reflog(path).includes(abandoned));
  assert.match(git(path, "show", `${abandoned}:abandoned.txt`), /reset away/);
});

test("proof: purge refuses a binned worktree that gained files, and deletes one that did not", () => {
  const fx = fixture();
  const longPath = fx.add("long-path", { commit: true, push: true });
  const deep = join(longPath, "dist", "a".repeat(100), "b".repeat(100), "c".repeat(100));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "bundle.js"), "built\n");
  fx.add("touched", { commit: true, push: true });
  applyJanitor(fx.plan(5), { store: fx.store });
  const receipt = (branch) => listBin(fx.store).find((item) => item.branch === branch);
  writeFileSync(join(receipt("touched").payload, "new-notes.md"), "written while in the bin\n");

  const result = purgeBin(fx.store, { keepDays: 0, apply: true });
  assert.deepEqual(result.purged.map((item) => item.id), [receipt("long-path").id]);
  assert.equal(existsSync(receipt("long-path").payload), false);
  assert.equal(result.errors.length, 1);
  assert.equal(readFileSync(join(receipt("touched").payload, "new-notes.md"), "utf8"), "written while in the bin\n");
  assert.equal(receipt("touched").status, "in_bin");
});
