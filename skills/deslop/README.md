---
name: deslop
kind: skill
description: "Remove AI-generated code slop from the branch diff before review while keeping behavior unchanged"
uses: []
details: []
inputs: ["branch diff against the base branch", "surrounding codebase style"]
outputs: ["minimal cleanup that preserves behavior except named bug fixes with evidence", "one to three sentence summary of what was removed"]
capabilities: ["code editing"]
---

# Remove AI code slop

The branch's author runs this optional pass on their own diff before
opening the PR. Or the Review Ladder's code-cleaner folds it into its
one fix commit. It is never a separate code-changing agent after review
starts. The Review Ladder stays authoritative: this pass never replaces
a reviewer or the code-cleaner, and it does not waive any finding.

Check the diff against the base branch and remove AI-generated slop
introduced in this branch. Focus on:

1. Extra comments that are unnecessary or inconsistent with the file's
   local style. Keep comments that carry intent, constraints, or a
   non-obvious reason.
2. Defensive checks or try/catch blocks that are abnormal for trusted
   code paths in this repository. Remove one only when the guarded path
   is provably unreachable in this codebase. Otherwise leave it in
   place and report it instead.
3. Type suppressions used only to bypass the type checker (for example
   TypeScript `any` casts or equivalent escapes).
4. Deeply nested code that an early return would flatten.
5. Other patterns inconsistent with the file and the surrounding
   codebase.
6. Duplication the branch introduced where existing code in this
   repository already provides the behavior and reuse would make sense
   to be shared.
7. Shortcuts the branch took against this repository's standards (for
   example a bypass of a boundary a check enforces). Report these even
   where removing them is out of the diff's scope.
8. Leftovers from previous attempts on the same task: scaffolding,
   flags, comments, or files an earlier approach left behind.

Guardrails:

- Keep behavior unchanged. Change behavior only to fix a clear bug.
  State the bug's evidence in the summary: the input or state that
  triggers it, and the wrong outcome. A suspicion is not a clear bug.
- Prefer minimal, focused edits over broad rewrites.
- Never chase slop across unchanged lines: the diff is the boundary.
- Do not add a dependency, a vocabulary ban, or a new abstraction.
- Keep the final summary to one to three sentences.
- Report any inconsistency you cannot verify from the diff and the
  surrounding code instead of guessing.
