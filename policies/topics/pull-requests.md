# Pull request rules

Read when: you review, open, update, comment on, or merge a pull request, or report merge readiness (Review Ladder, PR Merge Readiness)

## PR Merge Readiness
- Do not infer readiness from GitHub's mechanical mergeable or ready status, a green build, or a prior review.
- After every final push, refresh the exact PR head; collect all review comments, unresolved threads, and checks; reconcile every P0, P1, P2, and P3 finding; fix and verify each finding; then rerun the relevant checks and review the new head.
- Re-fetch that exact head's reviews, unresolved threads, checks, mergeability, and diff. Report "ready to merge" only when no unresolved review findings remain and all required gates pass.
- Dismiss a finding only when evidence shows it is invalid or a duplicate. A retained P0, P1, P2, or P3 finding cannot be waived for completion; fix and verify it, then review the new head. Otherwise report "not ready" and state the exact remaining action.
- Follow the Review Ladder and the Loop Limit. Run `dirf review trigger` for each review. When it returns `reconsider_approach`, change the approach before the next fix. Start a new agent for that fix, as the `new_agent` field states. When it returns `stop_for_person`, stop the fixes and give the result to a person.

## Review Ladder
- A PR review uses at most 5 agents: 4 reviewers and 1 code-cleaner. No step occurs twice.
- A reviewer only reviews. A code-cleaner only changes code. Neither starts agents.
- A review is qualified when it meets the gate that the user or task states. Without a stated gate, a review is qualified when it is a full review with no blocking P0, P1, P2, or P3 finding and its evidence is complete: no limitation, every verification passed, enough confidence, and a complete completion record (review complete, required checks passed, no unresolved review threads). A review with no finding but incomplete evidence is partial, not qualified. A pre-existing P2 or P3 finding does not block (see the findings contract). A pre-existing P0 or P1 finding blocks.
- Before step 1, read the recorded review of the current commit. If it is qualified, start no agents.
- Check gate: before step 1 and before step 4, run the required checks of the task, such as lint, type check, tests, and build. The checks are commands, not agents.
- If a required check fails, start no reviewer. Give the check output to the author of the commit and stop.
- Step 1: one reviewer reviews the current commit. If the review is qualified, stop.
- Step 2: two more reviewers review the same commit. If two of the three reviews are qualified, stop. Report the findings of the third review.
- If no review of the three has a blocking finding but fewer than two are qualified, stop. Report what the partial reviews could not verify, and give the result to a person.
- Step 3: one code-cleaner reads all three reviews and fixes the issues in one commit. That commit is the baseline.
- Step 4: one reviewer reviews the baseline against the three earlier reviews. The reviewer checks that the fix corrected each issue and caused no defect.
- Step 5: if that review is not qualified, stop. Tell the person that the work needs a new examination.
- Only a person starts the ladder again.

## Pull Request Communication
- For pull requests, never say "ready to merge" while a review is still running
  or any serious review issue remains. When it is ready, ask one plain question:
  "All checks passed and no review issues remain. May I merge PR #N into staging?"
- In normal PR updates, say how many confirmed issues remain, what checks
  passed, whether another review is running, and what happens next.
- Keep grades, confidence scores, P-codes, and the detailed findings ledger in
  the review artifact. Show or link that detail when it helps, or when the user
  asks for it; do not make the user decode it in every status update.
- Separate code pushed, PR text posted, checks completed, and review completed.
  Never present one as proof of another.
- Include the PR number and current head when they matter. Link the published PR
  update when the user expects to see it on GitHub.
- End a pull request description with the model and harness that made the
  change. Start each comment an agent posts for the user with a note that
  names the model and harness. Several agents can work on one pull request,
  and a reader must know which one wrote what. Use the name the harness
  reports, and never guess a model. The `pr-communication` skill
  has the exact format.
- Add no tool advertising or badge. Leave commit messages and code without
  attribution unless the project asks for it. Project instructions that forbid
  attribution win.
- Pull requests created during the workflow carry a description: what
  changed, why, and how it was verified — never a title-only PR.
