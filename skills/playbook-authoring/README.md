---
name: playbook-authoring
kind: skill
description: "Assess whether an unmatched task genuinely needs a new playbook, derive the best workflow for it, and propose saving it through a decision gate"
uses: []
details: []
inputs: ["the task description that failed to route, or the mismatch evidence", "the installed skills and the model's own judgment of what the task needs"]
outputs: ["an assessment of need and outcome, and — when a playbook is warranted — a derived workflow proposed for save at a decision gate", "the routing gap recorded with evidence"]
capabilities: ["playbook authoring", "workflow design"]
---

# Author the missing playbook

Routing missed, or matched on a generic keyword. The gap is
coordination state, not method: prefer to improvise and log, and reach
for a playbook only when the shape recurs. Skills are a fallback for
behavior worth pinning; a
playbook exists for what neither the model nor a skill can carry —
phases, gates, evidence, handoffs, and resumability across sessions.
This skill assesses whether that structure is genuinely needed and,
when it is, derives the best workflow rather than copying a template.
DIRF's part is logging and state so the work performs better. A
playbook that constrains the method is a defect: degrading
intelligence or performance is never an acceptable trade.

1. Assess need and outcome before anything else. What outcome does
   this task shape produce? Will it recur? What goes wrong without a
   playbook — lost state across sessions, an ungated irreversible
   step, a handoff that forgets, evidence that never gets captured?
   If the model's own capabilities plus installed skills already
   cover the outcome, improvise and let DIRF log the run; do not
   draft. Recording a derived run as an attempt — phases, evidence,
   handoff — is often the whole fix. The playbook comes later only
   if the shape recurs.
2. Record the routing gap: the task text and what the router chose,
   with its score and matched keyword — or that it matched nothing.
   This is the evidence a reviewer needs; drafting without it
   repeats blind.
3. Derive the workflow from the work, not from an existing playbook.
   Phases are outcome checkpoints, never steps; contracts name who
   owns each outcome; gates sit only where a
   person must actually decide. If the derived shape would rule out
   a better method next time, it is too specific — describe
   outcomes, never steps. The authoring guide's mechanical rules
   (leading-word description, checkable completion criteria, the
   verify command named first) still apply.
4. Validate: run `dirf validate` and iterate until clean. It is the
   admission gate — a playbook that does not validate is never
   proposed.
5. Probe the routing: the failed task and its rephrasings route to
   the new playbook; near-miss tasks keep their existing routes. A
   stolen route is a defect — fix the keywords. Never widen keywords
   to win probes; the keywords exist so coordination can find the
   workflow, not to define it.
6. Propose the save: stage the draft in the attempt store, show the
   diff, the need assessment, and the probe results, and stop at a
   decision gate. On accept, commit into `playbooks/<name>/` and
   re-run validate. On deny, log the draft with its evidence and do
   not retry the same gap blind.

Guardrails:

- Never trade capability for structure. A playbook carries state,
  evidence, and decision points; the method stays the model's. Any
  step that tells a smarter model how to think is removed on sight.
- Improvisation with logging is a valid outcome, not a failure of
  this skill. The failure mode is either kind of silence: work with
  no recorded state, or a template imposed where judgment belonged.
- Nothing durable before the gate: unapproved drafts live in the
  attempt store only, never in `playbooks/`.
- A skill is not a playbook. Skills route on descriptions and pin
  behavior; playbooks route on keywords and carry workflow state.
  A playbook whose content is one checklist is a skill.
- Failure is an outcome: a draft that cannot pass validation or
  probes is logged with its evidence, not discarded quietly.

Completion means the need assessment and routing gap are recorded
with evidence and, when a playbook was warranted, validate is clean,
probes pass, and the save sits at a human-accepted decision gate —
with the derived approach logged in the store in every case, never
degraded to fit the scaffold.
