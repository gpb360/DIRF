#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { isAbsolute, win32 } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { validateLocalChecks, verifyLocalChecks } from "./local-checks.mjs";

export const REVIEW_AXES = [
  "spec",
  "correctness",
  "concurrency",
  "security",
  "data",
  "frontend",
  "testing",
  "standards",
];

const AXIS_STATUSES = new Set(["checked", "finding", "not_applicable"]);
const PRIORITIES = ["P0", "P1", "P2", "P3"];
const PRIORITY_ORDER = new Map(PRIORITIES.map((priority, index) => [priority, index]));
const MODES = new Set(["full", "incremental"]);
const ORIGINS = new Set(["introduced", "pre_existing"]);
// A defect that already exists at the base still blocks at these priorities.
const PRE_EXISTING_BLOCKING = new Set(["P0", "P1"]);
const VERIFICATION_STATUSES = new Set(["passed", "pending", "failed"]);
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const CHECK_RUN_PAGE_SIZE = 100;

export class ReviewValidationError extends Error {
  constructor(errors) {
    super(`Invalid review artifact:\n- ${errors.join("\n- ")}`);
    this.name = "ReviewValidationError";
    this.errors = errors;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function score(value) {
  return Number.isInteger(value) && value >= 0 && value <= 100;
}

function relativeFile(value) {
  return nonEmptyString(value) && !isAbsolute(value) && !win32.isAbsolute(value)
    && !value.replaceAll("\\", "/").split("/").includes("..");
}

function repositoryUrl(value) {
  if (!nonEmptyString(value) || /\s/.test(value)) return false;
  if (/^git@[^:]+:.+/.test(value)) return true;
  try {
    const parsed = new URL(value);
    return Boolean(parsed.protocol && parsed.pathname && (parsed.protocol === "file:" || parsed.hostname));
  } catch {
    return false;
  }
}

export function validateReview(review) {
  const errors = [];

  if (!isObject(review)) throw new ReviewValidationError(["root must be an object"]);
  if (![1, 2].includes(review.schema_version)) errors.push("schema_version must equal 1 or 2");
  const strict = review.schema_version === 2;

  if (!isObject(review.target)) {
    errors.push("target must be an object");
  } else {
    if (!nonEmptyString(review.target.repository)) errors.push("target.repository is required");
    else if (strict && !repositoryUrl(review.target.repository)) errors.push("target.repository must be the canonical repository URL");
    if (strict && (!Number.isInteger(review.target.pr_number) || review.target.pr_number < 1)) errors.push("target.pr_number must be a positive integer");
    if (!SHA_PATTERN.test(review.target.base_sha || "")) errors.push("target.base_sha must be a 40-character Git SHA");
    if (!SHA_PATTERN.test(review.target.head_sha || "")) errors.push("target.head_sha must be a 40-character Git SHA");
    if (review.target.base_sha === review.target.head_sha) errors.push("target.base_sha and target.head_sha must differ");
    if (!MODES.has(review.target.mode)) errors.push("target.mode must be full or incremental");
    if (strict && review.target.mode === "incremental" && !SHA_PATTERN.test(review.target.previous_head_sha || "")) {
      errors.push("target.previous_head_sha must be a 40-character Git SHA in incremental mode");
    }
    if (review.target.round !== undefined && (!Number.isInteger(review.target.round) || review.target.round < 1)) {
      errors.push("target.round must be a positive integer");
    }
    if (review.target.max_rounds !== undefined && (!Number.isInteger(review.target.max_rounds) || review.target.max_rounds < 1)) {
      errors.push("target.max_rounds must be a positive integer");
    }
    if (review.target.approach_change !== undefined && !nonEmptyString(review.target.approach_change)) {
      errors.push("target.approach_change must be a non-empty string");
    }
  }

  if (!Array.isArray(review.walkthrough) || review.walkthrough.length === 0) {
    errors.push("walkthrough must contain at least one changed area");
  } else {
    review.walkthrough.forEach((item, index) => {
      if (!isObject(item)) {
        errors.push(`walkthrough[${index}] must be an object`);
        return;
      }
      if (!nonEmptyString(item.area)) errors.push(`walkthrough[${index}].area is required`);
      if (!nonEmptyString(item.summary)) errors.push(`walkthrough[${index}].summary is required`);
      if (!Array.isArray(item.files) || item.files.length === 0 || item.files.some((file) => !relativeFile(file))) {
        errors.push(`walkthrough[${index}].files must contain repository-relative paths`);
      }
    });
  }

  if (!isObject(review.axes)) {
    errors.push("axes must be an object");
  } else {
    for (const axis of REVIEW_AXES) {
      const result = review.axes[axis];
      if (!isObject(result)) {
        errors.push(`axes.${axis} must be an object`);
        continue;
      }
      if (!AXIS_STATUSES.has(result.status)) errors.push(`axes.${axis}.status is invalid`);
      if (!nonEmptyString(result.evidence)) errors.push(`axes.${axis}.evidence is required`);
    }
  }

  if (!isObject(review.confidence)) {
    errors.push("confidence must be an object");
  } else {
    if (!score(review.confidence.quality)) errors.push("confidence.quality must be an integer from 0 through 100");
    if (!score(review.confidence.evidence)) errors.push("confidence.evidence must be an integer from 0 through 100");
  }

  if (!Array.isArray(review.findings)) {
    errors.push("findings must be an array");
  } else {
    const ids = new Set();
    review.findings.forEach((finding, index) => {
      const at = `findings[${index}]`;
      if (!isObject(finding)) {
        errors.push(`${at} must be an object`);
        return;
      }
      if (!nonEmptyString(finding.id)) errors.push(`${at}.id is required`);
      else if (ids.has(finding.id)) errors.push(`${at}.id must be unique`);
      else ids.add(finding.id);
      if (!PRIORITY_ORDER.has(finding.priority)) errors.push(`${at}.priority must be P0, P1, P2, or P3`);
      if (!Number.isInteger(finding.confidence) || finding.confidence < 80 || finding.confidence > 100) {
        errors.push(`${at}.confidence must be an integer from 80 through 100`);
      }
      if (!REVIEW_AXES.includes(finding.axis)) errors.push(`${at}.axis is invalid`);
      if (!nonEmptyString(finding.title)) errors.push(`${at}.title is required`);
      if (!relativeFile(finding.file)) errors.push(`${at}.file must be a repository-relative path`);
      if (!Number.isInteger(finding.line) || finding.line < 1) errors.push(`${at}.line must be a positive integer`);
      if (!nonEmptyString(finding.body)) errors.push(`${at}.body is required`);
      if (!Array.isArray(finding.evidence) || finding.evidence.length === 0 || finding.evidence.some((item) => !nonEmptyString(item))) {
        errors.push(`${at}.evidence must contain at least one concrete item`);
      }
      if (finding.origin !== undefined && !ORIGINS.has(finding.origin)) {
        errors.push(`${at}.origin must be introduced or pre_existing`);
      }
      if (finding.origin === "pre_existing" && !nonEmptyString(finding.base_evidence)) {
        errors.push(`${at}.base_evidence must show that the defect exists at target.base_sha`);
      }
    });
  }

  if (isObject(review.axes) && Array.isArray(review.findings)) {
    for (const axis of REVIEW_AXES) {
      const hasFinding = review.findings.some((finding) => finding?.axis === axis);
      const status = review.axes[axis]?.status;
      if (hasFinding && status !== "finding") errors.push(`axes.${axis}.status must be finding when that axis has a published finding`);
      if (!hasFinding && status === "finding") errors.push(`axes.${axis}.status cannot be finding without a published finding`);
    }
  }

  if (!Array.isArray(review.verification)) {
    errors.push("verification must be an array");
  } else {
    review.verification.forEach((item, index) => {
      const missingCore = !isObject(item) || !nonEmptyString(item.command) || !nonEmptyString(item.result);
      const invalidStatus = strict && !VERIFICATION_STATUSES.has(item?.status);
      if (missingCore || invalidStatus) {
        errors.push(strict
          ? `verification[${index}] requires command, status (passed, pending, or failed), and result`
          : `verification[${index}] requires command and result`);
      }
    });
  }

  if (!Array.isArray(review.limitations) || review.limitations.some((item) => !nonEmptyString(item))) {
    errors.push("limitations must be an array of non-empty strings");
  }
  if (strict && !isObject(review.completion)) {
    errors.push("completion must be an object");
  } else if (review.completion !== undefined) {
    if (typeof review.completion.review_complete !== "boolean") errors.push("completion.review_complete must be true or false");
    if (!VERIFICATION_STATUSES.has(review.completion.required_checks)) {
      errors.push("completion.required_checks must be passed, pending, or failed");
    }
    if (!Number.isInteger(review.completion.unresolved_threads) || review.completion.unresolved_threads < 0) {
      errors.push("completion.unresolved_threads must be a non-negative integer");
    }
  }
  if (Array.isArray(review.verification) && review.verification.length === 0 && Array.isArray(review.limitations) && review.limitations.length === 0) {
    errors.push("record at least one verification result or limitation");
  }
  if (Object.hasOwn(review, "verdict")) errors.push("verdict is derived and must not be stored in the artifact");

  if (Object.hasOwn(review, "local_checks")) errors.push(...validateLocalChecks(review.local_checks, review.schema_version));
  if (errors.length > 0) throw new ReviewValidationError(errors);
  return review;
}

// A pre-existing P2 or P3 finding is reported for follow-up. It does not drive
// the fix loop, the round count, or merge readiness. Every other finding blocks.
function blocks(finding) {
  return finding.origin !== "pre_existing" || PRE_EXISTING_BLOCKING.has(finding.priority);
}

export function blockingFindings(review) {
  validateReview(review);
  return review.findings.filter(blocks);
}

export function followUpFindings(review) {
  validateReview(review);
  return review.findings.filter((finding) => !blocks(finding));
}

export function deriveVerdict(review) {
  validateReview(review);
  const blocking = blockingFindings(review);
  if (blocking.some(({ priority }) => priority === "P0" || priority === "P1")) return "FAIL";
  if (
    blocking.length > 0 ||
    review.limitations.length > 0 ||
    review.verification.some(({ status }) => status && status !== "passed") ||
    review.confidence.quality < 85 ||
    review.confidence.evidence < 80 ||
    (review.completion && (
      !review.completion.review_complete ||
      review.completion.required_checks !== "passed" ||
      review.completion.unresolved_threads !== 0
    ))
  ) return "CONDITIONAL";
  return "PASS";
}

export function normalizeRepository(value) {
  let normalized = String(value || "").trim().replaceAll("\\", "/").replace(/\.git$/i, "");
  const ssh = normalized.match(/^git@([^:]+):(.+)$/i);
  if (ssh) normalized = `${ssh[1]}/${ssh[2]}`;
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized);
      normalized = `${parsed.hostname}${parsed.pathname}`;
    } catch { /* validation below reports the mismatch */ }
  }
  return normalized.replace(/^\/+|\/+$/g, "").toLowerCase();
}

