import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectProjectWorktrees, registerProject } from "../../src/state.js";
import { applyJanitor, formatBinReport, formatJanitorReport, listBin, planJanitor, purgeBin, restoreFromBin, worktreeOwner } from "../../src/worktree-janitor.js";

export const DAY = 86_400_000;

export const IDENTITY = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

export function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.longpaths=true", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY }, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function fixture() {
  const base = mkdtempSync(join(tmpdir(), "dirf-janitor-"));
  process.env.DIRF_HOME = join(base, "dirf-home");
  const remote = join(base, "remote.git");
  mkdirSync(remote);
  git(remote, "init", "-q", "--bare");
  const main = join(base, "proj");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, ".gitignore"), "node_modules/\n.env.local\ndist/\n");
  writeFileSync(join(main, "README.md"), "# test\n");
  writeFileSync(join(main, "package.json"), "{}\n");
  writeFileSync(join(main, ".env.local"), "KEY=shared\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "remote", "add", "origin", remote);
  git(main, "push", "-q", "-u", "origin", "main");
  const root = join(base, ".t3", "worktrees", "proj");
  mkdirSync(root, { recursive: true });
  const { slug } = registerProject(main);
  return {
    main,
    root,
    store: join(base, "bin-store"),
    add(name, { deps = false, commit = false, push = false } = {}) {
      const path = join(root, name);
      git(main, "worktree", "add", "-q", "-b", name, path);
      if (deps) {
        mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
        writeFileSync(join(path, "node_modules", "pkg", "index.js"), "x".repeat(1000));
      }
      if (commit) {
        // Named content keeps two worktrees from producing the same commit hash.
        writeFileSync(join(path, "feature.txt"), `${name}\n`);
        git(path, "add", ".");
        git(path, "commit", "-q", "-m", "work");
      }
      if (push) git(path, "push", "-q", "-u", "origin", name);
      return path;
    },
    plan(daysAhead, options = {}) {
      const now = new Date(Date.now() + daysAhead * DAY);
      return planJanitor(inspectProjectWorktrees(slug, now), { now, ...options });
    },
  };
}

export const find = (plan, branch) => plan.worktrees.find((item) => item.branch === branch);

export function looseBranch(fx, name, { push = false } = {}) {
  const path = fx.add(name, { commit: true, push });
  git(fx.main, "worktree", "remove", "--force", path);
  return git(fx.main, "rev-parse", `refs/heads/${name}`);
}

export function squashMerge(fx, name) {
  git(fx.main, "merge", "-q", "--squash", name);
  git(fx.main, "commit", "-q", "-m", `squash ${name}`);
  git(fx.main, "push", "-q", "origin", "main");
  git(fx.main, "push", "-q", "origin", "--delete", name);
}

export const branchPlan = (plan, name) => plan.branches.find((item) => item.branch === name);

export function snapshot(path) {
  const files = {};
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name === ".git" || item.name === "node_modules") continue;
      const full = join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else files[relative(path, full).replace(/\\/g, "/")] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk(path);
  return {
    files, head: git(path, "rev-parse", "HEAD"), branch: git(path, "rev-parse", "--abbrev-ref", "HEAD"),
    status: git(path, "status", "--porcelain", "--ignored"), index: git(path, "ls-files", "-s"), stash: git(path, "stash", "list"),
  };
}

export const reflog = (path) => git(path, "reflog", "--format=%H").split("\n");
