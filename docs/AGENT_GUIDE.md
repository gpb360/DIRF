# Agent Guide — using DIRF against a project

This is the guide for an AI agent using **DIRF** (Do It Right First) as a tool
against a host project — any repo DIRF has been set up for. If you're
contributing to the DIRF repo itself, read
[`../AGENTS.md`](../AGENTS.md) instead.

## The one rule that matters most

**Always go through `dirf state`. Never read or write `.dirf/` directly.**

DIRF keeps one **canonical** copy of the project's coordination state — the
handoff, the attempt history, the config — in a central store at
`~/.dirf/projects/<slug>/`. You reach it with `dirf state ...` commands. A
leftover `.dirf/` folder in the project checkout is **legacy/inert** — it's a
pre-cutover artifact or a migration backup. Reading it directly is how state
**drifts**: a worktree reads a stale local copy and works from out-of-date
context. That exact failure has broken real multi-session work before. Don't
repeat it.

## How a fresh agent discovers DIRF

You should never have to grep a repo for "dirf" to find its state. Three
surfaces make discovery automatic, in order of strength:

1. **SessionStart hook.** `dirf host setup --settings <settings.json>` merges a
   SessionStart hook (`node …/src/cli.js state active --hook`) into the host's
   settings, adapting to the file's existing schema — Claude Code/Codex-style
   `hooks.<Event>` or ZCode-style `hooks.events.<Event>` (setting
   `hooks.enabled = true` when the ZCode shape requires it). Every new session
   then receives a small envelope: active attempt + phase + exact next action +
   lazy paths, or idle/conflict instructions. This is the strongest surface
   because it costs the agent nothing. In a configured checkout the envelope
   starts with a `Required:` directive; an unconfigured folder gets none.
   In the direct schema, setup also merges a `SubagentStart` hook
   (`state active --hook --event SubagentStart`), because subagents never
   receive SessionStart. `--guard` adds an opt-in PreToolUse edit guard
   (`state guard --hook`): it denies Edit/Write in a configured checkout that
   no attempt owns. When the owning attempt declares a scope
   (`dirf attempt scope <id> --paths "…"`), the guard also denies edits outside
   those paths. It allows the edit when its input or lookup fails.
2. **In-repo bootstrap block.** `dirf setup` appends a marker-guarded block to
   the project's `AGENTS.md` and context file. It names the one command that
   matters (`dirf state active`), the canonical store path for this project,
   and the `resume`/handoff commands. Append-only and idempotent — existing
   content is never rewritten.
3. **Global `dirf` skill.** `dirf host setup` also installs a machine-wide
   `dirf` skill any agent can invoke from any repo; it teaches the same
   bootstrap in five lines. By default it goes to each host on the machine:
   `~/.claude/skills`, `~/.zcode/skills`, and `~/.agents/skills` (for Codex, or
   when no host folder exists). `--skill-dir DIR` installs to that folder only.

`dirf host hook-snippet` prints the hook JSON without touching anything, and
`dirf state which` prints the canonical handoff path alongside the slug and
store path.

## Setup (one-time, per machine)

`dirf` is a shell function/alias pointing at `node <path-to-DIRF>/src/cli.js`.
If `dirf state which` works, you're set up. If not, the host hasn't installed
the alias — fall back to the full path:

```bash
node /path/to/DIRF/src/cli.js state which
```

(Adjust the path to wherever the DIRF clone lives on this machine.)

## Session lifecycle

### 1. Resolve responsibility (start of every session)

```bash
dirf state active
```

This bounded query reports one of three states without loading the portfolio or
full handoffs:

- **idle** — DIRF is available and new work can be routed normally;
- **active** — one in-progress attempt owns this checkout; reuse it instead of
  building a duplicate;
- **conflict** — multiple attempts claim the checkout; stop and select one
  explicitly instead of choosing the latest.

Configured checkouts also report up to five unresolved items, total and omitted
counts, and a continuation command. Idle can include blocked work. Reading a
blocked reference does not claim or reopen that attempt.

`dirf resume <id>` is the claim operation. It starts a planned attempt and
binds it to the current Git worktree. Blocking or completing it makes the
checkout idle again.

Use `dirf state which`, `state read-handoff`, and `state list-attempts` for
diagnosis or recovery, not as an unconditional session bootstrap. The project
slug still comes from `git rev-parse --git-common-dir`, so every worktree shares
canonical project state while responsibility remains checkout-scoped.

