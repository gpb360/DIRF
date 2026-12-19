import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI, HOME, git, run, reviewFor, roundsRepo, normalizedPath, registeredProject, subfolderAndWorktree, legacyRepo, hostRepo, ladderState } from "./helpers/cli-review-harness.js";

test("a re-review of the same commit cannot drop the required new approach", () => {
  const { send, out } = roundsRepo();
  out(send(1, "b"));
  out(send(1, "c"));
  assert.equal(out(send(1, "d")).action, "reconsider_approach");
  assert.equal(out(send(1, "d", { clean: true })).round, 3);
  const refused = send(1, "e");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /approach_change/);
  assert.equal(out(send(1, "e", { target: { approach_change: "Count in the store" } })).round, 4);
  assert.equal(out(send(1, "f", { clean: true })).round, 5, "the rule ends once a new approach is recorded");
});

test("a reset keeps a stated limit unless a review states another", () => {
  const { work, send, out } = roundsRepo();
  assert.equal(out(send(1, "b", { target: { max_rounds: 8 } })).max_rounds, 8);
  assert.equal(run(work, ["review", "reset-rounds", "1", "--reason", "Owner chose to continue"]).status, 0);
  assert.equal(out(send(1, "c")).max_rounds, 8);
  assert.equal(run(work, ["review", "reset-rounds", "1", "--reason", "Owner changed the limit"]).status, 0);
  assert.equal(out(send(1, "d", { target: { max_rounds: 3 } })).max_rounds, 3);
});

test("a review never migrates legacy state", () => {
  const { work, send, out } = legacyRepo();
  const cwd = join(work, "sub");
  mkdirSync(cwd);
  for (const place of [cwd, work]) {
    const refused = send(1, "b", { cwd: place });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /dirf state which/);
  }
  const reset = run(work, ["review", "reset-rounds", "1", "--reason", "Nothing yet"]);
  assert.notEqual(reset.status, 0);
  assert.equal(registeredProject(work), undefined);
  assert.ok(existsSync(join(work, ".dirf", "HANDOFF.md")));

  assert.equal(run(work, ["state", "which"]).status, 0);
  assert.equal(out(send(1, "b")).round, 1);
  assert.ok(existsSync(join(HOME, "projects", registeredProject(work).slug, "HANDOFF.md")));
});

test("a review of an older commit cannot reopen the loop after a stop", () => {
  const { send, out } = roundsRepo();
  out(send(1, "b"));
  out(send(1, "c"));
  out(send(1, "d"));
  out(send(1, "e", { target: { approach_change: "Count in the store" } }));
  assert.equal(out(send(1, "f")).action, "stop_for_person");
  for (const char of ["b", "d"]) {
    const result = out(send(1, char));
    assert.equal(result.action, "stop_for_person");
    assert.equal(result.remaining, 0);
    assert.equal(result.next_review, undefined);
  }
});

test("damaged rounds entries fail with the file name", () => {
  const { send, out } = roundsRepo();
  out(send(78, "b"));
  const projects = join(HOME, "projects");
  const slug = readdirSync(projects).find((name) => {
    try { return readdirSync(join(projects, name, "reviews")).includes("pr-78.json"); } catch { return false; }
  });
  for (const content of ['{"entries":[null]}', '{"entries":[{"head_sha":"x"}]}', '{"entries":[],"max_rounds":"lots"}']) {
    writeFileSync(join(projects, slug, "reviews", "pr-78.json"), content);
    const result = send(78, "c");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /damaged.*pr-78\.json/s);
  }
});

test("dirf review ready rejects historical reports before any live Git lookup", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-review-historical-"));
  const reviewPath = join(root, "review.json");
  const historical = reviewFor("owner/repository", "a".repeat(40), "b".repeat(40));
  historical.schema_version = 1;
  delete historical.target.pr_number;
  historical.verification = [{ command: "npm test", result: "passed" }];
  delete historical.completion;
  writeFileSync(reviewPath, JSON.stringify(historical));

  const result = run(root, ["review", "ready", reviewPath]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /schema version 2/i);
  assert.doesNotMatch(result.stderr, /live pull-request/i);
});

