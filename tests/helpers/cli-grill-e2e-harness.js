import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."), "src", "cli.js");

export const TIMEOUT = 30_000;

export function run(args, env, cwd) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: TIMEOUT,
    env: { ...process.env, ...env },
  });
}

export function writeSkill(home, name, description, body, extraFrontmatter = "") {
  const folder = join(home, ".codex", "skills", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    extraFrontmatter,
    "---",
    body,
    "",
  ].filter(Boolean).join("\n"));
}

export function writeAgent(home, name) {
  const folder = join(home, ".codex", "agents");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${name}.md`), [
    "---",
    `name: ${name}`,
    `description: Installed ${name} for the end-to-end fixture`,
    "---",
    "Use the generated work contract.",
    "",
  ].join("\n"));
}
