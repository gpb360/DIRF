import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, win32 } from "node:path";

const object = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim().length > 0;
// Names are printed in the Ready message, so control characters and prose must not pass.
const suiteName = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value);
const relativeFile = (value) => text(value) && !isAbsolute(value) && !win32.isAbsolute(value)
  && !value.replaceAll("\\", "/").split("/").includes("..");

export function validateLocalChecks(config, schemaVersion) {
  const errors = [];
  if (schemaVersion !== 2 || !object(config)) return ["local_checks requires a schema version 2 object"];
  for (const field of ["report", "manifest"]) {
    if (!relativeFile(config[field])) errors.push(`local_checks.${field} must be a repository-relative file`);
  }
  if (!/^[a-f0-9]{64}$/i.test(config.sha256 || "")) errors.push("local_checks.sha256 must be a SHA-256 report hash");
  if (!text(config.reason)) errors.push("local_checks.reason must explain the authorized local validation scope");
  if (!Array.isArray(config.suites) || !config.suites.length || config.suites.some((suite) => !suiteName(suite))
    || new Set(config.suites).size !== config.suites.length) errors.push("local_checks.suites must select unique suite names of letters, digits, and . _ : - (64 characters at most)");
  return errors;
}

// Read evidence only. Never execute commands supplied by an artifact or manifest.
export function verifyLocalChecks(review, gitOutput) {
  const config = review.local_checks;
  if (config === undefined) return {};
  const errors = validateLocalChecks(config, review.schema_version);
  if (errors.length) throw new Error(errors.join("; "));
  try {
    const root = realpathSync(gitOutput(["rev-parse", "--show-toplevel"]));
    const reportPath = realpathSync(resolve(root, config.report));
    const relativePath = relative(root, reportPath);
    if (!relativePath || isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
      throw new Error("Local report must stay inside the checkout, including symlink targets.");
    }
    const bytes = readFileSync(reportPath);
    if (createHash("sha256").update(bytes).digest("hex") !== config.sha256.toLowerCase()) {
      throw new Error("Local report hash differs from local_checks.sha256.");
    }
    const report = JSON.parse(bytes.toString("utf8"));
    const started = Date.parse(report.startedAt), completed = Date.parse(report.completedAt);
    if (report.commit !== review.target.head_sha || report.workingTree !== "" || report.passed !== true
      || !Number.isFinite(started) || !Number.isFinite(completed) || completed < started || completed > Date.now()
      || !Array.isArray(report.suites)) throw new Error("Local report must be complete, passing, and clean at the reviewed commit.");
    // Read the base commit: a pull request must not define the command list that qualifies it.
    const manifest = JSON.parse(gitOutput(["show", `${review.target.base_sha}:${config.manifest.replaceAll("\\", "/")}`]));
    if (!object(manifest)) throw new Error("Local suite manifest must be an object tracked at the review base.");
    if (!Object.keys(manifest).every(suiteName)) throw new Error("Local suite manifest contains an invalid suite name.");
    if (report.suites.length !== config.suites.length
      || new Set(report.suites.map((suite) => suite?.name)).size !== config.suites.length) {
      throw new Error("Local report must contain exactly the selected suites, without duplicates.");
    }
    let count = 0;
    for (const name of config.suites) {
      const expected = Object.hasOwn(manifest, name) ? manifest[name] : undefined;
      const suite = report.suites.find((suite) => suite?.name === name);
      if (!Array.isArray(expected) || !expected.length
        || expected.some((command) => !Array.isArray(command) || !command.length || command.some((part) => !text(part)))
        || !suite || suite.status !== "passed" || !Array.isArray(suite.checks) || suite.checks.length !== expected.length) {
        throw new Error(`Local suite ${name} is absent, incomplete, or not passing.`);
      }
      for (const [index, command] of expected.entries()) {
        const check = suite.checks[index];
        if (check?.status !== "passed" || check.exitCode !== 0 || JSON.stringify(check.command) !== JSON.stringify(command)) {
          throw new Error(`Local suite ${name} check ${index + 1} does not match a passing manifest command.`);
        }
      }
      count += expected.length;
    }
    return { local_checks_passed: true, local_suites: config.suites, local_check_count: count,
      local_excluded_suites: Object.keys(manifest).filter((name) => !config.suites.includes(name)) };
  } catch (error) {
    throw new Error(`DIRF could not verify local checks: ${error.message}`);
  }
}
