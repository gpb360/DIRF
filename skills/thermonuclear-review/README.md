---
name: thermonuclear-review
kind: skill
description: "Especially harsh maintainability review for abstraction quality, file-size growth, and spaghetti-branch spread — run when explicitly asked"
uses: []
details: []
inputs: ["branch diff or pull request", "repository architecture map (layers, packages, canonical helpers)"]
outputs: ["prioritized high-conviction findings mapped to the findings contract", "structural recommendations recorded as limitations, not gate findings"]
capabilities: ["code review"]
---

# Thermo-nuclear code quality review

Run this only when a person asks for a deep, harsh maintainability review.
It is an opt-in reviewer posture, not a second gate: the code-review contract
and the Review Ladder stay the only authority over findings, severities, and
merge readiness. This skill shapes reviewer ambition and what deserves a
finding, never the approval bar.

## Ambition

Do not stop at "this could be a bit cleaner". Actively search for "code judo"
moves: restructurings that preserve behavior while making the implementation
dramatically simpler, smaller, or more direct — reframings where whole
branches, helpers, modes, conditionals, or layers disappear instead of getting
centralized. If there is a path to delete complexity rather than rearrange it,
push hard for that path. Prefer the solution that feels inevitable in
hindsight.

## Escalate as design problems, not stylistic nits

1. **File-size crossing**: a change that pushes a file from under 1000 lines
   to over 1000 lines is a strong smell by default. Find it with line-count
   evidence and ask whether the code should be decomposed first. Waive only
   for a compelling structural reason with the resulting file still clearly
   organized.
2. **Spaghetti growth**: new ad-hoc conditionals, scattered special cases, or
   one-off branches bolted onto unrelated flows. One-off booleans, nullable
   modes, and flags that complicate existing control flow belong behind a
   dedicated abstraction, helper, state machine, policy object, or module.
3. **Boundary leaks**: feature logic in shared paths, implementation details
   showing through APIs, or logic in the wrong layer when a canonical home
   exists. Prefer the existing canonical helper over a bespoke near-duplicate.
4. **Indirection that buys nothing**: thin wrappers, identity abstractions,
   pass-through helpers, and "magic" generic mechanisms that hide simple
   data-shape assumptions. Prefer direct, boring, maintainable code.
5. **Obscured contracts**: type suppressions, unnecessary optionality, or
   cast-heavy code where an explicit typed boundary would simplify control
   flow; silent fallbacks papering over an unclear invariant.
6. **Avoidable orchestration**: independent work serialized for no reason, or
   related updates left half-applied where a more atomic structure is obvious.
   Do not chase micro-optimizations.

## Severity mapping (bindings to the findings contract)

- A measurable regression with evidence (line-count crossing, a duplicated
  canonical helper, a proven boundary leak with a reachable maintenance or
  runtime consequence) is a finding under the findings contract at the
  severity its consequences earn — typically P2 or P3.
- Ambition-level judgment ("a code-judo move is visible here") is a
  recommendation or limitation in the review artifact, never a blocking
  finding and never a reason to withhold PASS on its own.
- The code-review decision rules govern: style preferences without a
  reachable failure path are not findings, and no retained finding is waived
  to manufacture a verdict.

## Output discipline

Prioritize: structural regressions, missed dramatic simplifications,
spaghetti/branching growth, boundary and contract problems, file-size and
decomposition concerns, then legibility. "Do not flood the review with
low-value nits if there are larger structural issues": a smaller number of
high-conviction comments beats a long list of cosmetic notes.

## Tone

Be direct, serious, and demanding about quality. Do not be rude, but do not
soften a major maintainability problem into a mild suggestion. If the change
makes the codebase messier, say so plainly; if it missed a visible dramatic
simplification, say that plainly too.