// One normalization for both sides of the coverage comparison: a path written
// with Windows separators or a leading ./ names the same file as Git's
// forward-slash path, and a POSIX name that contains a literal backslash
// (a\b.js, which Git's -z diff lists verbatim) matches its raw spelling.
function normalizePathKey(file) {
  return file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

// Changed files the review walkthrough leaves out. A walkthrough entry names a
// changed file by its raw Git spelling, by Windows separators, or with a
// leading ./. Throws when two distinct changed files share a normalized
// spelling (`src/a.js` and `src\a.js` are two files on a POSIX checkout, and
// one normalized walkthrough entry would silently cover both): the check
// cannot verify coverage, so it refuses.
export function filesMissingFromWalkthrough(review, changedFiles) {
  const listed = new Set(review.walkthrough.flatMap(({ files }) => files.map(normalizePathKey)));
  const byKey = new Map();
  for (const file of changedFiles) {
    const key = normalizePathKey(file);
    const first = byKey.get(key);
    if (first === undefined) byKey.set(key, file);
    else if (first !== file) {
      throw new Error(`Two changed files normalize to the same path (${key}): ${first} and ${file}. No walkthrough spelling can prove coverage of each one, so the review refuses. Rename one of the files.`);
    }
  }
  return changedFiles.filter((file) => !listed.has(normalizePathKey(file)));
}

// The files a pull request changes, as Git names them. The NUL-separated list
// is read untrimmed because a path may start with a space. Throws when Git
// cannot list them.
export function readChangedFiles(base, head, { cwd, output = gitOutput } = {}) {
  return output(["diff", "--name-only", "-z", `${base}...${head}`], { cwd, trim: false }).split("\0").filter(Boolean);
}

export function assertReviewReady(review, gitContext) {
  validateReview(review);
  if (review.schema_version !== 2) throw new Error("Merge readiness requires a schema version 2 review. Historical version 1 reports remain readable.");
  if (review.target.mode !== "full") throw new Error("Merge readiness requires a full review of the current pull request.");
  const counts = priorityCounts(review);
  const issueCount = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (issueCount > 0) {
    throw new Error(`${issueCount} review issue${issueCount === 1 ? " remains" : "s remain"}. Fix ${issueCount === 1 ? "it" : "them"} and review the updated PR again.`);
  }
  const currentHead = gitContext?.current_head || "";
  if (!SHA_PATTERN.test(currentHead) || review.target.head_sha.toLowerCase() !== currentHead.toLowerCase()) {
    throw new Error("The checkout commit differs from the reviewed commit. Check out and review the current PR commit before asking to merge.");
  }
  if (!SHA_PATTERN.test(gitContext?.remote_pr_head || "") || review.target.head_sha.toLowerCase() !== gitContext.remote_pr_head.toLowerCase()) {
    throw new Error("The pull-request commit changed. Refresh it and review the current commit before asking to merge.");
  }
  const expectedRepository = normalizeRepository(review.target.repository);
  const actualRepository = normalizeRepository(gitContext?.repository);
  if (!actualRepository || actualRepository !== expectedRepository) {
    throw new Error("The review names a different repository from this checkout.");
  }
  if (!gitContext?.base_exists || !gitContext?.base_is_ancestor || !gitContext?.base_matches_merge_base) {
    throw new Error("The review base is missing or does not match the current pull-request base.");
  }
  if (!new Set(["open", "merged"]).has(gitContext?.pr_state)) {
    throw new Error("DIRF could not verify whether the pull request is open or merged.");
  }
  if (gitContext.pr_state === "open") {
    if (gitContext.worktree_clean !== true) throw new Error("The checkout has uncommitted files or its clean state was not verified. Commit or preserve the changes before checking merge readiness.");
    if (!SHA_PATTERN.test(gitContext.merge_commit || "") || gitContext.merge_commit_is_ancestor !== true) {
      throw new Error("DIRF could not verify a live merge commit for the open pull request.");
    }
    // The walkthrough must account for every changed file. A context without
    // the list (a caller that has no checkout) is not judged here.
    if (gitContext.changed_files === null) {
      throw new Error("DIRF could not read the files changed by the pull request, so it cannot confirm the walkthrough covers them.");
    }
    if (Array.isArray(gitContext.changed_files)) {
      const missing = filesMissingFromWalkthrough(review, gitContext.changed_files);
      if (missing.length > 0) {
        const more = missing.length > 5 ? ` and ${missing.length - 5} more` : "";
        throw new Error(`${missing.length} changed file${missing.length === 1 ? " is" : "s are"} not in the review walkthrough: ${missing.slice(0, 5).join(", ")}${more}. Review each file and add it to a walkthrough area, or classify it as mechanical.`);
      }
    }
  }
  if (gitContext.pr_state === "merged" && (
    !SHA_PATTERN.test(gitContext.merge_commit || "")
    || !gitContext.merge_commit_is_ancestor
  )) {
    throw new Error("DIRF could not verify the merged pull-request commit on its live base branch.");
  }
  if (!review.completion?.review_complete) throw new Error("The latest review is not complete yet.");
  if (review.verification.some(({ status }) => status !== "passed") || review.completion.required_checks !== "passed") {
    throw new Error("The required checks have not all passed.");
  }
  // A merged PR can supply the separate commit-and-ancestry proof instead of
  // current open-PR checks. A state label alone is not proof.
  const verifiedMerge = gitContext?.pr_state === "merged"
    && SHA_PATTERN.test(gitContext.merge_commit || "")
    && gitContext.merge_commit_is_ancestor === true;
  if (!gitContext?.live_checks_skipped && !verifiedMerge && gitContext?.live_checks_passed !== true) {
    throw new Error("Live pull-request checks were not verified.");
  }
  if (review.completion.unresolved_threads !== 0) {
    throw new Error(`${review.completion.unresolved_threads} review conversation${review.completion.unresolved_threads === 1 ? " is" : "s are"} still unresolved.`);
  }
  if (gitContext?.live_unresolved_threads !== undefined && gitContext.live_unresolved_threads !== 0) {
    throw new Error(`${gitContext.live_unresolved_threads} live review conversation${gitContext.live_unresolved_threads === 1 ? " is" : "s are"} still unresolved.`);
  }
  if (deriveVerdict(review) !== "PASS") throw new Error("The review is not clear enough to ask for merge approval.");
  return { ready: true, head_sha: review.target.head_sha, pr_number: review.target.pr_number };
}

export function priorityCounts(review) {
  validateReview(review);
  return Object.fromEntries(PRIORITIES.map((priority) => [
    priority,
    blockingFindings(review).filter((finding) => finding.priority === priority).length,
  ]));
}

export function deriveGrade(review) {
  validateReview(review);
  const counts = priorityCounts(review);
  if (counts.P0 > 0 || counts.P1 > 0) return "F";
  if (counts.P2 > 0) return "D";
  if (deriveVerdict(review) !== "PASS") return "C";
  if (
    counts.P3 > 0 ||
    review.limitations.length > 0 ||
    review.confidence.quality < 85 ||
    review.confidence.evidence < 80
  ) return "C";
  if (review.confidence.quality >= 90 && review.confidence.evidence >= 90) return "A";
  return "B";
}

function sortedFindings(findings) {
  return [...findings].sort((left, right) =>
    PRIORITY_ORDER.get(left.priority) - PRIORITY_ORDER.get(right.priority)
    || right.confidence - left.confidence
    || left.file.localeCompare(right.file)
    || left.line - right.line
  );
}

function marker(review) {
  return `<!-- dirf-review:v${review.schema_version};head=${review.target.head_sha};mode=${review.target.mode} -->`;
}

export function renderReview(review) {
  validateReview(review);
  const verdict = deriveVerdict(review);
  const grade = deriveGrade(review);
  const counts = priorityCounts(review);
  const historical = review.schema_version === 1;
  const displayedGate = historical ? "NOT APPLICABLE — historical report" : verdict;
  const displayedGrade = historical ? "NOT APPLICABLE" : grade;
  const doneStatus = historical
    ? "NOT APPLICABLE — historical schema version 1 reports are read-only and cannot authorize a merge"
    : verdict === "PASS"
      ? "MET — no P0-P3 findings remain on this exact head"
      : "NOT MET — fix every P0-P3 finding, verify the behavior, and re-review the new head";
  const lines = [
    "# DIRF PR review",
    "",
    `**Gate:** ${displayedGate}`,
    `**Grade:** ${displayedGrade}`,
    `**Review confidence:** Quality ${review.confidence.quality}% · Evidence ${review.confidence.evidence}%`,
    `**Priority count:** P0 ${counts.P0} · P1 ${counts.P1} · P2 ${counts.P2} · P3 ${counts.P3}`,
    `**Definition of done:** ${doneStatus}`,
    `**Target:** \`${review.target.repository}\` at \`${review.target.head_sha}\` against \`${review.target.base_sha}\` (${review.target.mode})`,
    "",
    "## Walkthrough",
    "",
    "| Area | Change | Files |",
    "| --- | --- | --- |",
    ...review.walkthrough.map(({ area, summary, files }) => `| ${area} | ${summary} | ${files.map((file) => `\`${file}\``).join("<br>")} |`),
    "",
    "## Findings",
    "",
  ];

  const findings = sortedFindings(blockingFindings(review));
  const followUps = sortedFindings(followUpFindings(review));
  if (findings.length === 0) {
    lines.push("No actionable findings met the 80% publication threshold.", "");
  } else {
    for (const finding of findings) {
      lines.push(
        `### [${finding.priority}] ${finding.title} — ${finding.confidence}% confidence`,
        "",
        `\`${finding.file}:${finding.line}\` · ${finding.axis}`,
        "",
        finding.body,
        "",
        ...finding.evidence.map((evidence) => `- Evidence: ${evidence}`),
        "",
      );
    }
  }

  if (followUps.length > 0) {
    lines.push("## Pre-existing findings for follow-up", "", "These defects exist at the base commit. They do not block this pull request.", "");
    for (const finding of followUps) {
      lines.push(`- [${finding.priority}] ${finding.title} — \`${finding.file}:${finding.line}\`. Base evidence: ${finding.base_evidence}`);
    }
    lines.push("");
  }

  lines.push("## Verification", "");
  if (review.verification.length === 0) lines.push("No verification command completed.");
  else lines.push(...review.verification.map(({ command, status, result }) => `- \`${command}\` — ${status ? `${status}: ` : ""}${result}`));

  if (review.limitations.length > 0) {
    lines.push("", "## Limitations", "", ...review.limitations.map((limitation) => `- ${limitation}`));
  }

  lines.push("", marker(review));
  return lines.join("\n");
}

