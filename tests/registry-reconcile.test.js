import { test } from "node:test";
import assert from "node:assert/strict";
import { duplicateRegistrySkillErrors } from "../src/validate.js";
import { loadJson, SKILLS } from "../src/paths.js";

test("duplicate registry entries are reported as errors", () => {
  const errors = duplicateRegistrySkillErrors([
    { name: "a", category: "quality" },
    { name: "a", category: "quality" },
    { name: "b", category: "quality" },
  ]);
  assert.deepEqual(errors, ["registry skill a: 2 duplicate entries"]);
});

test("a clean registry produces no duplicate errors", () => {
  const errors = duplicateRegistrySkillErrors([
    { name: "a", category: "quality" },
    { name: "b", category: "quality" },
  ]);
  assert.deepEqual(errors, []);
});

test("entries without names are skipped, not crashes", () => {
  const errors = duplicateRegistrySkillErrors([{ category: "quality" }, {}]);
  assert.deepEqual(errors, []);
});

test("the committed registry has no duplicate skill names", () => {
  const registry = loadJson(SKILLS);
  assert.deepEqual(duplicateRegistrySkillErrors(registry.skills || []), []);
});
