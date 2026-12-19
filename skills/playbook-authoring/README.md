---
name: playbook-authoring
kind: skill
description: "Draft a new playbook when routing cannot match the task, probe it against the router, and propose saving it through a decision gate"
uses: []
details: []
inputs: ["the task description that failed to route", "the router's match evidence — playbook chosen, score, matched keywords", "docs/writing-great-playbooks.md"]
outputs: ["a drafted playbook that routes the failed task correctly without stealing existing routes, proposed for save at a decision gate", "the failing-route evidence recorded before drafting"]
capabilities: ["playbook authoring", "routing probes"]
---

# Author the missing playbook

Routing matched on a generic keyword, or matched nothing. Improvising
inside the wrong playbook hides the gap and repeats it on every future
task with the same shape. This skill drafts the playbook the registry
is missing, proves the routing gap, and proposes the save. It never
writes into `playbooks/` on its own authority: saving is a human
decision at a gate.

1. Record the failing route before drafting: the task text, the
   playbook the router chose, its score, and the keyword that produced
   the match — or that the router matched nothing. This is the failing
   test. Drafting without it repeats blind.
2. Check coverage first. Rephrase the task two or three ways and route
   again; if any phrasing lands on a playbook that genuinely fits,
   fix the keywords of that playbook instead of drafting a new one.
   Generate only when the task is genuinely uncovered — an overlapping
   playbook steals routes from the one that should win.
3. Draft from the observed failure, not a brainstorm: phases, agent
   contracts, gates, and completion criteria for the task shape at
   hand, following `docs/writing-great-playbooks.md` — leading-word
   description under 1024 chars, checkable completion criteria, and
   the verification command named before work begins.
4. Write the keyword list as the contract it is. Derive keywords from
   the actual failing task text, one keyword per concept, no generic
   words — feature, build, task, fix. Generic keywords are how the
   wrong match happened.
5. Validate: run `dirf validate` and iterate until clean. Validation
   is the admission gate — a playbook that does not validate is never
   proposed.
6. Probe the routing: run the router over should-trigger descriptions
   (the failed task, near-misses, its rephrasings) and
   should-not-trigger descriptions (tasks that must keep routing to
   existing playbooks, especially near-misses of the old wrong match).
   The new playbook must take the first set and leave the second set
   alone. A stolen route is a defect: narrow the keywords and re-probe.
7. Review zero-context: hand the drafted playbook and the live
   registry to a fresh reviewer — an agent or a person working only
   from the authoring guide's checklist — never the drafting thread.
8. Propose the save: stage the draft in the attempt store, show the
   diff and the probe results, and stop at a decision gate. On accept,
   commit into `playbooks/<name>/` and re-run validate. On deny,
   record the draft as a logged failed attempt with its evidence; do
   not retry the same gap blind.

Guardrails:

- Nothing durable before the gate: unapproved drafts live in the
  attempt store only, never in `playbooks/`.
- Never widen keywords to win probes. The fix for a collision is
  narrowing or deletion; a broader net is the disease, not the cure.
- A skill is not a playbook. Skills route on descriptions and govern
  behavior; playbooks route on keywords and carry workflow phases,
  contracts, and gates. Do not draft a playbook whose content is one
  checklist — that is a skill.
- Failure is an outcome: a draft that cannot pass validation or probes
  is recorded with its evidence, not discarded quietly.

Completion means the failing route is recorded with before/after router
evidence, validate is clean, probes pass, and the save sits at a
human-accepted decision gate — or the failure is logged with evidence.
