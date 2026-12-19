import { test } from "node:test";
import assert from "node:assert/strict";
import { findStoreAccess, scanSourceDir } from "../scripts/check-state-boundary.js";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const violations = (line) => findStoreAccess(line, "src/skills.js");

test("flags homedir() joined with the .dirf store segment", () => {
  const found = violations(`const files = [{ path: join(homedir(), ".dirf", "trusted-sources.json") }];`);
  assert.equal(found.length, 1);
  assert.equal(found[0].line, 1);
  assert.match(found[0].reason, /constructs a host store path/);
});

test("flags DIRF_HOME references outside state.js", () => {
  const found = violations(`return process.env.DIRF_HOME || join(homedir(), ".dirf");`);
  assert.equal(found.length, 1);
  assert.match(found[0].reason, /DIRF_HOME/);
});

test("does not flag project-scoped .dirf paths or store-name prose", () => {
  assert.equal(violations(`files.push({ path: join(projectRoot, ".dirf", "trusted-sources.json") });`).length, 0);
  assert.equal(violations(`const SKIPPED_DIRS = new Set([".git", "node_modules", ".dirf"]);`).length, 0);
});

test("does not flag homedir() used for non-store paths", () => {
  assert.equal(violations(`const dir = join(homedir(), ".zcode", "skills");`).length, 0);
});

test("does not flag .dirf-materialized.json markers", () => {
  assert.equal(violations(`writeFileSync(join(folder, ".dirf-materialized.json"), "{}");`).length, 0);
});

test("exempts src/state.js", () => {
  const found = findStoreAccess(`export function storeHome() {\n  return process.env.DIRF_HOME || join(homedir(), ".dirf");\n}\n`, "src/state.js");
  assert.equal(found.length, 0);
});

test("scanSourceDir walks a tree and reports normalized paths", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-boundary-"));
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(join(root, "clean.js"), `const dir = join(homedir(), ".zcode");\n`);
  writeFileSync(join(root, "nested", "dirty.js"), `const p = join(homedir(), ".dirf", "x");\n`);
  const found = scanSourceDir(root);
  assert.equal(found.length, 1);
  assert.match(found[0].file.replace(/\\/g, "/"), /nested\/dirty\.js$/);
  assert.equal(found[0].line, 1);
});
