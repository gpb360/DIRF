#!/usr/bin/env node
// Enforce the AGENTS.md invariant: "src/state.js is the only module that
// reads/writes canonical state." Flags lexical store-access construction in
// src/ outside state.js:
//   - any reference to the DIRF_HOME environment variable
//   - a ".dirf" path segment joined onto homedir() (host store path)
// Modules that need a store path must take it from a state.js export
// (for example storeHome()), never construct it themselves.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const OWNER = "src/state.js";

export function findStoreAccess(source, filePath) {
  const normalized = String(filePath).replaceAll("\\", "/");
  if (normalized === OWNER || normalized.endsWith(`/${OWNER}`)) return [];
  const findings = [];
  String(source).split(/\r?\n/).forEach((line, index) => {
    const number = index + 1;
    const text = line.trim();
    if (/\bDIRF_HOME\b/.test(line)) {
      findings.push({ file: normalized, line: number, text, reason: "references the DIRF_HOME store-root variable outside state.js" });
    } else if (/["']\.dirf["']/.test(line) && /\bhomedir\s*\(/.test(line)) {
      findings.push({ file: normalized, line: number, text, reason: "constructs a host store path instead of taking it from state.js" });
    }
  });
  return findings;
}

export function scanSourceDir(dir) {
  const findings = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      findings.push(...scanSourceDir(path));
    } else if (entry.endsWith(".js")) {
      findings.push(...findStoreAccess(readFileSync(path, "utf-8"), path));
    }
  }
  return findings;
}

function main() {
  const srcDir = join(root, "src");
  const findings = scanSourceDir(srcDir);
  if (findings.length > 0) {
    console.error("state boundary violations (only src/state.js may touch the canonical store):");
    for (const finding of findings) {
      console.error(`  ${finding.file}:${finding.line} — ${finding.reason}\n    ${finding.text}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log("state boundary ok: no store access outside src/state.js");
}

if (process.argv[1] && process.argv[1].replaceAll("\\", "/").endsWith("scripts/check-state-boundary.js")) {
  main();
}
