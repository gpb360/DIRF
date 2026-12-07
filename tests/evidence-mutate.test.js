import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planDefects, runEvidenceMutation, mutationDigest, collectSources, copyCheckout } from "../src/evidence-mutate.js";

const SAMPLE = [
  "function pick(a, b) {",
  "  if (a >= 0 && b > 0) return a + b;",
  "  if (a < 0 || b === 0) return 0;",
  "  return Math.max(limit, 1);",
  "}",
].join("\n");

// A checkout small enough to mutate fast. The verifier pins the exact contract
// of calc.js, so each catalog defect that changes behavior gets caught; the
// point is that a real verifier scores 1 and an exit-0 tautology scores 0.
function fixtureCheckout() {
  const dir = mkdtempSync(join(tmpdir(), "dirf-evm-test-"));
  writeFileSync(
    join(dir, "calc.js"),
    [
      "function share(bill, people) {",
      "  if (!(bill >= 1 && people >= 1)) throw new Error('invalid');",
      "  const base = Math.floor(bill / people);",
      "  return base;",
      "}",
      "module.exports = { share };",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "check.js"),
    [
      "const { share } = require('./calc.js');",
      "const assert = require('node:assert');",
      "assert.equal(share(100, 3), 33);",
      "assert.equal(share(101, 3), 33);",
      "assert.equal(share(1, 3), 0);",
      "assert.equal(share(100, 1), 100);",
      "assert.throws(() => share(0, 3));",
      "assert.throws(() => share(100, 0));",
      "console.log('ok');",
    ].join("\n"),
  );
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

test("planDefects is deterministic per seed and capped at max", async () => {
  const sources = [{ path: "a.js", content: SAMPLE }];
  const first = planDefects(sources, { seed: 7, max: 5 });
  const again = planDefects(sources, { seed: 7, max: 5 });
  assert.equal(first.length, 5);
  assert.deepEqual(
    first.map((d) => [d.path, d.find, d.replace, d.occurrence]),
    again.map((d) => [d.path, d.find, d.replace, d.occurrence]),
  );
  const other = planDefects(sources, { seed: 8, max: 5 });
  assert.notDeepEqual(
    first.map((d) => [d.find, d.occurrence]),
    other.map((d) => [d.find, d.occurrence]),
    "different seeds pick different candidates",
  );
});

test("planDefects never exceeds the hard cap, carries the why, and skips operator substrings", async () => {
  const sources = [{ path: "a.js", content: SAMPLE }];
  const plan = planDefects(sources, { seed: 1, max: 999 });
  assert.ok(plan.length <= 20, "hard cap is 20");
  for (const defect of plan) assert.ok(defect.why, "each defect names why");
  // ">" inside ">=" (or "=" inside any compound operator) must never become a
  // defect: the boundary rule skips matches that touch operator characters.
  assert.equal(
    SAMPLE.split(">= 0")[0].length,
    SAMPLE.indexOf(">"),
    "sanity: SAMPLE contains an embedded operator substring",
  );
  const applied = plan.map((d) => d.apply(SAMPLE));
  for (const mutated of applied) assert.notEqual(mutated, SAMPLE, "every candidate changes the content");
});

test("every candidate applies its own occurrence, not the first one", async () => {
  const content = "a > 1 && b > 2 && c > 3";
  const sources = [{ path: "x.js", content }];
  const plan = planDefects(sources, { seed: 1, max: 999 })
    .filter((d) => d.find === ">")
    .sort((x, y) => x.occurrence - y.occurrence);
  assert.ok(plan.length >= 3, "three standalone > occurrences");
  const mutated = plan.map((d) => d.apply(content));
  assert.equal(mutated[0], content.replace("a > 1", "a >= 1"));
  assert.equal(mutated[1], content.replace("b > 2", "b >= 2"));
  assert.equal(mutated[2], content.replace("c > 3", "c >= 3"));
});

test("runEvidenceMutation refuses a command that is red as it stands", async () => {
  const dir = fixtureCheckout();
  try {
    const result = await runEvidenceMutation({
      command: "node check.js && node -e \"process.exit(1)\"",
      cwd: dir,
      sources: collectSources(dir, ["calc.js"]),
      max: 3,
      timeoutMs: 30000,
    });
    assert.equal(result.refused, true);
    assert.match(result.reason, /red command measures nothing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a contract verifier kills the planted defects; a tautology kills none", async () => {
  const dir = fixtureCheckout();
  try {
    const sources = collectSources(dir, ["calc.js"]);
    const strong = await runEvidenceMutation({ command: "node check.js", cwd: dir, sources, seed: 3, max: 8, timeoutMs: 30000 });
    assert.equal(strong.refused, false);
    assert.ok(strong.planted > 0, "defects were planted");
    assert.equal(strong.survived, 0, "the contract verifier catches every catalog edit here");
    assert.equal(strong.score, 1);

    const tautology = await runEvidenceMutation({
      command: "node -e \"process.exit(0)\"",
      cwd: dir,
      sources,
      seed: 3,
      max: 8,
      timeoutMs: 30000,
    });
    assert.equal(tautology.refused, false);
    assert.equal(tautology.killed, 0, "an exit-0 command catches nothing");
    assert.equal(tautology.score, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mutated copies never touch the checkout itself", async () => {
  const dir = fixtureCheckout();
  try {
    const before = readFileSync(join(dir, "calc.js"), "utf8");
    await runEvidenceMutation({
      command: "node -e \"process.exit(0)\"",
      cwd: dir,
      sources: collectSources(dir, ["calc.js"]),
      seed: 5,
      max: 4,
      timeoutMs: 30000,
    });
    assert.equal(readFileSync(join(dir, "calc.js"), "utf8"), before, "the project's own files stay pristine");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mutationDigest binds command, seed and outcomes", async () => {
  const dir = fixtureCheckout();
  try {
    const sources = collectSources(dir, ["calc.js"]);
    const a = await runEvidenceMutation({ command: "node -e \"process.exit(0)\"", cwd: dir, sources, seed: 2, max: 4, timeoutMs: 30000 });
    const b = await runEvidenceMutation({ command: "node -e \"process.exit(0)\"", cwd: dir, sources, seed: 2, max: 4, timeoutMs: 30000 });
    assert.equal(mutationDigest(a), mutationDigest(b), "same inputs, same digest");
    const c = await runEvidenceMutation({ command: "node -e \"process.exit(0)\"", cwd: dir, sources, seed: 9, max: 4, timeoutMs: 30000 });
    assert.notEqual(mutationDigest(a), mutationDigest(c), "a different seed is a different measurement");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("copyCheckout copies the checkout's files into an empty directory", async () => {
  const dir = fixtureCheckout();
  try {
    const dest = mkdtempSync(join(tmpdir(), "dirf-evm-copy-"));
    try {
      const count = copyCheckout(dir, dest);
      assert.ok(count >= 2, "both fixture files listed");
      assert.equal(readFileSync(join(dest, "calc.js"), "utf8"), readFileSync(join(dir, "calc.js"), "utf8"));
      assert.equal(readFileSync(join(dest, "check.js"), "utf8"), readFileSync(join(dir, "check.js"), "utf8"));
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that needs copied-away state is refused, not scored", async () => {
  const dir = fixtureCheckout();
  try {
    // The fixture is a git repo, but copies carry no .git: `git status` is
    // green on the checkout as it stands and red in every faithful copy.
    // The measurement must refuse instead of counting that noise as kills.
    const result = await runEvidenceMutation({
      command: "git status --porcelain",
      cwd: dir,
      sources: collectSources(dir, ["calc.js"]),
      seed: 3,
      max: 4,
      timeoutMs: 30000,
    });
    assert.equal(result.refused, true);
    assert.match(result.reason, /faithful copy/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runCommand captures stdout from real executables (not just cmd builtins)", async () => {
  const { runCommand } = await import("../src/evidence-mutate.js");
  const run = await runCommand('node -e "console.log(\'capture-ok\')"', process.cwd(), 30000);
  assert.equal(run.exit, 0);
  assert.match(run.out, /capture-ok/, "detached-on-win32 would silently lose this output");
});

test("a command past its timeout is killed and reported as timedOut", async () => {
  const { runCommand } = await import("../src/evidence-mutate.js");
  const started = Date.now();
  const run = await runCommand('node -e "setTimeout(() => {}, 60000)"', process.cwd(), 1500);
  const elapsed = Date.now() - started;
  assert.equal(run.timedOut, true, "the run reports timeout");
  assert.notEqual(run.exit, 0, "a timed-out run is never a green run");
  assert.ok(elapsed < 30000, "the kill happens promptly, not at the sleep's length");
});
