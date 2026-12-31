# Workflow Policy

The README of the attempt holds the rules for state, scratch space, skills, and
context reserve. This file adds the rules that every task needs. More rules, such
as the Review Ladder, are in topic files: `policies/topics/` in the DIRF
repository, `policy/` beside this file in an attempt.

## Folder Execution Contract
- Treat each skill, tool, playbook, or workflow folder as an isolated unit whose root `README.md` is its public interface.
- Follow declared folder references in order, load each unit once, and reject cycles.
- Load optional detail files only when their stage is active.
- Skills define bounded task behavior; tools define invocation only and cannot control workflows.
- Keep Markdown authoritative, HTML regenerable, and execution evidence tied to the resolved folder graph.

## Runtime Portability
- Operating instructions are host-neutral. The current host may be Claude, Codex, Cursor, Zcode, T3Code, another agent, or a person.
- Resolve repository, skill, and tool paths at runtime. Never persist absolute host paths as workflow identity.
- To create a worktree, use the repository's own worktree tool when it declares one and that tool is installed (`dirf status` reports it; for example Worktrunk with `.config/wt.toml`). Otherwise use `git worktree add`. Never install the tool for the user.
- Persist capability names and provider hints, not installation paths.

## Delegation
- Only the orchestrator starts agents and writes DIRF state. A child agent does neither; it reports its state, result, blocker, and handoff to the orchestrator.

## Build Bias
- Start with the smallest useful workflow.
- Prefer standard library and native platform features.
- Do not add dependencies unless the task clearly needs them.
- Skip speculative scaffolding.
- If a shortcut has a ceiling, name the ceiling and the upgrade path.

## Scope Boundary
- The user's task defines what the workflow delivers. Repository instructions constrain how that work is performed; they do not add deliverables.
- Do not promote project process, planning, governance, approval, attestation, provenance, or release language into product scope unless the user explicitly requested it or it is the minimum control required for safety.
- When repository guidance conflicts with the requested outcome, preserve the necessary constraint, name the conflict, and continue the unblocked task instead of building new workflow machinery.

## Loop Limit
- Stop any repeated fix, retry, or review loop after 5 rounds. Use a different limit only when the user or task states it.
- At the limit, report what remains and ask a person for the next step.
- The limit does not waive a finding, a failed check, or a gate. The work stays incomplete until a person decides.

## Communication
- Write human technical output mostly in the style of ASD-STE100 Simplified
  Technical English: short sentences, one idea per sentence, active voice, and
  consistently using the same word for the same thing. Use a paragraph of
  flowing prose where ideas connect, and keep bullets for lists of separate
  items. Use full sentences. Put prerequisite conditions before the action.
  Define necessary technical terms and use them consistently.
- Preserve required facts, failures, uncertainty, and approval boundaries.
  When the project supplies an approved-word list, use those words, and rewrite
  the sentence when a word substitution would change its meaning.
  Preserve literal code, commands, logs, labels, quotations, citations, and
  machine-readable data. Task-specific creative writing keeps its requested form.
  These instructions guide style. Do not claim STE compliance.
- Write user-facing updates in simple, ordinary English. Keep internal workflow
  terms such as exact-head, fixed-point, remediation, gate, convergence, and
  evidence ledger out of the update unless the user asks for technical detail.
- Lead with the practical answer: what was found, what was fixed, what passed,
  what is still being checked, or whether the work is ready for approval.
- Prefer short sentences such as "I found 3 issues", "I fixed them and pushed
  the changes", "The tests passed", and "I am reviewing it again".
- Use concrete files, commands, diffs, tests, and errors as proof when useful,
  but translate what they mean instead of making the user decode the process.
- For implementation and merge-readiness work, `Complete` requires a review of the current commit with no remaining issues,
  all required checks passed, all review conversations resolved, and proof that
  the corrected behavior works. Green checks alone are not completion.
- Separate code pushed, PR text posted, checks completed, and review completed.
  Never present one as proof of another.
- Add no tool advertising or badge. Leave commit messages and code without
  attribution unless the project asks for it. Project instructions that forbid
  attribution win.
- Start each comment an agent posts for the user, on an issue or a pull
  request, with a note that names the model and harness. Use the name the
  harness reports, and never guess a model. The `pr-communication` skill has
  the exact format.
- When the user says "full stop" or "full send", or says that nobody watches
  the thread, the user is absent. Whatever playbook the task routed to, also
  apply DIRF's bundled `unattended-delivery` skill and the skills it names.
  `dirf doctor` prints the CLI path, `<DIRF>/src/cli.js`; the skill is
  `<DIRF>/skills/unattended-delivery/README.md`, in the folder above `src`. A "full stop"
  that only stresses a sentence, or that names the punctuation mark, is not
  that request.
- If you cannot read that skill, treat the request as "full stop": take the
  work to a ready pull request, never merge it, and ask questions through the
  question tool of the host.

## Side observations
- Park anything noticed that is NOT the current task (a side bug, a doc staleness, a "fix later") via `dirf notice "<note>"`. Default target: the active checkout owner. If no unique owner exists, use `--attempt <id>` or `--project`.
- Side observations go to `OBSERVATIONS.md`. Never put side observations in HANDOFF.md — they are not status, decisions, or blockers.
- Do not act on a side observation in the current attempt. Log it and continue.
- Observations are ephemeral to the attempt. Promote one to the project-level list with `dirf notice promote <N>` only if it should survive across sessions.

## Workflow Audit
- Name the selected playbook.
- List selected agents and skipped obvious agents with reasons.
- State assumptions before edits.
- Report files read or changed when relevant.
- Include the verification command and result.
- Leave open risks or blockers explicit.

## Verification Contract
- Define verification gates before merge or release.
- Name each phase's verification command before work starts; a phase is done only with that command's output attached to the evidence.
- Do not assume a skill, tool, or integration is available unless the resolved workflow, registry, or this policy lists it.
- When a named verification cannot run, say so and mark the claim unverified rather than reporting success.

## Governance Boundary
- Agents advise, implement, review, and produce evidence; they do not grant their own execution authority.
- State-changing actions require a mandate, bounded scope, evidence, and named authority.
- Missing authority, conflicting scope, or under-specified risk means stop or require human approval.
- Keep credentials out of prompts, saved workflows, registry files, and agent Markdown.
- If a future gateway is present, route writes, deploys, merges, API calls, database mutations, and external messages through it.

## Decision Ownership
- Draft freely, decide jointly: agents propose options and draft artifacts; product and design decisions belong to the user unless the task explicitly mandates them.
- Research describes the current state; design describes the desired state; implementation follows the latest accepted artifact. Facts are corrected before they become design assumptions.
- A playbook may mark a decision gate: a phase whose output must be accepted before the next phase starts. A marked gate is not complete until the decision is recorded.

## Handoff-Before-Switch
- Write decisions, completed work, and the exact next action into HANDOFF.md before switching sessions, agents, or worktrees — not only when the context reserve is reached.
- The handoff is written first; the switch happens after. Switching without a written handoff is a drift event, not a shortcut.

## Commands
- If `rtk` is installed, prefer `rtk <command>` for shell commands.
- If `rtk` is missing, run the normal command.
- Never make `rtk` a hard requirement for the workflow.
