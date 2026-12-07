---
name: thermonuclear-review
kind: skill
disable-model-invocation: true
description: "Harsh maintainability review for abstraction quality, file-size growth, and spaghetti-branch spread — run when a person asks"
uses: []
details: []
inputs: ["branch diff or pull request", "repository architecture map (layers, packages, canonical helpers)"]
outputs: ["prioritized high-conviction findings that meet the findings-contract proof standard", "structural observations recorded as limitations, not gate findings"]
capabilities: ["code review"]
---

# Thermo-nuclear code quality review

Run this only when a person asks for a deep, harsh maintainability
review. A request like "review this module" does not select it; the
person names it. It is an opt-in reviewer posture, not a second gate.
The code-review contract and the Review Ladder stay the only authority
over findings, severities, and merge readiness. This skill shapes
reviewer ambition and what deserves attention, never the approval bar.

## Ambition

Do not stop at "this could be a bit cleaner". Actively search for "code
judo" moves: restructurings that preserve behavior while making the
implementation dramatically simpler, smaller, or more direct. A judo
move reframes the change so whole branches, helpers, modes,
conditionals, or layers disappear instead of getting centralized. If
there is a path to delete complexity rather than rearrange it, push
hard for that path. Prefer the solution that feels inevitable in
hindsight.

## What deserves attention

1. **File-size crossing**: a change that pushes a file past 1000
   lines is a strong smell by default. Find it with
   line-count evidence. Ask whether the team should decompose the
   file first. Treat the crossing as justified only with a compelling
   structural reason and a resulting file that is still clearly
   organized.
2. **Spaghetti growth**: new ad-hoc conditionals, scattered special
   cases, or one-off branches bolted onto unrelated flows. One-off
   booleans, nullable modes, and flags that complicate existing control
   flow belong behind a dedicated home. Move such flags behind an
   abstraction: a helper, a state machine, a policy object, or a
   module. Prefer that over tangling the existing path.
3. **Boundary leaks**: feature logic in shared paths. Implementation
   details showing through APIs. Logic in the wrong layer when a
   canonical home exists. Prefer the existing canonical helper over a
   bespoke near-duplicate.
4. **Indirection that buys nothing**: thin wrappers, identity
   abstractions, pass-through helpers, and "magic" generic mechanisms
   that hide simple data-shape assumptions. Prefer direct code. Prefer
   boring, maintainable code.
5. **Obscured contracts**: type suppressions, unnecessary optionality,
   or cast-heavy code where an explicit typed boundary would simplify
   control flow. Watch for silent fallbacks that paper over an unclear
   invariant.
6. **Avoidable orchestration**: independent work serialized for no
   reason, or related updates left half-applied where a more atomic
   structure is obvious. Do not chase micro-optimizations.

## Severity mapping (bindings to the findings contract)

- A structural problem is a finding only when it meets the findings
  contract's full proof standard. The standard has four parts: a
  triggering input or state, a reachable path, a wrong outcome with
  user or system impact, and the smallest correction. A boundary leak
  that provably lets feature logic corrupt shared state can meet that
  standard. A proven duplicate that already causes divergent fixes in
  two call sites can meet it too.
- A file crossing 1000 lines, spaghetti-branch growth, thin wrappers,
  and ambition-level judgments do not meet that standard on their own.
  No reachable failure path exists. Record them as limitations or
  recommendations in the review artifact, and attach the measurement:
  the line counts, the duplication evidence, or the named judo move.
  They never block a qualified review.
- Triage wording: raise an item as a finding only when the proof
  standard is met. Otherwise record it as a limitation. The findings
  contract governs waivers: no one waives a retained finding, and this
  skill never asks anyone to waive one.
- The code-review decision rules govern. Style preferences without a
  reachable failure path are not findings, and PASS is never withheld
  for a limitation alone.

## Output discipline

Prioritize: structural regressions, missed dramatic simplifications,
spaghetti-branch growth, boundary and contract problems, file-size and
decomposition concerns, then legibility. Do not flood the review with
low-value nits when larger structural issues exist. A smaller number of
high-conviction comments beats a long list of cosmetic notes.

## Tone

Be direct, serious, and demanding about quality. Do not be rude, but do
not soften a major maintainability problem into a mild suggestion. If
the change makes the codebase messier, say so plainly. If it missed a
visible dramatic simplification, say that plainly too.