test("dirf review next and record let the host run every ladder step itself", () => {
  const root = mkdtempSync(join(tmpdir(), "dirf-review-host-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  git(root, ["init", "--bare", "-q", origin]);
  git(work, ["init", "-q"]);
  git(work, ["config", "user.email", "dirf@example.invalid"]);
  git(work, ["config", "user.name", "DIRF Test"]);
  git(work, ["remote", "add", "origin", origin]);
  writeFileSync(join(work, "change.txt"), "base\n");
  git(work, ["add", "change.txt"]);
  git(work, ["commit", "-q", "-m", "base"]);
  const base = git(work, ["rev-parse", "HEAD"]);
  writeFileSync(join(work, "change.txt"), "head\n");
  git(work, ["commit", "-q", "-am", "head"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  assert.equal(run(work, ["state", "register"]).status, 0);
  const template = reviewFor(pathToFileURL(origin).href, base, head, 5);

  // The "host": reads each action and does it itself, then records it.
  const step = (args) => {
    const result = run(work, [...args, "--json"]);
    assert.equal(result.status === 0 || result.status === 1, true, result.stderr);
    return JSON.parse(result.stdout);
  };
  let view = step(["review", "next", "--pr", "5", "--check", "npm test"]);
  assert.equal(view.mode, "host");
  assert.equal(view.action.kind, "check");
  assert.equal(view.action.command, "npm test");
  assert.match(view.hint.how, /needs no agent/);
  assert.notEqual(run(work, ["review", "record", "--pr", "5", "--step", "check-1"]).status, 0, "a check needs --status");
  // next again returns the same pending step: nothing ran.
  assert.equal(step(["review", "next", "--pr", "5"]).action.kind, "check");

  view = step(["review", "record", "--pr", "5", "--step", "check-1", "--status", "passed"]);
  const kinds = ["check"];
  while (!view.done) {
    const { action } = view;
    // The host copies --step from record_with, as the playbook says.
    const stepArgs = ["--step", view.record_with.match(/--step (\S+)/)[1]];
    kinds.push(action.kind);
    if (action.kind === "review") {
      const review = JSON.parse(JSON.stringify(template));
      review.target.head_sha = action.head;
      if (action.step !== 4) {
        review.axes.correctness = { status: "finding", evidence: "P2-001" };
        review.findings = [{ id: "P2-001", priority: "P2", confidence: 92, axis: "correctness", title: "Fix the text",
          file: "change.txt", line: 1, body: "The text is wrong. Write the fixed text.", evidence: ["change.txt says head"] }];
      }
      writeFileSync(action.write_to, JSON.stringify(review));
      view = step(["review", "record", "--pr", "5", ...stepArgs]);
    } else if (action.kind === "fix") {
      assert.equal(JSON.parse(readFileSync(action.request, "utf8")).action, "fix_and_update_same_pr");
      writeFileSync(join(work, "change.txt"), "fixed\n");
      git(work, ["commit", "-q", "-am", "fix"]);
      view = step(["review", "record", "--pr", "5", ...stepArgs]);
    } else {
      view = step(["review", "record", "--pr", "5", ...stepArgs, "--status", "passed"]);
    }
  }
  assert.equal(view.report.outcome, "qualified_after_fix");
  assert.deepEqual(kinds, ["check", "review", "review", "review", "fix", "check", "review"]);
  assert.deepEqual(view.report.steps.map(({ kind }) => kind), kinds);
  assert.equal(git(work, ["status", "--porcelain"]), "");

  // A finished run keeps its report; --reset starts over at the new head.
  assert.equal(step(["review", "next", "--pr", "5"]).done, true);
  const fresh = step(["review", "next", "--pr", "5", "--reset"]);
  assert.equal(fresh.done, true, "the fixed head is already qualified in the ledger");
  assert.equal(fresh.report.outcome, "already_qualified");
});

test("dirf review record refuses a mismatched, premature, repeated, or late record and keeps the state", () => {
  const work = hostRepo("dirf-review-host-step-");
  const view = JSON.parse(run(work, ["review", "next", "--pr", "9", "--check", "true", "--json"]).stdout);
  assert.equal(view.record_with, "dirf review record --pr 9 --step check-1 --status passed|failed");
  const refuses = (args, pattern) => {
    const before = ladderState(work, 9);
    const result = run(work, ["review", "record", "--pr", "9", ...args]);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, pattern);
    assert.equal(ladderState(work, 9), before, `state changed by ${args.join(" ")}`);
  };
  refuses(["--step", "1", "--status", "passed"], /--step 1 is not the pending step check-1/);
  assert.equal(run(work, ["review", "record", "--pr", "9", "--step", "check-1", "--status", "passed"]).status, 0);
  // A repeated record of the check is not applied to review step 1.
  refuses(["--step", "check-1", "--status", "passed"], /not the pending step 1/);
  // Review step 1 has no review file yet: premature.
  refuses(["--step", "1"], /has no review at .* yet/);
  // A record without --step is refused and names the pending step.
  refuses([], /needs --step; the pending step is 1\..*--step 1/s);
  const next = JSON.parse(run(work, ["review", "next", "--pr", "9", "--json"]).stdout);
  assert.equal(next.action.kind, "review");
  assert.equal(next.record_with, "dirf review record --pr 9 --step 1");
  // A record after the run finished is refused too.
  assert.equal(run(work, ["review", "record", "--pr", "9", "--step", "1", "--status", "failed"]).status, 1);
  refuses(["--step", "1", "--status", "failed"], /is finished \(error\)/);
});

test("dirf review record refuses a check or review after the checkout moved", () => {
  const work = hostRepo("dirf-review-host-record-moved-");
  assert.equal(run(work, ["review", "next", "--pr", "9", "--check", "true"]).status, 0);
  git(work, ["commit", "-q", "--allow-empty", "-m", "moved"]);
  const before = ladderState(work, 9);
  const moved = run(work, ["review", "record", "--pr", "9", "--step", "check-1", "--status", "passed"]);
  assert.notEqual(moved.status, 0);
  assert.match(moved.stderr, /moved .* outside the ladder.*--reset/s);
  assert.equal(ladderState(work, 9), before);
  git(work, ["reset", "-q", "--hard", "HEAD~1"]);
  assert.equal(run(work, ["review", "record", "--pr", "9", "--step", "check-1", "--status", "passed"]).status, 0);
  writeFileSync(join(work, "a.txt"), "b");
  git(work, ["commit", "-q", "-am", "moved again"]);
  const review = run(work, ["review", "record", "--pr", "9", "--step", "1", "--status", "failed"]);
  assert.notEqual(review.status, 0);
  assert.match(review.stderr, /moved .* outside the ladder/);
  assert.equal(JSON.parse(ladderState(work, 9)).pending.kind, "review");
});