Hosts with session hooks can run `dirf state active --hook`. The command emits
the small `SessionStart` context envelope directly; it contains the active
phase, exact next action, and lazy paths to the workflow and attempt handoff.
It also includes bounded unresolved references. Related-checkpoint warnings and
evidence completeness are separate. A false `needs_refresh` value does not prove
that decisions or evidence are verified. Lifecycle phase disagreements produce
warnings without advancing the workflow. Pending progress recovery makes these
read-only queries fail until an ordinary recovery operation resolves it.
After a stopped writer, the existing progress command recovers pending work
before recording the next checkpoint. The existing lock checks still apply.
Retry startup after that operation succeeds.

### 2. Plan / start a workflow

```bash
dirf build <short-name> "<one-sentence task>"
```

This routes the task (matches a playbook), resolves agents + skills against
what's actually installed on the host, and writes a lean instruction set into
the store at `~/.dirf/projects/<slug>/attempts/<id>/`. It prints the attempt id.
Open that attempt's `README.md` — it's the operating workflow (ordered phases,
agent roles, done-when checks, policy). Execute it one phase at a time.

The router matches words, and "full stop" or "full send" names a mode, not a
task. When a request has stronger task words, those words win the route: "fix
the login bug, full stop" routes to `bug-fix`. The workflow policy, which
every built task carries, tells the agent to apply the bundled
`unattended-delivery` skill (`skills/unattended-delivery/README.md`) to the
routed playbook when the user says either phrase or says that nobody watches
the thread. `dirf doctor` prints the CLI path that locates the skill. When the
skill cannot be read, the policy treats the request as "full stop".