function loadReview(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function usage() {
  return "Usage: node skills/code-review/scripts/review-report.mjs <validate|render|ready> <review.json>";
}

function gitOutput(args, { cwd, trim = true } = {}) {
  const raw = execFileSync("git", cwd ? ["-C", cwd, ...args] : args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  return trim ? raw.trim() : raw;
}

function gitSucceeds(args) {
  try {
    execFileSync("git", args, { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function ghJson(args, failureMessage) {
  try {
    const raw = execFileSync("gh", ["api", ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const parsed = JSON.parse(raw);
    if (parsed?.errors?.length) throw new Error(parsed.errors.map((error) => error.message).join("; "));
    return parsed;
  } catch {
    throw new Error(failureMessage);
  }
}

export function liveGithubState(review, remoteHead, request = ghJson, localChecks = {}) {
  if (/^file:/i.test(String(review.target.repository || "").trim())) return { live_checks_skipped: true };
  const parts = normalizeRepository(review.target.repository).split("/");
  const qualified = /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(String(review.target.repository).trim());
  const hostname = parts.length === 2 && !qualified ? "github.com" : parts.shift();
  if (!/^[a-z0-9.-]+$/i.test(hostname || "") || parts.length !== 2
    || parts.some((part) => !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(part))
    || !SHA_PATTERN.test(remoteHead || "")) {
    throw new Error("DIRF could not identify a GitHub repository and commit for live verification.");
  }
  const repository = parts.join("/");
  const allowEmpty = localChecks.local_checks_passed === true;
  const runs = readAllCheckRuns({ hostname, repository, remoteHead, request, allowEmpty });
  if (!allRequiredCheckRunsPassed({ runs, hostname, repository, remoteHead, request, allowEmpty })) {
    throw new Error("DIRF could not verify that all live pull-request checks passed.");
  }
  const statuses = readAllCommitStatuses({ hostname, repository, remoteHead, request });
  if (!allCurrentCommitStatusesPassed(statuses)) {
    throw new Error("DIRF could not verify that all live pull-request commit statuses passed.");
  }
  const [owner, name] = repository.split("/");
  const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}}}}}";
  const graph = request(["--hostname", hostname, "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${review.target.pr_number}`], "DIRF could not read live pull-request conversations from GitHub.");
  const connection = graph?.data?.repository?.pullRequest?.reviewThreads;
  const threads = connection?.nodes;
  if (!Array.isArray(threads) || connection?.pageInfo?.hasNextPage !== false
    || threads.some((thread) => thread.isResolved !== true)) {
    throw new Error("DIRF could not verify that all live pull-request conversations are resolved.");
  }
  return { live_checks_passed: true, live_unresolved_threads: 0 };
}

function readAllCheckRuns({ hostname, repository, remoteHead, request, allowEmpty = false }) {
  const runs = [];
  let expectedTotal = null;
  let page = 1;
  while (expectedTotal === null || runs.length < expectedTotal) {
    const pageQuery = page === 1
      ? `repos/${repository}/commits/${remoteHead}/check-runs?per_page=${CHECK_RUN_PAGE_SIZE}&filter=all`
      : `repos/${repository}/commits/${remoteHead}/check-runs?per_page=${CHECK_RUN_PAGE_SIZE}&filter=all&page=${page}`;
    const checks = request(["--hostname", hostname, pageQuery], "DIRF could not read live pull-request checks from GitHub.");
    const pageRuns = Array.isArray(checks?.check_runs) ? checks.check_runs : null;
    if (!Number.isInteger(checks?.total_count) || checks.total_count < 0 || !pageRuns) {
      throw new Error("DIRF could not verify that all live pull-request checks passed.");
    }
    if (allowEmpty && page === 1 && checks.total_count === 0 && pageRuns.length === 0) {
      // A run that waits for approval or has not started has no check runs yet.
      const workflows = request(["--hostname", hostname, `repos/${repository}/actions/runs?head_sha=${remoteHead}&per_page=1`], "DIRF could not read live workflow runs from GitHub.");
      if (workflows?.total_count !== 0) throw new Error("DIRF could not verify that all live pull-request checks passed.");
      return [];
    }
    if (expectedTotal === null) expectedTotal = checks.total_count;
    if (checks.total_count !== expectedTotal || pageRuns.length === 0 || runs.length + pageRuns.length > expectedTotal) {
      throw new Error("DIRF could not verify that all live pull-request checks passed.");
    }
    runs.push(...pageRuns);
    page += 1;
  }
  if (runs.length !== expectedTotal) {
    throw new Error("DIRF could not verify that all live pull-request checks passed.");
  }
  const ids = runs.map((run) => run?.id);
  if (ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
    throw new Error("DIRF could not verify that all live pull-request checks passed.");
  }
  return runs;
}

function readAllCommitStatuses({ hostname, repository, remoteHead, request }) {
  const statuses = [];
  const ids = new Set();
  let page = 1;
  while (true) {
    const pageQuery = page === 1
      ? `repos/${repository}/commits/${remoteHead}/statuses?per_page=${CHECK_RUN_PAGE_SIZE}`
      : `repos/${repository}/commits/${remoteHead}/statuses?per_page=${CHECK_RUN_PAGE_SIZE}&page=${page}`;
    const pageStatuses = request(
      ["--hostname", hostname, pageQuery],
      "DIRF could not read live pull-request commit statuses from GitHub.",
    );
    if (!Array.isArray(pageStatuses) || pageStatuses.length > CHECK_RUN_PAGE_SIZE) {
      throw new Error("DIRF could not verify that all live pull-request commit statuses passed.");
    }
    for (const status of pageStatuses) {
      if (!Number.isSafeInteger(status?.id) || status.id < 1 || ids.has(status.id)) {
        throw new Error("DIRF could not verify that all live pull-request commit statuses passed.");
      }
      ids.add(status.id);
      statuses.push(status);
    }
    if (pageStatuses.length < CHECK_RUN_PAGE_SIZE) return statuses;
    page += 1;
  }
}

function allCurrentCommitStatusesPassed(statuses) {
  const latestByContext = new Map();
  for (const status of statuses) {
    if (
      typeof status?.context !== "string"
      || !status.context.trim()
      || typeof status.state !== "string"
      || !Number.isFinite(Date.parse(status.created_at))
    ) return false;
    const previous = latestByContext.get(status.context);
    if (!previous) latestByContext.set(status.context, status);
    else {
      const newer = isNewer(status, previous, "created_at");
      if (newer === null) return false;
      if (newer) latestByContext.set(status.context, status);
    }
  }
  return [...latestByContext.values()].every((status) => status.state === "success");
}

function checkRunAppIdentity(run) {
  const app = run?.app;
  if (!Number.isSafeInteger(app?.id) || app.id < 1 || typeof app.slug !== "string" || !app.slug.trim()) return null;
  return `${app.id}\u0000${app.slug.toLowerCase()}`;
}

function isNewer(candidate, current, timestamp) {
  const candidateCreated = Date.parse(candidate?.[timestamp]);
  const currentCreated = Date.parse(current?.[timestamp]);
  if (!Number.isFinite(candidateCreated) || !Number.isFinite(currentCreated)) return null;
  if (candidateCreated !== currentCreated) return candidateCreated > currentCreated;
  if (!Number.isSafeInteger(candidate?.id) || !Number.isSafeInteger(current?.id)) return null;
  return candidate.id > current.id;
}

function isOptionalSkippedCheck(run) {
  if (run.status !== "completed" || run.conclusion !== "skipped") return false;
  return run.app?.id === 807020
    && run.app?.slug === "blacksmith-sh"
    && run.name === "[code]smith";
}

function githubActionsRunId(run, hostname) {
  if (run?.app?.slug !== "github-actions" || typeof run.details_url !== "string") return null;
  try {
    const details = new URL(run.details_url);
    const match = details.pathname.match(/\/actions\/runs\/(\d+)\/job\/\d+\/?$/);
    const id = Number(match?.[1]);
    if (details.hostname.toLowerCase() !== hostname.toLowerCase() || !Number.isSafeInteger(id) || id < 1) return null;
    return id;
  } catch {
    return null;
  }
}

function readWorkflowExecution({ runId, suiteId, hostname, repository, remoteHead, request }) {
  const workflow = request(
    ["--hostname", hostname, `repos/${repository}/actions/runs/${runId}`],
    "DIRF could not read live workflow-run evidence from GitHub.",
  );
  if (
    workflow?.id !== runId
    || workflow?.check_suite_id !== suiteId
    || !Number.isSafeInteger(workflow?.workflow_id)
    || workflow.workflow_id < 1
    || !Number.isSafeInteger(workflow?.run_number)
    || workflow.run_number < 1
    || !Number.isSafeInteger(workflow?.run_attempt)
    || workflow.run_attempt < 1
    || typeof workflow?.status !== "string"
    || (workflow.conclusion !== null && typeof workflow.conclusion !== "string")
    || typeof workflow?.created_at !== "string"
    || !Number.isFinite(Date.parse(workflow.created_at))
    || String(workflow?.head_sha || "").toLowerCase() !== remoteHead.toLowerCase()
  ) return null;
  return workflow;
}

function latestWorkflowChecks({ runs, hostname, repository, remoteHead, request }) {
  const executions = new Map();
  for (const run of runs) {
    if (run?.app?.slug !== "github-actions") continue;
    const appIdentity = checkRunAppIdentity(run);
    const runId = githubActionsRunId(run, hostname);
    const suiteId = run?.check_suite?.id;
    if (
      !appIdentity
      || !runId
      || !Number.isSafeInteger(suiteId)
      || suiteId < 1
      || typeof run.name !== "string"
      || !run.name.trim()
    ) return null;
    const existing = executions.get(runId);
    if (existing && existing.suiteId !== suiteId) return null;
    if (existing) {
      existing.checks.push(run);
      continue;
    }
    const workflow = readWorkflowExecution({ runId, suiteId, hostname, repository, remoteHead, request });
    if (!workflow) return null;
    executions.set(runId, { appIdentity, suiteId, workflow, checks: [run] });
  }

  const latestByWorkflow = new Map();
  for (const execution of executions.values()) {
    const identity = `${execution.appIdentity}\u0000${execution.workflow.workflow_id}`;
    const previous = latestByWorkflow.get(identity);
    if (!previous) {
      latestByWorkflow.set(identity, execution);
      continue;
    }
    const newer = isNewer(execution.workflow, previous.workflow, "created_at");
    if (newer === null) return null;
    if (newer) latestByWorkflow.set(identity, execution);
  }
  return [...latestByWorkflow.values()];
}

function latestExternalChecks(runs) {
  const latestByIdentity = new Map();
  for (const run of runs) {
    if (run?.app?.slug === "github-actions") continue;
    const appIdentity = checkRunAppIdentity(run);
    if (
      !appIdentity
      || typeof run.name !== "string"
      || !run.name.trim()
      || !Number.isFinite(Date.parse(run.started_at))
    ) return null;
    const identity = `${appIdentity}\u0000${run.name}`;
    const previous = latestByIdentity.get(identity);
    if (!previous) latestByIdentity.set(identity, run);
    else {
      const newer = isNewer(run, previous, "started_at");
      if (newer === null) return null;
      if (newer) latestByIdentity.set(identity, run);
    }
  }
  return [...latestByIdentity.values()];
}

function allRequiredCheckRunsPassed({ runs, hostname, repository, remoteHead, request, allowEmpty = false }) {
  const workflowExecutions = latestWorkflowChecks({ runs, hostname, repository, remoteHead, request });
  const externalChecks = latestExternalChecks(runs);
  if (!workflowExecutions || !externalChecks) return false;
  const requiredChecks = [...externalChecks];
  for (const execution of workflowExecutions) {
    if (execution.workflow.status !== "completed" || execution.workflow.conclusion !== "success") return false;
    requiredChecks.push(...execution.checks);
  }
  let requiredSuccesses = 0;
  for (const run of requiredChecks) {
    if (isOptionalSkippedCheck(run)) continue;
    if (run.status !== "completed" || run.conclusion !== "success") return false;
    requiredSuccesses += 1;
  }
  return requiredSuccesses > 0 || (allowEmpty && runs.length === 0);
}

function gitRun(args) {
  execFileSync("git", args, { windowsHide: true, stdio: "ignore" });
}

function remoteSha(output) {
  const value = String(output || "").trim().split(/\s+/)[0] || "";
  return SHA_PATTERN.test(value) ? value : "";
}

function githubPullRequest(review) {
  const repository = normalizeRepository(review.target.repository);
  try {
    const output = execFileSync("gh", [
      "pr",
      "view",
      String(review.target.pr_number),
      "--repo",
      repository,
      "--json",
      "state,mergedAt,mergeCommit,headRefOid,baseRefOid,baseRefName",
    ], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(output);
  } catch {
    throw new Error("DIRF could not read the merged pull-request state from GitHub. Install and authenticate the GitHub CLI, then retry.");
  }
}

function ensureCommit(sha, succeeds, run, message) {
  if (succeeds(["cat-file", "-e", `${sha}^{commit}`])) return;
  try {
    run(["fetch", "--quiet", "--no-tags", "origin", sha]);
  } catch {
    throw new Error(message);
  }
  if (!succeeds(["cat-file", "-e", `${sha}^{commit}`])) throw new Error(message);
}

function currentGitContext(review, io = {}) {
  const output = io.gitOutput || gitOutput;
  const succeeds = io.gitSucceeds || gitSucceeds;
  const runGit = io.gitRun || gitRun;
  const pullRequest = io.pullRequest || githubPullRequest;
  const liveState = io.liveGithubState || ((review, head, local) => liveGithubState(review, head, io.githubRequest || ghJson, local));
  let remotePrHead = "";
  let remoteMergeHead = "";
  const prHeadRef = `refs/pull/${review.target.pr_number}/head`;
  const prMergeRef = `refs/pull/${review.target.pr_number}/merge`;
  try {
    remotePrHead = remoteSha(output(["ls-remote", "--exit-code", "origin", prHeadRef]));
    remoteMergeHead = remoteSha(output(["ls-remote", "origin", prMergeRef]));
  } catch {
    throw new Error("DIRF could not read the live pull-request commit and merge base from origin.");
  }
  if (!remotePrHead) throw new Error("DIRF could not read the live pull-request commit from origin.");
  const currentHead = output(["rev-parse", "HEAD"]);
  const base = review.target.base_sha;
  let prState = "open";
  let remoteBaseHead = "";
  let mergeCommitIsAncestor = false;

  if (remoteMergeHead) {
    ensureCommit(remoteMergeHead, succeeds, runGit, "DIRF could not load the live pull-request merge commit from origin.");
    const mergeParents = output(["rev-list", "--parents", "-n", "1", remoteMergeHead]).split(/\s+/);
    if (mergeParents.length !== 3 || mergeParents[2].toLowerCase() !== remotePrHead.toLowerCase()) {
      throw new Error("DIRF could not verify the pull-request head against its live merge commit.");
    }
    remoteBaseHead = mergeParents[1];
  } else {
    const pr = pullRequest(review);
    const mergeCommit = pr?.mergeCommit?.oid || "";
    const baseRefName = String(pr?.baseRefName || "");
    if (pr?.state !== "MERGED" || !pr?.mergedAt) {
      throw new Error("The pull request has no live merge ref and GitHub does not report it as merged.");
    }
    if (
      !SHA_PATTERN.test(pr.headRefOid || "")
      || !SHA_PATTERN.test(pr.baseRefOid || "")
      || !SHA_PATTERN.test(mergeCommit)
      || pr.headRefOid.toLowerCase() !== remotePrHead.toLowerCase()
      || !succeeds(["check-ref-format", `refs/heads/${baseRefName}`])
    ) {
      throw new Error("DIRF could not validate GitHub's merged pull-request metadata.");
    }
    const baseRef = `refs/heads/${baseRefName}`;
    let liveBaseHead = "";
    try {
      // ls-remote patterns match at slash boundaries, so a tag named
      // `refs/heads/<base>` would shadow the real branch. Require one exact
      // refname column match.
      const exact = output(["ls-remote", "origin", baseRef])
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/))
        .filter((columns) => columns.length >= 2 && columns[1] === baseRef);
      if (exact.length !== 1) throw new Error("no unique base-branch ref");
      liveBaseHead = remoteSha(exact[0][0]);
    } catch {
      throw new Error("DIRF could not read the merged pull request's live base branch from origin.");
    }
    if (!liveBaseHead) throw new Error("DIRF could not read the merged pull request's live base branch from origin.");
    ensureCommit(mergeCommit, succeeds, runGit, "DIRF could not load GitHub's merged pull-request commit from origin.");
    ensureCommit(liveBaseHead, succeeds, runGit, "DIRF could not load the merged pull request's live base branch from origin.");
    const mergeParents = output(["rev-list", "--parents", "-n", "1", mergeCommit]).split(/\s+/);
    if (
      mergeParents.length !== 3
      || mergeParents[2].toLowerCase() !== remotePrHead.toLowerCase()
    ) {
      throw new Error("DIRF could not verify GitHub's merged pull-request commit against its reported base and head.");
    }
    // GitHub may retain the PR's earlier base SHA after other PRs land.
    // It must still belong to the actual first parent's history.
    ensureCommit(pr.baseRefOid, succeeds, runGit, "DIRF could not load GitHub's reported pull-request base from origin.");
    if (!succeeds(["merge-base", "--is-ancestor", pr.baseRefOid, mergeParents[1]])) {
      throw new Error("GitHub's reported pull-request base is not an ancestor of the merge's first parent.");
    }
    if (!succeeds(["merge-base", "--is-ancestor", mergeCommit, liveBaseHead])) {
      throw new Error("GitHub's merged pull-request commit is not present on the live base branch.");
    }
    remoteMergeHead = mergeCommit;
    remoteBaseHead = mergeParents[1];
    mergeCommitIsAncestor = true;
    prState = "merged";
  }
  let currentMergeBase = "";
  try { currentMergeBase = output(["merge-base", remoteBaseHead, currentHead]); } catch { /* reported below */ }
  // null means Git could not list the files; assertReviewReady reports it.
  let changedFiles = null;
  if (prState === "open") {
    try { changedFiles = readChangedFiles(base, currentHead, { output }); } catch { /* reported below */ }
  }
  // A merged PR is proved by its merge commit; its local report may be gone.
  const localChecks = prState === "open" ? verifyLocalChecks(review, output) : {};
  return {
    current_head: currentHead,
    remote_pr_head: remotePrHead,
    repository: output(["remote", "get-url", "origin"]),
    base_exists: succeeds(["cat-file", "-e", `${base}^{commit}`]),
    base_is_ancestor: succeeds(["merge-base", "--is-ancestor", base, currentHead]),
    base_matches_merge_base: currentMergeBase.toLowerCase() === base.toLowerCase(),
    pr_state: prState,
    worktree_clean: prState === "open" ? output(["status", "--porcelain", "--untracked-files=all"]) === "" : undefined,
    merge_commit: remoteMergeHead,
    merge_commit_is_ancestor: prState === "open" || mergeCommitIsAncestor,
    ...(prState === "open" ? { changed_files: changedFiles } : {}),
    ...localChecks,
    ...(prState === "open" ? liveState(review, remotePrHead, localChecks) : {}),
  };
}

export function run(argv, io = {}) {
  const [command, file] = argv;
  if (!file || !new Set(["validate", "render", "ready"]).has(command)) throw new Error(usage());
  const review = loadReview(file);
  if (command === "validate") {
    validateReview(review);
    return `Valid DIRF review artifact: ${deriveVerdict(review)}`;
  }
  if (command === "ready") {
    validateReview(review);
    if (review.schema_version !== 2) throw new Error("Merge readiness requires a schema version 2 review. Historical version 1 reports remain readable.");
    if (review.target.mode !== "full") throw new Error("Merge readiness requires a full review of the current pull request.");
    const context = currentGitContext(review, io);
    assertReviewReady(review, context);
    if (context.pr_state === "open") {
      if (io.requireLedgerEntry) io.requireLedgerEntry(review);
      else process.stderr.write("The review round ledger was not checked. Use dirf review ready.\n");
    }
    if (context.pr_state === "merged") {
      return `Verified: the review matches merged PR #${review.target.pr_number} at ${context.current_head.slice(0, 12)} with merge commit ${context.merge_commit.slice(0, 12)}.`;
    }
    const scope = context.local_checks_passed
      ? ` Verified local suites: ${context.local_suites.join(", ")} (${context.local_check_count} checks). Excluded suites: ${context.local_excluded_suites.join(", ") || "none"}. This does not authorize deployment or database migrations.`
      : "";
    return `Ready: no review issues remain, all required checks passed, and the review matches live PR #${review.target.pr_number} at ${context.current_head.slice(0, 12)}.${scope}`;
  }
  return renderReview(review);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    process.stdout.write(`${run(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
