import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLI, TIMEOUT } from "./helpers/cli-grill-e2e-harness.js";
import { openCommand } from "../src/open-file.js";

test("Windows opens the page without a shell, whatever is in the path", () => {
  const { command, args, url } = openCommand("C:\\Work\\Sam & Co\\.dirf\\100% #1\\instructions.html", "win32", { SystemRoot: "D:\\Win" });
  assert.equal(command, "D:\\Win\\System32\\rundll32.exe");
  assert.deepEqual(args, ["D:\\Win\\System32\\url.dll,FileProtocolHandler", url]);
  assert.equal(url, "file:///C:/Work/Sam%20&%20Co/.dirf/100%25%20%231/instructions.html");
  assert.equal(openCommand("C:\\a.html", "win32", {}).command, "C:\\Windows\\System32\\rundll32.exe");
});

test("a network path keeps its server", () => {
  assert.equal(openCommand("\\\\server\\share\\a b.html", "win32", {}).url, "file://server/share/a%20b.html");
});

test("macOS and Linux keep their own openers", () => {
  for (const [platform, command] of [["darwin", "open"], ["linux", "xdg-open"]]) {
    const opened = openCommand("/tmp/a b.html", platform);
    assert.equal(opened.command, command);
    assert.deepEqual(opened.args, [opened.url]);
  }
});

function project() {
  const home = mkdtempSync(join(tmpdir(), "dirf-open-home-"));
  const target = mkdtempSync(join(tmpdir(), "dirf open target-"));
  const env = { ...process.env, DIRF_HOME: home, HOME: home, USERPROFILE: home, DIRF_NO_UNFINISHED_NOTICE: "1" };
  execFileSync("git", ["init", "-q"], { cwd: target, timeout: TIMEOUT });
  execFileSync(process.execPath, [CLI, "setup", target], { cwd: target, env, timeout: TIMEOUT });
  const build = (path, ...extra) => spawnSync(process.execPath, [CLI, "build", "demo", "fix the login bug", "--path", target, "--open", ...extra],
    { cwd: target, env: { ...env, ...path }, encoding: "utf8", timeout: TIMEOUT });
  return { home, build };
}

const POSIX = { skip: process.platform === "win32" && "the fake openers are shell scripts" };

test("a missing opener leaves a saved attempt and says what to open", POSIX, () => {
  const { home, build } = project();
  const bin = mkdtempSync(join(tmpdir(), "dirf-open-bin-"));
  writeFileSync(join(bin, "git"), `#!/bin/sh\nPATH=${JSON.stringify(process.env.PATH)} exec git "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const result = build({ PATH: bin, HOME: home });
  assert.equal(result.status, 0, result.stderr);
  const saved = /Spec kit rendered: (.+)/.exec(result.stdout)[1];
  assert.ok(existsSync(saved));
  assert.ok(result.stderr.includes(`Could not open the page (ENOENT). Open this file yourself: ${saved}`), result.stderr);
  assert.doesNotMatch(result.stdout, /Opened:/);
  assert.doesNotMatch(result.stderr, /at ChildProcess/);
});

test("an opener that cannot start for another reason is a note too", POSIX, () => {
  const { build } = project();
  const bin = mkdtempSync(join(tmpdir(), "dirf-open-bin-"));
  const opener = join(bin, process.platform === "darwin" ? "open" : "xdg-open");
  symlinkSync(opener, opener);
  const result = build({ PATH: `${bin}:${process.env.PATH}` }, "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(JSON.parse(result.stdout).workflow));
});

test("--open hands the saved page to the opener, and --json stays readable", POSIX, async () => {
  const { build } = project();
  const bin = mkdtempSync(join(tmpdir(), "dirf-open-bin-"));
  const seen = join(bin, "seen");
  const opener = join(bin, process.platform === "darwin" ? "open" : "xdg-open");
  writeFileSync(opener, `#!/bin/sh\nprintf %s "$1" > ${JSON.stringify(seen)}.part && mv ${JSON.stringify(seen)}.part ${JSON.stringify(seen)}\n`);
  chmodSync(opener, 0o755);
  const result = build({ PATH: `${bin}:${process.env.PATH}` }, "--json");
  assert.equal(result.status, 0, result.stderr);
  const page = join(JSON.parse(result.stdout).workflow, "..", "instructions.html");
  for (let i = 0; i < 100 && !existsSync(seen); i++) await new Promise((done) => setTimeout(done, 50));
  assert.equal(readFileSync(seen, "utf8"), pathToFileURL(page).href);
  assert.ok(existsSync(fileURLToPath(readFileSync(seen, "utf8"))));
});