An entrypoint alone does not prove that a skill is runnable. See
[Declare required skill resources](writing-great-playbooks.md#declare-required-skill-resources)
for the readiness and routing contract.

To see the routed skill flow without building:

```bash
dirf flow "<task>"
```

**Optional: diagnostic preflight model advice.** Add `--models <file>` to `build`,
`plan`, `create`, or `flow` when the host can provide a portable catalog:

```json
{"models":[{"name":"fast-model","cost_tier":"low","capabilities":["testing"]}]}
```

DIRF records a suggestion for capabilities known before work begins, or says
that advice is unavailable. See the [model-advice contract](../skills/model-advice/README.md)
for the matching rules, recorded evidence, and boundaries.

**Optional: project playbooks.** `dirf build|plan|create ... --playbooks <dir>`
lets one explicitly supplied directory of playbooks participate in routing,
alongside DIRF's bundled set. Trust model:

- The directory is used **only when you pass the flag** — DIRF never scans a
  repository for playbooks.
- Each playbook must follow the same `playbooks/<name>/README.md` contract and
  passes the same validation as bundled playbooks; a malformed playbook fails
  the command before anything routes.
- A same-name playbook colliding with a bundled one is an error naming both
  sources — there is no silent override.
- Loading parses inert metadata and Markdown only: it never executes scripts,
  prompts, commands, installers, or source code from project playbooks.
- The generated workflow records `playbook_source` (`bundled`|`project`) and
  `playbook_source_path`, so every routed result is provenance-carrying.

### 3. Execute

Work the attempt's phases in order. Don't advance a phase until its done-when
check passes. Each per-agent detail file is self-contained (role, skills, job,
not-your-job, done-when). The handoff inside the attempt folder
(`attempts/<id>/HANDOFF.md`) is **attempt-scoped** — it's for resuming that
specific run, separate from the canonical project handoff.

**Gates.** Some playbooks declare gates on phases: `verify` (advancing past
requires recorded evidence), `decision` (requires a recorded accept/deny —
user-owned, per the Decision Ownership policy), `soft` (tracked; enforced only
with `--strict`). Record them explicitly:

```bash
dirf attempt advance <id> --run "<verify command>"   # verify gates — the CLI runs the command and records exit code + output digest
dirf attempt gate <id> "<phase>" accept|deny --comment "…"   # decision gates (deny requires a comment)
dirf attempt advance <id> --auto [--strict]          # cross covered phases, stop at gates (--run cannot combine with --auto)
```

Gates are deterministic: a verify gate opens only on a run the CLI executed
with exit 0 (or a built-in `check` the CLI ran itself). Completion also requires
a current task handoff with the matching task ID and phase. Legacy handoffs
without a task ID use the canonical handoff freshness check. Legacy `--evidence "text"` still crosses mid-flow gates
for in-flight attempts, but an attempt that crossed a verify gate this way can
never complete. The command warns at once, and the error names both ways out:
close the attempt with its proof if the work shipped, or abandon it and start
again. Such attempts project as `unaudited`. A soft gate
without captured evidence blocks completion only with `--strict`. Every
shipped playbook ends its final phase in a user-owned decision gate, so a
gated attempt cannot complete without a recorded human accept.

Decision gate records keep `by` — the human the decision belongs to — separate
from `recorded_by` — the harness and session that executed the command.
Identity resolves explicit-over-detected: `DIRF_HARNESS` / `DIRF_SESSION_ID` /
`DIRF_MODEL` win, then session-scoped harness markers (`CODEX_THREAD_ID`,
`CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT`, `CURSOR_AGENT`/`CURSOR_TRACE_ID`;
`ANTHROPIC_MODEL` fills the model), then the dot-folder scan (`.claude`,
`.codex`, `.cursor`, `.zcode`, `.opencode`). When a session or model resolves
but no harness does, the harness is recorded as `unknown`. `dirf setup` prints
what it detects.

`dirf resume` shows the current task, stage, next action, file paths, and pending
check count. Use `--full` to read project context, the gate list, and recorded
evidence. The legacy JSON view retains its complete contract. A soft gate crossed
without evidence is reported as `passed`;
it is history, not a pending blocker. Use `--strict` when soft gates must require
evidence before they can be crossed.

### Read current evidence or explicit history

Use the compact query to read an identified attempt without claiming it:

```bash
dirf state summary --attempt <id> --json
dirf state summary --attempt <id> --requirements-cursor <token> --json
dirf state summary --attempt <id> --unresolved-work-cursor <token> --json
```

Each page contains at most five entries, total and omitted counts, and a
`next_cursor`. Continue until `next_cursor` is null. Changed source data rejects
old cursors. Restart from the first page after that rejection.

The summary references the accepted plan, requirement IDs, decisions, proof,
warnings, and one next action. Detailed prose stays behind references. A legacy
attempt without an explicit mapping reports `mapping_missing` and unverified
evidence. A mapping is optional, so `dirf state active` says this in plain words
and keeps the code for JSON readers. The query preserves its handoff bytes.

Choose resume when you intend to claim the named attempt:

```bash
dirf resume <id> --summary --json  # claim, then return compact current state
dirf resume <id> --json            # claim, then retain legacy JSON fields and history
dirf resume <id> --full            # claim, then show explicit text details
```

Legacy JSON keeps `project_handoff`, `attempt_handoff`, and `project_brain`.
Compact JSON excludes those fields. Read a referenced artifact or attempt
handoff only when its details are needed. `state read-handoff` reads the project
handoff, which can belong to a different checkout's attempt.

The MCP tool `dirf_read_summary` accepts `attempt`, optional `project`,
`requirementsCursor`, and `unresolvedWorkCursor`. It returns the same current
summary. Existing MCP detail operations keep their contracts.

### Update the requirement mapping explicitly

Requirement prose remains in the governing accepted plan. Progress prose does
not create a mapping, grant acceptance, or prove a requirement. Supply an
explicit update through the existing progress command:

```bash
dirf record-progress "Verified R1" --attempt <id> --phase <phase> --next "Review evidence" --requirement-update-file update.json
```

The accepted Markdown plan must declare its IDs in a table under a heading
named `Requirements`. The table starts with `|` and has an `ID` or
`Requirement ID` column:

```markdown
## Requirements

| ID | Requirement |
| --- | --- |
| R1 | Preserve accepted evidence across progress updates. |
```

If an accepted plan lacks this format, record a superseding plan and obtain its
acceptance through the normal artifact flow. Preserve the earlier accepted bytes.

The file uses `RequirementMappingUpdate` from
[`src/summary-contracts.d.ts`](../src/summary-contracts.d.ts). It names
`schema_version: 1`, `attempt_id`, `governing_plan`, `expected_revision`, and
`requirements`. Each requirement names `requirement_id`, `decision_ref`,
`work_state`, and `proof_refs`. Artifact references contain `artifact_id` and
`sha256`. Use revision zero for the first mapping. Use the current summary's
`mapping.revision` for later updates. Unnamed requirements retain their values
when the governing plan is unchanged. Replacing the plan starts a new mapping.

The core rejects unknown IDs, mismatched plan hashes, and stale revisions.
Missing or changed proof remains unverified. Replacing proof retains earlier
revision records. Recording progress never accepts an artifact.
MCP `dirf_record_progress` accepts the same object as optional `requirementUpdate`.

### Typed artifacts

Store artifact content inside the attempt folder first,
then record portable metadata and accept it explicitly:

```bash
dirf artifact record <id> --file artifact.json   # add is a compatibility alias
dirf artifact list <id> --json                   # includes governing accepted artifacts
dirf artifact accept <id> <artifact-id>
```

Metadata requires a stable `id`, a supported `type`, and an attempt-relative
`path`; `supersedes` may name earlier artifacts in the same attempt. Supported
types are `source`, `research_questions`, `research`, `lesson`, `design`,
`structure`, `plan`, `implementation_evidence`, and `plan_delta`. Recording
never implies acceptance. New acceptances bind the exact artifact bytes with
`accepted_sha256`; historical accepted artifacts without a digest remain valid
for gates that only require acceptance. Any gate declaring
`artifact_type: "implementation_evidence"` requires the digest: a historical
accepted evidence artifact without one reports as pending until a SHA-bound
superseding artifact is accepted.
When a decision gate declares `artifact_type`, both its accepted
decision record and the governing accepted artifact are required to advance.
A verify gate may opt into `artifact_type: "implementation_evidence"`; that
gate requires both its exact command-match evidence record and the governing
accepted, SHA-bound implementation-evidence artifact. Other artifact types
remain decision-only, soft gates remain artifact-free, and verify gates without
`artifact_type` keep their existing command-evidence behavior.
For `plan_delta`, the referenced JSON must name the governing accepted plan and
contain all four evidence buckets: `implemented_as_planned`, `additions`,
`omissions`, and `unverifiable`.

`lesson` artifacts capture what the attempt retained: the disposition
(`adopt`/`adapt`/`experiment`/`reject`/`defer`/`no_change`), the source and
recommendation it derives from, and the verification evidence — recorded at the
learning loop's "verify and retain" phase so a justified no-change result is
bound as evidence exactly like an accepted experiment.

To resume an attempt later:

```bash
dirf resume <name-or-id>          # claim the task and show its next action
dirf resume <name-or-id> --full   # include project context and evidence
```

### 4. Save the task handoff (end of session)

Before you stop or switch sessions, save the result and next action for the
task you own. Use the existing task ID and current phase:

```bash
dirf record-progress "Result and evidence" --attempt <id> --phase "<current phase>" --next "<one next action>"
```

Add `--decision "<text>"`, once per decision, for what the user settled. It goes
under Decisions and assumptions in the task handoff. The project handoff does
not copy it; it names the task handoff file. If you leave out `--phase`, DIRF
fills in the phase the started attempt is at.

The handoff should contain: objective, current phase, what you completed this
session (with file refs, not duplicated content), decisions/assumptions,
changed files, validation status, blockers, and the **exact next action**.
Reference existing specs/tickets/decisions rather than restating them.

If DIRF says the task was saved but the shared summary was unchanged, keep the
saved checkpoint. Do not repeat it or overwrite another task's summary to
finish your task. The command still exits with code 1 for this partial result.
Use `state write-handoff --file F` only when you intend to replace the shared
summary and have reconciled its existing owner and content.

## Commands at a glance

| Command | Purpose |
|---|---|
| `dirf state which` | which project am I in? (slug + store path + canonical handoff path) |
| `dirf state read-handoff` | read the project-wide handoff for diagnosis or recovery |
| `dirf state write-handoff --file F` | write the canonical handoff (end of session) |
| `dirf state list-attempts` | prior runs for this project |
| `dirf state get-attempt <id>` | one attempt's detail |
| `dirf state active [--json\|--hook]` | checkout-scoped idle, active, or conflict state |
| `dirf build <name> "<task>"` | route a task → instruction set in the store |
| `dirf learn [URL\|FILE\|TEXT]` | ingest one authorized source; a connected agent continues through read-only analysis to the decision gate without another user command |
| `dirf resume <name-or-id> [--full\|--summary] [--json]` | claim the named task; compact JSON is opt-in and legacy JSON retains history |
| `dirf state summary --attempt <id> [--json]` | read compact current evidence without claiming; cursor options page both collections |
| `dirf state active [--json\|--hook] [--unresolved-work-cursor TOKEN]` | read checkout ownership and bounded unresolved work |
| `dirf attempt advance <id> [--run "CMD" \| --evidence "TEXT"] [--strict] [--auto]` | advance one phase (gates enforced); `--run` makes the CLI execute the command and record exit code + output digest; `--auto` crosses covered phases and stops at gates |
| `dirf attempt complete <id> --confirm [--run "CMD"]` | complete from the final phase after accepted decisions, required captured checks, and a current task handoff |
| `dirf attempt gate <id> <phase> accept\|deny [--comment "…"]` | record a user-owned decision on a decision-gated phase (deny requires a comment) |
| `dirf attempt block <id> --reason R [--wait input\|blocker]` | block an attempt; `--wait input` marks it as awaiting user input |
| `dirf attempt scope <id> --paths "PATTERN,…" \| --clear` | declare or clear the attempt's edit boundary; the opt-in edit guard then denies edits outside those checkout-relative paths. Patterns are normalized when they are stored and again when the guard reads them. A pattern that can never match (an absolute path, or `..`) is refused by the command; if the store holds one anyway, the scope enforces nothing. A comma separates patterns: write `?` for a comma inside a name (`a?b.js`), and write `./` before a name that starts with `--` (`./--name`) |
| `dirf attempt observe <id> [--execution-status active\|idle\|unknown] [--file SNAPSHOT]` | trusted harness adapter refreshes the orchestrator-owned execution snapshot; requires `DIRF_ORCHESTRATOR_TOKEN` |
| `dirf attempt abandon <id> --reason "..."` | explicitly abandon an unfinished Attempt; requires the pre-bound `DIRF_ORCHESTRATOR_TOKEN` |
| `dirf attempt close <id> --outcome shipped [--prs N,...] [--commits SHA,...] [--evidence "note"]` | close work that shipped outside the phase lifecycle; records the evidence in `closure` and never fakes phase evidence |
| `dirf artifact record <id> --file F` | validate and record one typed artifact metadata object (`add` is an alias) |
| `dirf artifact list <id> [--json]` | list artifacts and governing accepted versions |
| `dirf artifact accept <id> <artifact-id>` | explicitly accept a recorded artifact |
| `dirf review validate <review.json>` | validate a review artifact |
| `dirf review render <review.json>` | render a review artifact as Markdown |
| `dirf review ready <review.json>` | fail closed unless the exact PR is merge-ready |
| `dirf review trigger <review.json>` | record the review round in the store and emit a fix, reconsider-approach, stop-for-person, continued review, or live-readiness check action |
| `dirf review reset-rounds <pr> --reason "..."` | restart the round count after a person decides to continue |
| `dirf review next --pr N [--check CMD] [--reset] [--json]` | host mode: print the next Review Ladder step with a brief, the review output path, and the record command; run it with your host's own visible agent feature (one new agent per step); DIRF never starts an agent. A `--check` that differs from the check the run started with is refused; use `--reset` |
| `dirf review record --pr N --step ID [--status passed\|failed] [--json]` | host mode: record the finished step and print the next one, or the outcome. `--step` is required: use the one from `record_with`. DIRF refuses a record with no `--step` or for another step, a review step with no review file, a finished run, or a checkout that moved, and keeps the state |
| `dirf review loop --pr N --reviewer CMD --fixer CMD [--check CMD] [--json]` | CI mode: run the Review Ladder once with shell commands: check, up to three reviews, one fix, check, one review of the fix; never pushes or merges. Inside an agent host use `review next`/`record` instead, so every agent stays visible |
| `dirf review verify-update <request.json> <updated-review.json>` | compare artifact targets and emit a re-review trigger; the harness must verify the live PR head |
| `dirf ste check <file-or-dir>... [--words FILE] [--json]` | check prose against the ASD-STE100 writing rules |
| `dirf ste rules` | list the STE rules that the checker tests |
| `dirf list` | list attempts (alias for state list-attempts scoped here) |
| `dirf state list` | all registered projects (works from anywhere) |
| `dirf board [--path DIR] [--json]` | this project's open attempts with phase, idle days, next action, stale flag, and linked PRs (review at head, checks, mergeable) |
| `dirf cleanup [--path DIR] [--apply] [--yes]` | dry run by default; with `--apply`, asks per item to squash-merge reviewed PRs, close shipped attempts, and keep/close/abandon stale ones |
| `dirf sync [--path DIR] [--apply] [--since-days N] [--json]` | compare DIRF with GitHub: shipped attempts, merged PRs no attempt records, open PRs no attempt owns, a stale CLI; `--apply` closes only planned or done attempts whose own PRs merged |
| `dirf portfolio` | cross-project status view: every project + attempt classified active/idle/stale/completed/archived/empty |
| `dirf project status [--json]` | reconciled project work view; JSON contains every attempt and continuation handoff |
| `dirf project complete\|archive\|reopen` | explicit project status override (derived classification otherwise) |
| `dirf export obsidian` | render the portfolio into an Obsidian vault (notes + canvas dashboard) |
| `dirf export graphify` | render the portfolio as a graphify graph + interactive HTML |
| `dirf host setup [--settings FILE] [--skill-dir DIR] [--skip-hook] [--skip-skill] [--guard] [--force]` | one-time host bootstrap: SessionStart + SubagentStart hooks, opt-in edit guard, global dirf skill |
| `dirf host hook-snippet [--guard]` | print the hook JSON only |
| `dirf state guard --hook` | PreToolUse edit guard; denies edits in a configured checkout that no attempt owns |
| `dirf skills scan` | show installed skills + resolved refs on this host |
| `dirf skills materialize --attempt <id> --host <claude\|codex\|agents> [--path DIR] [--include a,b]` | copy an attempt's skills into a checkout so spawned agents can use them; never overwrites a skill and hides the copies from Git |
| `dirf skills clean --host <host> [--path DIR]` | remove only the skills that `materialize` copied |
| `dirf validate` | validate registries + workflows |

### Plain language

If you'd rather think in sentences, these natural-English forms do exactly the
same thing as the commands above (both forms always work):

| Plain English | Same as |
|---|---|
| `dirf where am i` | `state which` |
| `dirf show me the handoff` | `state read-handoff` |
| `dirf show me the projects` | `state list` |
| `dirf show me the portfolio` | `portfolio` |
| `dirf show me the attempts` | `state list-attempts` |
| `dirf start work on "<task>"` | `build <auto-name> "<task>"` (name generated for you) |
| `dirf plan "<task>"` | `flow "<task>"` (preview the skill flow without building) |
| `dirf save the handoff --file F` | `state write-handoff --file F` |
| `dirf what can i do` | print this help |

## Side observations (`dirf notice`)

Mid-attempt you'll spot things that are **not the current task** — a side bug, a
stale doc, a "should fix later." The destructive options are: fold it into the
status handoff (pollutes the signal — exactly the drift that breaks multi-session
work), derail the attempt to fix it (the "bleed"), or silently drop it. Use
`dirf notice` instead — a non-derailing channel that parks the note and lets you
continue.

```bash
dirf notice "Sidebar still uses text-white in 23 spots — separate from this task"
dirf notice list                       # read the current attempt's observations back
dirf notice list --project             # read the project-level (promoted) observations
dirf notice promote 2                  # lift entry #2 to project-level (survives sessions)
```

Rules (also enforced by the workflow policy embedded in every attempt):

- **Never put side observations in HANDOFF.md.** They are not status, decisions,
  or blockers — they're noise that doesn't belong in the resume document.
- **Do not act on a side observation in the current attempt.** Log it and continue
  with the task. If it genuinely blocks the task, it goes in `Blockers`, not here.
- **Observations are ephemeral to the attempt by default.** Promote one to
  project-level (`dirf notice promote <N>`) only if it should survive across
  sessions. Most don't.
- **This is not an issue tracker.** No status, assignee, priority. A timestamped
  log. Things needing real tracking graduate to the project's committed
  `tickets.md` (the `slice` lifecycle), not this channel.

## Worktrees

If you're working in a git worktree of the project, **nothing changes**: `dirf
state which` resolves to the same store entry as the main tree (via
`git-common-dir`), so you read and write the same canonical handoff. No
per-worktree setup, no per-worktree state. Two agents in two worktrees of the
same repo see each other's handoff updates through the store.

**Creating a worktree.** Run `dirf status` and read `repository.worktree_tool`
in `--json` (the text output prints a `New worktrees:` line when the repo has a
Worktrunk config). When the repo has `.config/wt.toml` and
[Worktrunk](https://github.com/max-sixty/worktrunk) is on PATH, create the
worktree with `<command> switch --create <branch>` (`<command> switch <branch>`
for an existing branch), where `<command>` is `repository.worktree_tool.command`:
`wt`, or `git-wt` on Windows, where `wt` is usually Windows Terminal (DIRF
recognises only the WindowsApps alias; a Scoop or portable Windows Terminal
first on PATH is misreported as Worktrunk, so prefer `git-wt` there). The
repo's hooks can copy ignored files such as `node_modules` and set per-branch
ports. Without both, use `git worktree add`. DIRF only detects the tool: it
never installs or runs it.

## Live work registry

`dirf project status --json` reconciles every Attempt in the current Project.
Each item keeps lifecycle state separate from observed runtime state and shows
the current harness session, worktree, Attempt Handoff, and exact next action.

Before any agents run, the trusted harness generates a high-entropy
`DIRF_ORCHESTRATOR_TOKEN` and binds it through the normal idempotent setup path:

```bash
DIRF_ORCHESTRATOR_TOKEN=<secret> dirf setup <project-path>
```

Observation cannot create or replace this authority record. The adapter keeps
the token stable for the Project and does not pass it to child agents. It then
reports ownership through one small command, providing its identity through
`DIRF_HARNESS` and `DIRF_SESSION_ID`; Codex may use `CODEX_THREAD_ID` instead:

```bash
DIRF_HARNESS=<name> DIRF_SESSION_ID=<id> DIRF_ORCHESTRATOR_TOKEN=<secret> \
  dirf attempt observe <attempt> --execution-status active --worktree <path>
```

`active` means the observation is fresh; it expires after five minutes without
a refresh. An old or missing observation never proves that work is running. A
fresh owner cannot be replaced by a different session, even with a transfer
reason. Once the owner is dormant, changing the owning session for that same
Attempt requires `--transfer-reason "..."`; DIRF records the previous owner and
reason rather than treating expiry as permission to take over. A worktree or
branch tied to another unfinished Attempt remains unavailable until that Attempt
is explicitly abandoned.

The orchestrator is the sole registry writer. It tells every child agent to
report its session, assignment, state, result, blocker, and handoff back to the
orchestrator. The adapter may submit those reports atomically with `--file`:

```json
{
  "children": [
    {
      "session_id": "child-17",
      "assignment": "Check the API contract",
      "status": "completed",
      "result": "Contract verified"
    }
  ]
}
```

Child status is bounded data, not authority: children do not call DIRF state
commands. Trusted setup pins only the token hash in the Project store; later
execution writes require the matching capability. A child marked
`blocked` changes the parent view only when the
orchestrator also sets `"blocks_parent": true`; child completion never completes
the Attempt. The owning adapter may use
`dirf attempt abandon <id> --reason "..."` with the same capability for explicit
abandonment; `dirf attempt reopen <id>` resumes it. DIRF never infers abandonment
from a stale heartbeat.

This guard prevents unauthorized CLI takeover. It is not a security boundary
against a process that can freely edit the DIRF store; harnesses must keep the
token and canonical state mutation tools out of untrusted child sandboxes.

Codex refreshes automatically when `CODEX_THREAD_ID` and
`DIRF_ORCHESTRATOR_TOKEN` are present during `dirf state active`. Other harnesses
set `DIRF_HARNESS`, `DIRF_SESSION_ID`, `DIRF_ORCHESTRATOR_TOKEN`, and optional
`DIRF_EXECUTION_STATUS` before the same startup command.

## Board and cleanup (one project)

Before you start new work, run `dirf board` to see what is still open in this
project, and `dirf cleanup` to list what can close. `dirf build`, `dirf plan`,
and `dirf create` print the top five unfinished items on stderr. Cleanup is a
dry run unless you pass `--apply`; it squash-merges only PRs whose review passes the
`dirf review ready` rules at the current head (full schema 2 review, same
repository and merge base, every changed file in the walkthrough, no findings,
`PASS`, a clean round recorded with
`dirf review trigger`, no unresolved conversations), with green checks and a
mergeable state,
and it closes an Attempt as `closed` with outcome `shipped` only when its linked
PRs merged or its next action says Done. Do not advance phases with invented
evidence to finish shipped work, and do not abandon shipped work: use
`dirf attempt close <id> --outcome shipped`. Full reference:
[docs/reference.md](reference.md#board-and-cleanup-one-projects-unfinished-work).

## Portfolio (cross-project overview)

`dirf portfolio` shows **every registered project on the machine**, not just the
one you're in — useful at session start to see what's live, what's abandoned,
and what's finished:

- **active** — at least one Attempt has a fresh harness observation reporting
  active work.
- **idle** — unfinished work exists, but no fresh harness observation reports
  active work.
- **completed** — all tracked attempts done or closed as shipped, or the
  canonical handoff carries `## Status: Complete.`
- **stale** — no live work and no project activity past the threshold;
  abandonment is never inferred.
- **archived** / **empty** — explicitly parked, or registered with no attempts.

Status is derived from store data, so it can't drift; `dirf project
complete|archive` adds an explicit override when derived would be wrong, and
`dirf project reopen` clears it. `dirf portfolio --json` is the machine-readable
form — the flow-board desktop app consumes the same shape.

Status is **evidence-aware**: an attempt whose HANDOFF.md carries a completion
marker (`## Status: Complete.` or a filled-in `## Completed` section) is
reported as `done` even when its lifecycle was never updated, provided its
workflow has no pending gates. If past sessions
did the work without updating lifecycle state, promote the evidence once:

```bash
dirf attempt sync-from-handoff            # backfill done status from handoff evidence
```

And keep it honest going forward — `dirf resume` auto-starts a planned attempt,
and `dirf record-progress "what changed" --attempt <id> --phase X --next "next step"`
advances that attempt's lifecycle to match the phase being reported (start →
in_progress → advance). A checkpoint may name only the current phase or its
immediate successor, and a rejected checkpoint writes nothing — no progress
section, no consumed update number — so a corrected retry cannot duplicate an
entry. `--attempt` may be omitted only when the project has zero
or one attempt; use the full attempt ID when a name is reused. Explicit
completion (`dirf attempt complete --confirm`) stays a deliberate final gate.
If the final phase declares a verify command, cross it with
`--run "<exact command>"` so the CLI captures the exit code — typed
`--evidence` text cannot complete an attempt with a verify gate. Final decision and
artifact gates must also be satisfied, and the canonical handoff must be at
least as fresh as the last phase write, before completion succeeds. If a
process dies mid-checkpoint, the update journals to `.pending-progress.json`
in the store and replays under the progress lock on the next handoff read or
write; a replay failure names that journal file.

