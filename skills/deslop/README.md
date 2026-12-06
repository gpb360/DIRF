---
name: deslop
kind: skill
description: "Remove AI-generated code slop from the branch diff before review while keeping behavior unchanged"
uses: []
details: []
inputs: ["branch diff against the base branch", "surrounding codebase style"]
outputs: ["minimal behavior-preserving cleanup", "one to three sentence summary of what was removed"]
capabilities: ["code editing"]
---

# Remove AI code slop

Use this as an optional pass on the branch diff before review. The Review
Ladder stays authoritative: this pass never replaces a reviewer or the
code-cleaner, and it does not waive any finding.

Check the diff against the base branch and remove AI-generated slop
introduced in this branch. Focus on:

1. Extra comments that are unnecessary or inconsistent with the file's
   local style. Keep comments that carry intent, constraints, or a
   non-obvious reason.
2. Defensive checks or try/catch blocks that are abnormal for trusted
   code paths in this repository.
3. Type suppressions used only to bypass the type checker (for example
   TypeScript `any` casts or equivalent escapes).
4. Deeply nested code that an early return would flatten.
5. Other patterns inconsistent with the file and the surrounding
   codebase.

Guardrails:

- Keep behavior unchanged unless you are fixing a clear bug; say so
  explicitly when you do.
- Prefer minimal, focused edits over broad rewrites.
- Never chase slop across unchanged lines: the diff is the boundary.
- Do not add a dependency, a vocabulary ban, or a new abstraction.
- Keep the final summary to one to three sentences.
- Report any inconsistency you cannot verify from the diff and the
  surrounding code instead of guessing.
