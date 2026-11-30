# Review workflow

## 1. Get the current PR version

Resolve the canonical repository and target before analysis. Prefer immutable SHAs over branch names. Capture:

- canonical repository URL and GitHub PR number;
- current merge-base SHA;
- exact head SHA;
- full or incremental mode;
- issue, specification, PR body, and repository instructions;
- existing review comments and the latest DIRF review marker.

Stop and refresh if the commit changes before publication.

## 2. Build the walkthrough

Read the three-dot diff and group files by behavior, not extension. For each group state what changed, which contract it touches, and the downstream consumers. Include generated files only when their generated output can alter runtime behavior.

The walkthrough is complete when every changed file belongs to a named subsystem or is explicitly classified as mechanical. For an open PR, `dirf review ready` compares the walkthrough with Git's list of changed files and names each file that is left out.

## 3. Inspect by risk

Start with the highest-risk boundary in the change. Follow changed values through callers, storage, retries, authorization, and rendering. Read enough unchanged code to prove the contract. Apply path-specific instructions from repository guidance and use the axes in `review-axes.md`.

Prefer one strong finding over several symptoms with the same root cause. Use the source-of-truth boundary as the comment location when practical.

## 4. Verify claims

For a candidate finding, attempt to disprove it. Use static tracing, focused tests, a minimal reproduction, database assertions, or browser evidence. Record the exact evidence. If the failure cannot be reached from supported inputs or state, suppress the finding.

Verification is complete when each published comment has a reproducible failure path and each clean axis has enough evidence to justify its status.

## 5. Fix, test, and review again

Follow the Review Ladder in the workflow policy. It permits four reviews and one
fix for each PR: one review, two more reviews of the same commit, one fix, and
one review of the fix. Then a person decides. A reviewer or a fixer does not
start agents. The round ledger below is a second limit. It does not permit more
agents than the ladder.

Apply the round limit in this step. Below the limit, if the validated artifact contains any P0-P3 finding, fix every finding, run the narrowest checks that prove the corrected behavior, refresh the exact head, and start a new full or justified incremental review. Do not mark the workflow done because comments were resolved or a build is green.

The review ledger is the trigger for this handoff. Run `dirf review trigger
review.json` after validation. When it returns `fix_and_update_same_pr`, pass the
request to the harness-owned fixer. The fixer must update the same PR and base;
DIRF compares the report targets with `dirf review verify-update
request.json updated-review.json`. This checks artifact consistency only; the
harness must verify the live repository, PR, base and head before re-review.
A complete full review with passing evidence returns `verify_merge_readiness`;
run `dirf review ready review.json` before requesting merge approval. An
incomplete or conditional review returns `continue_review`. Neither action
authorizes a merge or a new PR.

`verify-update` is not the end of the loop. On success it emits
`trigger_review_ledger` and the new exact head; the harness must run the review
again and publish a fresh ledger before another fix or merge decision.

The loop has a budget of five reviews and four fixes. DIRF counts the rounds for
each PR in its store. Do not write the count in `review.json`. Run
`dirf review trigger` once for each review, inside a registered checkout whose
`origin` is the reviewed repository. Fork checkouts are not supported yet. Only a commit not seen before advances
the round.
If the user or task states a different limit, set `target.max_rounds` on the first
review.

If findings remain at round 3, the ledger returns `reconsider_approach`. Change
the approach before the next fix. Its `new_agent` field requires a new agent
for that fix. Give the new agent the fix request and the earlier reviews only.
Do not continue the session of the earlier fixer or reviewer. Describe the change in `target.approach_change`
on the next review. DIRF rejects the next commit without that text. DIRF checks
that the text exists. DIRF cannot check its quality.

With a different limit, this step occurs two rounds before the limit. A limit
below 3 has no such step.

If findings or failed checks remain at the limit, the ledger returns
`stop_for_person`. This action contains no fix request. Stop the automatic fixes
and give the result to a person. The person changes the approach, continues, or
closes the PR.

To continue after that decision, run
`dirf review reset-rounds <pr> --reason "..."`. The limit does not waive findings.
`dirf review ready` continues to fail while a finding remains. For an open PR,
`dirf review ready` also requires a clean ledger entry for the exact commit. It
fails after a stop until a person resets the rounds.

The loop is complete only when the current review has no findings and the
corrected behavior works under the applicable checks.

## 6. Publish once

Create the structured artifact described in `findings-contract.md`. Validate and render it with the bundled script. Re-check the remote head and existing markers immediately before posting. Publish inline comments first, then one concise summary containing the walkthrough, verification, limitations, verdict, and marker.

The publication is complete when there is one review for the current commit and
every inline finding also appears in the detailed report. Publication does not
complete the workflow while any finding remains. Record `completion` and a
structured status for every verification in the schema-v2 `review.json`, then run
`dirf review ready review.json` before asking to merge. When recording progress,
store the stable PR identity with `--work-item pr:NUMBER` and the reviewed commit
with `--review-revision SHA` so newer work can invalidate an older next step.
The final readiness check requires a full review; incremental reports can guide
the fix loop but cannot authorize merge approval.

For an open PR, readiness also requires a clean checkout (including untracked
files) and a live merge ref whose parents match the current PR head and base.
These checks replace the retired review cycle's mergeability and clean-merge
labels with Git evidence. A changed merge base requires a fresh review.
Already-merged PRs use commit ancestry proof; local edits do not change that
historical proof. Readiness never grants permission to merge.