To hand the portfolio to a human: `dirf export obsidian` writes notes + a
color-coded `.canvas` dashboard into the active Obsidian vault, and `dirf export
graphify` renders an interactive HTML graph (`graphify-out/graph.html`). Both
are regenerable exports of the same snapshot — re-run to refresh.

## If you hit a conflict error

If `dirf state which` or `read-handoff` fails with *"Local HANDOFF.md is newer
than canonical"* — it means a per-checkout `.dirf/HANDOFF.md` has been edited
more recently than the store's copy (someone bypassed the store). DIRF refuses
to proceed rather than silently pick a winner. Resolve it explicitly:

```bash
dirf state import-handoff          # promote the local copy into the store (prompts)
dirf state import-handoff --force  # same, no prompt
```

`import-handoff` **backs up the store's current handoff first** (to
`HANDOFF.md.<ts>.bak`), so promoting a local copy can never destroy the
canonical one. After importing, the local copy is inert — you can leave it or
delete it; the store is now canonical.

## Migration (one-time, automatic)

If the project has a legacy `.dirf/` from before DIRF used the central store,
running `dirf setup` (or the first `dirf` command that resolves the project)
migrates it into the store: config upgraded to schema v2, attempts and handoff
moved in. A backup is left at `.dirf.migrating.<ts>/` until you run:

