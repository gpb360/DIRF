# Finding rules

Read when: a finding could become an issue, or a merge should close tracked work

## Local-First Issue Governance
- A finding is local execution evidence first, not automatically a GitHub issue. Validate it and fix it in the current branch when it is required for current acceptance.
- Classify each validated finding as `fix_now`, `duplicate`, `invalid`, `product_decision`, or `deferred_candidate`.
- DIRF defaults to local-only findings and does not select GitHub, a severity scale, an acceptance percentage, or an authorization scheme.
- Promote a `deferred_candidate` only when the target repository explicitly defines a tracker and promotion policy. Use that repository's existing review, identity, approval, and audit trail.
- If project policy allows promotion, search its live tracker and change history first. Consolidate under the existing canonical owner when one exists.
- On merge, follow project policy to reconcile referenced work. Do not keep a tracker item open by silently broadening its original contract.