```bash
dirf state migrate-cleanup     # removes migration backups once the store looks right
```

## Anti-patterns (don't do these)

- **Reading `.dirf/HANDOFF.md` directly.** It's a stale legacy copy or a
  migration leftover. Use `dirf state read-handoff`. This is the exact behavior
  that caused the real-world drift this design exists to prevent.
- **Writing `.dirf/HANDOFF.md` directly.** It won't be seen by other checkouts
  and will eventually trip the conflict check. Use `dirf state write-handoff`.
- **Copying a handoff between checkouts by hand.** Unnecessary — both checkouts
  share the store entry. Write once, read from either.
- **Treating the per-attempt `HANDOFF.md` as the project handoff.** The attempt
  handoff is run-scoped. The canonical handoff is project-wide state, but normal
  startup still begins with `dirf state active` so DIRF can name the right
  workflow and handoff for the current checkout.
- **Starting work without resolving checkout responsibility.** Run
  `dirf state active` first. Reuse the reported active attempt, build new work
  only when idle, and never select the latest attempt automatically.

## Zero dependencies

DIRF is pure Node.js built-ins — no `npm install`, no `node_modules`. If `node`
is on the path, DIRF works. The MCP server (`src/mcp.js`) is the same: hand-rolled
stdio JSON-RPC, no SDK.
