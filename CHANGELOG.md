# Changelog

All notable changes to DIRF are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) —
currently pre-1.0 (`0.x`), so anything may change between releases.

## Unreleased

### Added
- **Local validation evidence** — a version 2 review can add `local_checks` so
  that `dirf review ready` accepts a pull request with no hosted checks. DIRF
  reads the named test report and compares its SHA-256, commit, and commands with
  the suite manifest at the review base. It never runs the commands. Hosted
  checks that exist must still pass. Reviews without `local_checks` keep the
  hosted gate.
- **Attempt edit scope** — `dirf attempt scope <id> --paths "PATTERN,..."`
  declares an optional edit boundary for one attempt; `--clear` removes it.
  The opt-in edit guard (`dirf host setup --guard`) then also denies Edit/Write
  outside those paths while the attempt owns the checkout. The guard judges the
  edit target by its real path. A symlink or junction to the checkout is the
  checkout. The guard judges a link to nowhere by where it points. It folds
  letter case only where the file system ignores it. The command normalizes
  each pattern. It refuses a pattern that can never match: an absolute path, a
  drive-relative one, or `..`. The guard applies the same rule when it reads
  the scope, so a scope written into the store by hand enforces the boundary
  it names or nothing. Declaring or clearing a scope does not count as work.
  A comma separates patterns. Write `?` for a comma inside a name. Write `./`
  before a name that starts with `--`.
- **GitHub sync** — `dirf sync [--path DIR] [--apply] [--since-days N] [--json]`
  compares the store with GitHub. It lists open attempts whose own PRs merged,
  merged PRs that no attempt or handoff records, open PRs that no attempt owns,
  and a DIRF CLI checkout that is behind its local `origin/main`. An attempt
  with no recorded branch links to a PR whose branch is its name under a
  prefix (`builder/<name>`; a `build-<name>` attempt builds the same branch).
  `--apply` closes only planned attempts, or attempts whose next action says
  done, as shipped with the PR as evidence. A started attempt whose next
  action names more work goes to a person. Sync never merges, abandons, or
  records a gate. `dirf state active` (and its hook) adds one `Sync:` line
  when it finds drift; that check spends at most 5 seconds on `gh` in total,
  reads only the latest 100 PRs, and looks up no PR one by one.
  `DIRF_SYNC_CHECK=0` turns the check off. Sync closes an attempt only on a
  merged PR; an attempt whose next action says done with no PR is left to
  `dirf cleanup`. The CLI freshness line appears only when the CLI directory
  is itself the root of a Git checkout.
- **Host mode for the Review Ladder** — `dirf review next --pr N [--check CMD]`
  prints the next ladder step (check, review, or fix) as JSON or text with a
  paste-ready brief, the review output path, the same `DIRF_REVIEW_*` values the
  shell mode passes, and the record command. `dirf review record --pr N
  --step ID [--status passed|failed]` stores the result and prints the next step
  or the outcome. `--step` is required. It refuses a record with no `--step` or
  for another step, a review step with no review file, a finished run, or a
  checkout that moved, without changing the state; `dirf review next` refuses a
  run, finished or not, whose head the checkout moved past, and a `--check` that
  differs from the check the run started with. The host runs each step with its own visible agent feature (T3
  `delegate_task`, Codex `spawn_agent`, the Claude Code Agent tool, or any
  other host); DIRF never starts an agent, and host detection only chooses the
  hint text. `dirf review loop` keeps its shell mode for CI and now runs on the
  same ladder state machine, so both modes reach the same outcomes.
- **Project board and cleanup** — `dirf board [--path DIR] [--json]` lists every
  open Attempt in one project with phase, idle days, next action, a stale flag
  (`dirf settings set --stale-attempt-days N`, default 7), and its linked GitHub
  PRs with review confidence at the current head, check status, and
  mergeability. `dirf cleanup` is a dry run by default; `--apply` asks per item
  (`--yes` accepts every merge and close) to squash-merge green, mergeable PRs
  whose review verdict is PASS at the current head, with `--match-head-commit`, close Attempts whose PRs merged or
  whose next action says Done (a PR the handoff only mentions in prose, such as a
  dependency, never closes an Attempt), and keep, close, or abandon stale Attempts.
  `gh` is optional: without it the board still lists Attempts.
- **`closed` lifecycle state with outcome `shipped`** — `dirf attempt close <id>
  --outcome shipped` records shipped work with its merged PRs and commits in
  `closure`, without phase evidence or gate records. Portfolio and project
  status count it as finished work, distinct from `done` and `abandoned`.
- **Unfinished-work notice** — `dirf build`, `dirf plan`, and `dirf create`
  print the top five open Attempts and passing-but-unmerged PRs on stderr with
  a `dirf board` / `dirf cleanup` hint before they continue.
- **DIRF reaches subagents and resists silent skips.** `dirf state active --hook`
  takes `--event SessionStart|SubagentStart`, and `dirf host setup` now also
  merges a `SubagentStart` hook, because subagents never receive SessionStart.
  In a configured checkout the hook envelope starts with a `Required:`
  directive; unconfigured folders get none. `dirf host setup --guard` adds an
  opt-in PreToolUse edit guard (`dirf state guard --hook`) that denies
  Edit/Write in a configured checkout that no attempt owns and fails open on
  bad input.
- **Worktree janitor** — `dirf worktree janitor` reports the worktrees of a
  project that are safe to clean, whichever tool created them. It labels each
  worktree with its owner tool from the path (T3 Code, Codex, Claude, Archon,
  repo-local, sibling). A worktree idle for 1 day can lose `node_modules`. A
  worktree idle for 3 days is removable only when it is clean, its commits are
  on a remote, and its ignored files are copies of the main checkout's. A dirty
  worktree, unpushed commits, or a live attempt always block removal. The
  command also lists folders in a worktree root that git does not list. It is a
  dry run by default; `--apply` carries out the plan and keeps every branch.
  `--shed-days`, `--remove-days`, `--no-sizes` and `--json` adjust the run.
- **Worktree recycle bin** — `dirf worktree janitor --apply` moves a removable
  worktree into a `.dirf-trash` folder beside its old location instead of
  deleting it. The move uses `git worktree move`, so git keeps the worktree's
  index, its reflog and the commits only that reflog holds. Each move writes a
  receipt: the commit, the remote ref that holds it, whether the default branch
  contains it, and the checks made after the move. `dirf worktree bin` lists
  the bin and `dirf worktree restore <id>` moves a worktree back unchanged.
  `dirf worktree purge` deletes entries older than 14 days with
  `git worktree remove`, and only while a branch or remote still holds their
  commit. Receipts and a journal of every change are kept after a purge.
  `--apply --only remove|shed|orphans|branches` runs one step.
- **Branch sweep** — `dirf worktree janitor` also reports local branches. A
  branch is removable only when the remote's default branch holds its work:
  either the branch is merged, or its remote branch is gone and the default
  branch holds the same change as one squashed commit. A branch that was never
  pushed, has unpushed commits, is checked out in a worktree, or is `main` or
  `master` is always kept, and the report gives the reason. `--apply` renames a
  removable branch to `dirf-trash/<id>`, which keeps its reflog and its
  upstream setting; `dirf worktree restore <id>` renames it back. Purge deletes
  it only while the default branch still holds its work. Remote branches are
  never touched. `--no-branches` leaves branches out of the report.
- **Pull request lifecycle playbooks** — four playbooks cover the work around a
  pull request that the Review Ladder does not: `pr-watch` (watch checks and
  review bots, fix the real findings, stop when ready), `pr-modernize` (bring an
  old pull request up to date and choose modernize, rework, or close),
  `pr-takeover` (finish another author's work and keep the credit), and
  `pr-unattended` ("full stop" takes a change to a ready pull request with
  nobody watching; "full send" also merges when the project allows it). They
  adapt the MIT-licensed [tstack](https://github.com/t3dotgg/tstack) skills.
- **Skills that carry the rules** — a built task receives skill files, not
  playbook prose, so each playbook binds a bundled skill: `pr-watching`,
  `pr-modernization`, `work-takeover`, and `unattended-delivery`.
- **`pr-communication` skill** — problem-first pull request titles and
  descriptions, a model and harness line, and a note on agent-written comments
  that names the model.
- **Pre-existing findings** — a review finding can set `origin: "pre_existing"`
  with `base_evidence` that proves the defect exists at the base commit. A
  pre-existing P2 or P3 finding goes to `follow_up_findings`. It does not start
  a fix, use a review round, or block `dirf review ready`. A pre-existing P0 or
  P1 finding still blocks. `dirf review loop` uses the same rule.
- **New agent for a new approach** — when `dirf review trigger` returns
  `reconsider_approach`, the request has a `new_agent` field. A new agent makes
  that fix with only the fix request and the earlier reviews as input, not the
  session of the earlier fixer. `dirf review loop` sets `DIRF_REVIEW_NEW_AGENT=1`
  for the fixer command in that case.
- **Decisions in `record-progress`** — `--decision "TEXT"`, which you can repeat
  (MCP: `decisions`), adds a settled decision to Decisions and assumptions in
  the task handoff. The project handoff names the task handoff file instead of
  copying the decisions.

### Changed
- **Smaller attempts** — attempts of one project link one saved copy of the
  policy under `shared/policy/<digest>/`. The startup prompt is no longer a
  separate `kickoff.md`. It stays in the HTML view with its Copy button, and
  `dirf render <attempt> --kickoff` prints it. The HTML view itself does not
  change. Ten sample tasks take 30% less space.
- **Policy topics** — the workflow policy is now a core of about 8.7 KB plus
  topics in `policy/`: pull requests, writing, delegation, findings, models,
  interface, planning, and compaction. `policy.md` says when to read each one,
  and the attempt README names the topics that the task needs. A bug fix reads
  about a third less before its first edit. See ADR 0008.
- **`dirf review ready` checks file coverage** — for an open PR, readiness now
  compares the review walkthrough with Git's list of changed files
  (`git diff --name-only <base>...<head>`). It refuses a review that leaves a
  changed file out and names up to five of the files. `dirf board` and
  `dirf cleanup --apply` apply the same rule, so cleanup does not merge a PR
  that `dirf review ready` refuses. At apply time cleanup also verifies the
  review's base against the PR's merge base and refuses when Git cannot
  compute it, so a review rewritten at the same head with a narrower base
  cannot merge. Both sides of the comparison share one normalization, so a
  walkthrough entry can also name a file whose POSIX name contains a literal
  backslash by its raw Git spelling. When two changed files differ only by
  separator spelling (`src/a.js` and `src\a.js` are two files on a POSIX
  checkout), normalization cannot tell them apart, and the commands refuse
  instead of letting one walkthrough entry cover both. The review workflow
  already required every
  changed file in the walkthrough; no command checked it. A merged PR keeps its
  historical proof, and the review file format is unchanged.
- **Model attribution** — the workflow policy no longer forbids AI attribution.
  Pull request descriptions and agent-written comments name the model and
  harness, because several agents can work on one pull request. Commit messages
  and code stay without attribution, and project instructions that forbid it win.
- **Mostly-STE style (experiment)** — focused output rules and the workflow
  policy no longer set hard ASD-STE100 limits (20/25-word sentences, one
  instruction per sentence, six-sentence paragraphs, five-item lists). They now
  ask for prose mostly in ASD-STE100 style, with flowing paragraphs where ideas
  connect. `dirf ste check` findings are advisory. Reason: Anthropic's
  "Prompting Claude Fable 5.2" guide says hard style limits make that model's
  prose choppy.
- **Review Ladder** — the workflow policy and the `pr-review` playbook now
  limit a PR review to five agents: one reviewer, two more reviewers on the same
  commit, one code-cleaner, and one reviewer of the fix. Then a person decides.
  The playbook no longer tells agents to repeat until clear. A child agent does
  not start agents. The policy no longer tells every agent to run
  `dirf skills materialize`; the command stays available on request.
- **Review Ladder check gate** — before the first reviewer and before the
  reviewer of the fix, the task's required checks run as commands. If one
  fails, no reviewer starts; the check output goes to the commit's author.

### Fixed
- **`dirf host setup` installs the skill where your host reads it** — without
  `--skill-dir`, the skill always went to `~/.zcode/skills`, even on a machine
  without ZCode. It now goes to each host that exists: `~/.claude/skills`,
  `~/.zcode/skills`, and `~/.agents/skills` for Codex or when none exists.
- **A finished plan can be completed** — `dirf attempt complete` refused any
  attempt whose soft checks had no recorded run, although soft checks are only
  tracked. So a Grill With Docs plan could not be marked complete without an
  unrelated command run at each stage. Soft checks no longer block completion or
  mark the attempt `unaudited`; `--strict` still asks for them. Instead,
  `pr-unattended` now needs a `review.json` with a PASS verdict before its
  readiness stage ends. Attempts saved before this change keep the gates they
  were saved with, so for them the accept at the last stage is the only check.
- **Completion says what is wrong** — completion now refuses a decision that was
  denied after its stage was crossed. When typed `--evidence` crosses a verify
  gate, the command warns at once. The completion error says when `--run` or
  dropping `--strict` is enough, and names `dirf attempt close` for work that
  shipped.
- **Handing a task to the next agent** — `dirf build`, `plan`, and `create` print the command that
  starts the attempt, and an idle `dirf state active` lists attempts that are
  saved but not started. For a started task it prints the workflow and handoff
  paths, and says when the last stage is accepted. It explains a missing
  requirement mapping in words instead of a warning code. The attempt README
  lists the commands that keep the record current, and says to skip questions
  that the handoff already answers. `attempt advance` prints the new stage.
  `record-progress` without `--phase` records the stage the task is at, which
  completion compares.
- **No git error for a project without a remote** — `dirf build` no longer
  prints `No such remote 'origin'`.
- **Windows line endings** — a copy of DIRF that Git checked out with CRLF line
  endings, the default of Git for Windows, could not build, plan, or route a
  task: the last field of each playbook was lost. `dirf validate` refused the
  agent files too. Playbooks and agents now read the same with both.
- **`--open` on Windows** — `dirf build`, `dirf plan`, and `dirf render` with
  `--open` stopped with a stack trace, because `start` is a shell command and not
  a program. They now use the Windows file handler. The page also opens when its
  path has a space, `#`, `%`, or `&`. When the system cannot start a program
  for the page, DIRF prints its path and the command still succeeds.
- **Grill With Docs starts every time** — DIRF reads skill dependencies
  written as a direct Skill tool call (`Call the Skill tool twice, for
  "grilling" and "domain-modeling"`), as current releases of Matt Pocock's
  skills do, not only as backticked commands. When no description names the
  capability, the engine is the one reference that declares no capability of
  its own; two such references still stop with a gap. With no skills installed,
  the request keeps its checkpoint and its documentation step from the bundled
  skills, or stops when a profile excludes one of them. "Grill me with docs"
  now selects it too. "Do not implement" no longer removes the skills that a
  skill named `implement` refers to.
- **Credit** — LICENSE and README credit Matt Pocock for the skills that
  `grill-with-docs`, `domain-modeling`, `code-review`, `handoff`, `research`,
  `to-spec`, `to-tickets`, and `wait-what` adapt.
- **Partial reviews in `dirf review loop`** — a review with no blocking finding
  qualifies only when it is a full review with complete evidence. When no review
  of the three has a blocking finding but fewer than two qualify, the loop stops
  with outcome `partial`, starts no fixer, and reports what each partial review
  could not verify.
- **`dirf learn` YouTube captions** — the yt-dlp fallback now asks for the
  original caption track (`en-orig`) before the translated one (`en`), which
  YouTube rate-limits with HTTP 429. When yt-dlp fails, the error now names its
  real cause instead of asking to install yt-dlp.

### Added
- **`dirf review loop`** — runs the Review Ladder once for a PR checkout with
  a reviewer command, a fixer command, and an optional check command, then
  reports once. Every review goes through the review ledger. A failed check
  starts no reviewer. The command makes at most one fix and never pushes or
  merges.
- **`dirf state link`** — joins this machine's checkout to a project in a
  shared store when its absolute path differs, such as Windows and Linux.
- **`dirf skills materialize`** — copies the skills bound to an attempt, plus any
  named with `--include`, into a checkout's host skill folder so spawned agents
  can use them. It never overwrites a skill and keeps the checkout clean.
  `dirf skills clean` removes only those copies.
- **Review round countdown** — DIRF counts review rounds per PR in its store:
  five reviews and four fixes by default. `dirf review trigger` returns
  `reconsider_approach` at round 3, which now requires `target.approach_change`
  on the next commit, and `stop_for_person` at the limit. `reconsider_approach`
  no longer means stop. `dirf review ready` requires a clean ledger entry on an
  open PR. `dirf review reset-rounds` restarts the count after a person decides.

### Changed
- **Leaner host `dirf` skill startup** — session start now ends at
  `dirf state active`; `state which`, handoffs, and `resume` are reserved for
  diagnosis, recovery, or claiming a named planned attempt. The skill text
  passes `dirf ste check`.

## [0.32.0] - 2026-11-07

### Added
- **Weight- and provider-aware model assignment** — `skill_flow` steps accept
  an `effort` weight (`light`, `standard`, `heavy`; default `standard`), and
  host model-catalog entries accept an optional `provider` (`anthropic`,
  `openai`, `z.ai`, …). `heavy` steps match the strongest declared cost tier
  first, falling back down the tiers when uncovered; every other effort keeps
  the lowest sufficient tier. Advice stays advisory-only: DIRF never
  discovers providers, invokes a model, or queries pricing.
- `--providers LIST` on `build`, `plan`, `create`, and `flow` restricts the
  advisory picks to the declared provider set (requires `--models FILE`).
  Capabilities the set cannot cover fall back outside it, and the advice
  rationale says so.
- `scripts/bootstrap-laptop.js`, a zero-dependency script that points a
  laptop's `DIRF_HOME` at a shared network store, registers the DIRF MCP
  server in Claude Code, and records the fleet orchestrator token.
  `docs/integration.md` documents the shared-store-across-laptops contract.
- `dirf status --json` reports attempt counts, the latest-created and
  most-recently-updated attempts, branch, changed paths and upstream
  divergence.
- Read-only `dirf state summary`, opt-in `resume --summary --json` and the MCP
  `dirf_read_summary` tool give bounded current-state views. Requirement
  updates to evidence are validated and persisted through the progress lock.
- Offline experiments: `experiments/erosion-deltas` measures per-file churn
  across recent commits, and a JEV shadow gate advisor gives advice only and
  never changes attempt state or gate enforcement.
- **ASD-STE100 checker.** `dirf ste check <file-or-dir>` checks prose against
  the STE writing rules that a program can test: sentence length, paragraph
  length, passive voice, and one instruction in each step. An optional
  `--words FILE` list adds an approved-word check. DIRF does not include the
  STE dictionary. The workflow policy's existing ASD-STE100 rules now tell
  agents to run the check. A new `ste100` skill applies the rules, and the
  documentation playbook adds a `controlled language` step for it. `unslop`
  now uses the STE sentence limits instead of varying sentence length.
- **Reverse-engineering routing** — the registry now references
  `reverse-engineer-anything` (REA), so jobs that depend on shipped binaries,
  packages, firmware, network captures, or live runtime evidence route to it
  when it is installed on the host, instead of falling through to ordinary
  source-repository analysis.

### Changed
- Bundled `research`, `root-cause-debugging`, and `handoff` skills absorbed
  REA's evidence disciplines: separate observations from inferences and
  unknowns in an evidence ledger, diagnose a blocked action before changing
  configuration (distinct blockers have distinct remedies, and an identical
  failing action is never retried without changed input), and carry the
  open-question ledger (answered / partially answered / unresolved) through
  handoffs so successors never inherit unfinished work marked complete.
- Model-advice recommendation labels show the provider when the catalog
  declares one. `validate.js` checks the `effort` and `provider` fields.
- Typecheck now covers `experiments/`.

### Fixed
- Explicit skill requests activate through concrete bindings. Ordinary task
  words and name suffixes no longer invoke unrelated skills, and multiline
  skill descriptions are preserved.
- A task's pre-merge next step is cleared once its reviewed commit has landed
  on the default branch.
- Concurrent CLI attempt commands no longer race on the registry `last_seen`
  write before taking the project lock.

## [0.31.2] - 2026-10-06

### Fixed
- A finished task can use its current task handoff without changing a shared
  summary owned by another task. Identity, phase, decision, and proof checks
  remain enforced.
- A checkpoint that advances the phase remains fresh for completion.
- Brief resume checks current guidance without reading unrelated handoffs
  when the task has no shared work reference.

### Changed
- Resume shows the task, stage, handoff paths, and next action. Use `--full`
  for the detailed view. JSON output keeps its existing form.
- Checkout claims check Git membership without checking every worktree's
  status and history. Repeated revision comparisons are reused within each call.
- In a local Windows test with 11 worktrees and 102 tasks, median resume time
  fell from 3.01 seconds to 1.19 seconds across five runs per version.
  Git calls fell from 38 to 11. The test used a minimal workflow without
  generated-workflow rendering. These timings apply to that test setup.
- Output guidance uses ASD-STE100 Issue 9 writing rules. This guidance does
  not certify full compliance. Partial-save messages now say when task progress
  was saved, and the [Windows command guide](docs/windows-commands.md) includes
  tested examples.

## [0.31.1] - 2026-10-01

### Added
- An offline experiment compares one shorter startup paragraph with real DIRF
  instruction packs. Six fixtures retain complete original and candidate text,
  SHA-256 hashes, exact task constraints, and UTF-8 byte counts.
- Negative controls reject changed objectives, restrictions, approvals, commands,
  phase order, and execution-receipt requirements. Unknown or ambiguous layouts
  remain unchanged and earn no size benefit.

The measured saving is 696 bytes: 3.14% across fixture READMEs and 0.58% across
complete instruction packs. This does not prove better routing, model
understanding, execution outcomes, token savings, or lower costs. The experiment
is not enabled in the CLI or renderer; production defaults and dependencies are
unchanged. See `docs/experiments/assignment-size.md` for reproduction and limits.

## [0.31.0] - 2026-09-29

### Added
- **MCP trace experiment.** A dependency-free injectable trace sink records
  correlated request and tool spans. Request content and request-derived
  identifiers are excluded. Tests exercise a real MCP process and verify that
  synchronous and asynchronous sink failures preserve tool responses and
  handoff bytes. No production sink or telemetry exporter is enabled.
- **Deterministic gate enforcement.** `dirf attempt advance --run "CMD"` makes
  the CLI execute the command itself and record the exit code and an output
  digest; verify gates open on that captured fact, not on typed evidence
  claims. Playbooks can declare built-in `check` gates (executed inside DIRF,
  no shell) — the pr-review playbook now gates its review-artifact phase on a
  `review-json` validation and its final phase on a user-owned decision.
  Completing a gated attempt additionally requires the canonical handoff to be
  at least as fresh as the last phase write, and `record-progress` accepts only
  the current phase or its immediate successor. Attempts whose gates lack
  captured verification project as `unaudited`.
- **Every shipped playbook ends in a user-owned decision gate.** All 23
  playbooks (and their conditional and non-interview contract variants) now
  declare a decision gate on their final phase, so no DIRF-governed attempt
  completes without a recorded human accept.
- **Gate records carry the recorder identity.** Decision gate records now
  capture `recorded_by` — the agent harness and session that executed the
  command — kept separate from `by`, the human the decision belongs to.
  Resolution is explicit-over-detected: `DIRF_HARNESS` / `DIRF_SESSION_ID` /
  `DIRF_MODEL` win, then known session-scoped harness env markers
  (`CODEX_THREAD_ID`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CURSOR_AGENT`,
  `CURSOR_TRACE_ID`; `ANTHROPIC_MODEL` fills in the model when exported),
  then the dot-folder scan (project and global: `.claude`, `.codex`,
  `.cursor`, `.zcode`, `.opencode` — `.agents` is a shared convention, not a
  harness). When a session or model resolves but no harness does, the harness
  is recorded as `unknown`. `dirf setup` prints what it detected.

### Fixed
- **`unaudited` now actually appears on the CLI surface.** Public attempt
  views (`dirf list --json`, attempt JSON) passed an attempt object where an
  id/name was expected, so the audit derivation threw on every attempt and
  every gated attempt projected as audited with a bogus `gate_error`.
  `attemptAudit` now accepts an attempt object or an id/name.
- **The `review-json` gate enforces the real review artifact schema.** The
  built-in check demanded a stored verdict in a homemade shape that the
  playbook's own validation (`dirf review ready review.json`) rejects — no
  artifact could satisfy both. The check now reuses `validateReview`/
  `deriveVerdict` from the review-report script; the verdict is derived, so
  closed/open findings follow the schema's own rule instead of a hand-rolled
  disposition list.
- **A rejected `record-progress` no longer writes first.** The lifecycle
  adjacency/gate decision now runs before any handoff write or update-number
  consumption, so a rejected checkpoint leaves no progress section and no
  consumed sequence number to duplicate on retry.
- `dirf attempt advance --auto --run` rejects the combination before
  auto-advance mutates state, and the completion error for gates crossed only
  with typed evidence now says the attempt must be abandoned and restarted
  (no command can re-capture the evidence).

## [0.30.0] — 2026-09-12

### Added
- **Review evidence ledger:** code-review findings and PR review readiness are
  recorded in a hash-linked, tamper-evident ledger; review handoffs stay behind
  verification, and the ledger triggers after PR fixes are applied.
- **Live work registry:** a project-level registry of live PRs with verified
  review evidence drives merge readiness instead of per-checkout guesses.
- **Verify gates bind implementation evidence:** advancing past a verify gate
  records the exact implementation evidence that justified the crossing.
- **`dirf doctor`:** environment health diagnostics in one command.
- **Read-only audit playbook:** repository audits that cannot modify state.
- **CI:** GitHub Actions validates every push with the release check suite.
- **Agent-facing discovery bootstrap.** `dirf setup` appends a marker-guarded
  block to the host's `AGENTS.md` and context file pointing a fresh agent at
  `dirf state active` and the canonical store path (append-only; existing
  content is never rewritten).
- **One-time host bootstrap (`dirf host`).** `dirf host setup` installs a
  SessionStart hook (`dirf state active --hook`) by idempotently merging it
  into a settings file (backup at `<settings>.dirf-bak`), and installs a
  machine-wide `dirf` skill (default `~/.zcode/skills/dirf/SKILL.md`) that
  teaches any agent the session-start bootstrap. `dirf host hook-snippet`
  prints the hook JSON only.
- **Minimal execution rules in every workflow:** generated instruction sets
  now carry a fixed, distilled version of the ponytail reuse ladder (reuse
  what exists, standard library before new dependencies, smallest correct
  change, delete before you add). Applies on every host regardless of
  installed skills; the `ponytail` skill remains the full method where
  installed. See ADR 0007.

### Fixed
- PR review readiness fails closed: graded review convergence is enforced,
  stale merge readiness is prevented, merged-base refs are verified exactly,
  and progress locks release without deleting successor ownership.
- Incomplete skill packages fail closed instead of half-routing.
- Public HTTPS intake rejects mapped loopback/private addresses and special-use
  networks, pins connections to validated DNS answers, and keeps one timeout
  through redirects and response-body consumption.
- Publication screening covers extensionless text, private environment and host
  configuration paths, and common credential patterns. Package checks inspect
  the actual npm dry-run manifest.
- Worktree cleanup instructions consistently require approval for archive
  status changes, filesystem moves, and removal.

### Changed
- PR review updates report in plain English: how many confirmed issues remain,
  what checks passed, and whether another review is running.
- `dirf state which` also prints the canonical handoff path alongside the
  slug and store path.
- The README is a getting-started guide; detailed commands and integration
  instructions live under `docs/`. CI and development-install requirements
  now match the repository.
- Skill headings and descriptions use clearer language while public IDs remain
  unchanged.
- Release checks include JavaScript syntax and package checks. Public HTTPS
  intake, publication screening, and check scripts opt into type checking;
  Node type definitions are development-only dependencies.

### Removed
- Retired the standalone `pr-review` launcher and legacy review-cycle guides,
  scripts, mock reports, and posting helpers. Use the `pr-review` playbook and
  `code-review` skill instead.
- Removed project-specific cast and pose-review workflows from the reusable kit.
- Consolidated root integration guides and `setup-integration.sh` into
  `docs/integration.md`. Existing user-owned aliases and updater scripts are
  not modified automatically.

## [0.29.0] — 2026-08-30

### Added
- **Human-controlled plan interviews:** explicit Grill Me and Grill With Docs
  requests now use the installed interview workflow while remaining under the
  user's control.
- **Diagnostic model advice:** `--models FILE` lets a host provide model names,
  capabilities, and cost tiers. DIRF records the cheapest declared match for
  work known before execution, or states that no match is available.
- **Per-phase ownership:** generated workflows give each phase one owner, one
  expected result, and one verification check in both Markdown and HTML.

### Changed
- A request that combines an interview with a review or implementation keeps
  both tasks and runs them in the order the user stated.
- Continuation questions now appear at the transition where they are needed,
  and generated plans are validated before they are written to attempt state.

### Fixed
- Plain-English exclusions such as “no interview,” “without interviewing me,”
  and “do not ask more questions” now produce a complete non-interview plan
  instead of leaving interview phases, gates, or questions behind.
- Positive requests such as “do not leave questions unanswered” keep the
  interview, while negated review and implementation work stays excluded.
- DIRF stops before creating an attempt when a requested interview workflow is
  missing or cannot be run by the agent.

## [0.28.1] — 2026-08-27

### Fixed
- Generated workflows now keep small machine-local pointers to selected skills
  instead of copying skill folders into each attempt. Portable workflow data
  contains only the skill name and provider.
- `dirf resume` checks saved skill locations first, rescans only when a skill is
  missing or moved, resolves repository skills in the active worktree, and
  stops safely when a required skill is unavailable.
- Resume verifies checkout ownership before changing shared attempt state.

## [0.28.0] — 2026-08-22

### Added
- **Checkout responsibility hook** — `dirf state active` reports whether DIRF
  is idle, already governing the current worktree, or has conflicting claims;
  `--hook` emits a bounded `SessionStart` context envelope.
- **Scoped capability profiles** — `build`, `plan`, `create`, `flow`, and
  `learn` accept `--profile FILE` with an exact skill-name allowlist. Missing
  names remain visible as capability gaps; the full skills scan is unchanged.
- **Human-facing workflow helpers** — Unslop removes filler without changing
  meaning, and the user-invoked Wait-What fallback restores missing context
  when an explanation does not land.

### Changed
- `dirf resume` now claims the current worktree and refuses to create a second
  active owner there. Session guidance uses this bounded state instead of
  loading the full handoff and attempt portfolio unconditionally.
- A connected agent now carries `dirf learn` through read-only analysis in the
  same turn and stops at the decision gate. The printed resume command is for
  later recovery.
- Skill discovery honors human-only invocation metadata from Claude and Codex.
- Documentation workflows and authoring guidance use a final plain-language
  prose pass while preserving commands, evidence, and machine-readable text.

### Fixed
- Task Routing matches keywords and phrases at word boundaries, so `bundle`
  still matches `bundles` but no longer misroutes tasks that say `bundled`.
- Verify and soft gates with a declared verification command reject evidence
  recorded for a different command.

## [0.27.0] — 2026-08-19

### Added
- **`dirf learn`** — ingest one explicitly supplied source (pasted text, local
  file, web page, or YouTube captions) as provenance-bound reference material,
  compare it with the live repository, and record an evidence-backed
  recommendation behind an explicit decision gate; at most one reversible
  experiment after acceptance. URL intake is bounded by HTTPS/public-host
  checks, per-redirect re-validation, redirect limits, timeouts, content-type
  and byte-size caps, with optional `yt-dlp` used only when already installed.
  Non-TTY stdin fails closed after 15s instead of hanging; the document
  normalizer is lazy-loaded so only `--file` intake needs the skill folder.
- **Project playbook directory** — `dirf build|plan|create --playbooks <dir>`
  lets one explicitly supplied directory of playbooks participate in routing,
  alongside the bundled set, with provenance (`playbook_source` bundled or
  project plus the resolved path) recorded on every routed result and in the
  generated workflow. Same-name collisions fail closed naming both sources;
  no auto-discovery; loading parses inert metadata and Markdown only.
- **Lesson artifacts** — `lesson` joins the supported artifact vocabulary, so
  a learning loop's retained outcome (adopt / adapt / experiment / reject /
  defer / no_change) is recorded, accepted, and SHA-256-bound exactly like
  intake, recommendation, and experiment evidence. A justified no-change
  result is now provable learning.
- **Captured workspace tooling** — the PR review cycle package
  (`workflows/pr-review-cycle`: pr-review CLI, fixed-point gate, GitHub
  integration, setup scripts and guides), integration guides and setup
  script, the DIRF YouTube launch strategy and episode-01 production assets,
  and research/QA notes now ship in the repository for triage.
- **Publication boundary gate** — deterministic check (`npm run check:publication`,
  wired into `dirf validate`) keeping private project context, workstation
  identity, retired branding, canonical state, and planning artifacts out of
  the publishable tree; public documentation standardized on the DIRF identity
  while keeping the `amf-dirf` package name as a compatibility surface.

## [0.26.1] — 2026-08-08

### Changed
- **PR description contract** (workflow policy): pull requests created during
  a workflow carry a description — what changed, why, and how it was verified.
  Never a title-only PR.

### Fixed
- Progress locks carry PID/token ownership, never evict a live owner, and only
  release the lock acquired by the current process. Concurrent CLI/MCP progress
  resolution no longer rewrites the global registry before serialization;
  portfolio freshness is derived from the canonical handoff timestamp instead.
- Reused attempt names are rejected as ambiguous, a missing canonical handoff
  starts independently from attempt-scoped content, and the user/agent guides
  document explicit attempt targeting.

## [0.26.0] — 2026-08-08

### Added
- **Workflow gates.** Playbooks declare `config.workflow.gates` (`verify` /
  `decision` / `soft`). `dirf attempt advance` enforces them — verify gates
  need recorded evidence, decision gates need an accepted record (deny
  requires a comment), `--strict` promotes soft gates; `advance --auto`
  crosses covered phases and stops at gates; `block --wait input|blocker`;
  `resume` reconciles pending gates and replays recorded evidence.
- **Skill-ecosystem awareness.** Discovery indexes invocation class
  (`disable-model-invocation`), progressive-disclosure files, backticked
  `/skill` references, and body size. `skills scan` gained an invocation
  summary, a reference graph (referenced-but-absent resolved), spec-level
  quality warnings, and a token budget with the ~32–36 routing ceiling.
  **User-invoked skills are excluded from autonomous routing** (their
  descriptions are human-facing by design; fallback when every candidate is
  user-invoked).
- **Policy clauses** embedded in every instruction set: Verification
  Contract, Decision Ownership, Handoff-Before-Switch.
- **`docs/writing-great-playbooks.md`** — authoring guidance for playbooks
  and agents.
- **Research-informed routing and handoff improvements**; the `research`
  playbook now requires typed-source tracing and decision restatement.
- **Bundled-skill lint in `dirf validate`** — dogfoods the authoring
  guidance on the kit itself.

### Changed
- **`dirf state which` reports the current branch** (or `(detached HEAD)`) —
  closes the 0.25.0 known limitation.
- **README onboarding is now written for first-time users**: what DIRF is, how
  it helps, what it is not, installation, host-agnostic routing, and the small
  additive footprint it places in an existing project.

### Fixed
- `record-progress` now requires an explicit target when multiple attempts
  exist, preserves canonical precedence, serializes mirrored writes, and keeps
  lifecycle updates attached to the selected attempt. Plain `resume` surfaces
  the canonical project handoff before scoped attempt context.
- CLI and MCP project references now resolve through the same `state.js` core,
  and the README lists the complete MCP tool surface.
- **Canonical store paths now reject traversal segments**, CLI and MCP slug
  lookups require registered projects, and explicit observation targets must
  resolve to a real attempt.
- **Observation entries are single-line records**, preventing embedded newlines
  from forging additional numbered entries.
- **Release version drift** between `package.json`, `package-lock.json`, and the
  MCP handshake is removed; the MCP server now reads the package version.
- Review-gate tests locate Git for Windows' bundled shell instead of assuming
  `sh` is globally available.
- The smoke runner keeps the repository root as its working directory while
  limiting test discovery to `tests/`, so CLI paths resolve consistently.
- Non-Git project probes no longer leak Git's fatal diagnostics before DIRF's
  own clean setup guidance.
- `advance --auto --evidence` silently dropped the evidence flag (now
  recorded for the first leaving phase).
- Attempt projections were O(N²) reads per list (now one workflow read per
  attempt).
- `body_lines`/`body_chars` measured the full file including frontmatter
  (now body-only); a co-located `README.md` was listed as a disclosure next
  to `SKILL.md` (now excluded).

## [0.25.0] — 2026-07-27

First tagged release. DIRF is a zero-runtime-dependency Node kit that turns a
task description into a lean, token-cheap instruction set for AI coding
agents, with agents/skills mapped to the host repo's actual installed set.

This release ships the **canonical-state** architecture — DIRF coordination
state (config, attempts, the handoff) now lives in a central store keyed by
`git rev-parse --git-common-dir`, so every worktree of a repo resolves to one
store entry and state can no longer drift between checkouts.

### Added — Canonical state (central store)
- **Central store** at `~/.dirf/projects/<slug>/` holding config, attempts, and
  the canonical project handoff. Slug derived from `git rev-parse
  --git-common-dir`, deterministically normalized (case-folded, forward-slash,
  symlink-resolved) so path/separator/case variants of the same repo collapse
  to one entry. Atomic writes (temp + rename) for crash-safety under concurrent
  agents. (`src/state.js`)
- **`dirf state` command group**: `which`, `list`, `register`, `read-handoff`,
  `write-handoff`, `list-attempts`, `get-attempt`, `import-handoff`,
  `migrate-cleanup`. (`src/cli.js`)
- **`dirf notice` — non-derailing side observations.** A channel for anything
  noticed mid-attempt that is NOT the current task (a side bug, a doc
  staleness, a "fix later"). Append-only per-attempt `OBSERVATIONS.md`,
  promotable to project-level so an entry survives across sessions. Prevents
  the "narrated drift" pattern where side observations pollute the status
  handoff. (`src/state.js`, `src/cli.js`, `policies/workflow-policy.md`)
- **Optional MCP server** (`src/mcp.js`) — hand-rolled stdio JSON-RPC, no SDK.
  Exposes `dirf_resolve_project`, `dirf_list_projects`, `dirf_read_handoff`,
  `dirf_write_handoff`, `dirf_list_attempts`, `dirf_get_attempt` as tools over
  the same `state.js` core as the CLI. Verified byte-identical output.
- **Plain-language command aliases**: `dirf where am i`, `show me the handoff`,
  `start work on "<task>"`, `save the handoff --file F`, etc. Sugar over the
  canonical commands; both forms always work.
- **Agent guide** (`docs/AGENT_GUIDE.md`) — agent-facing usage: always go
  through `dirf state`, never read `.dirf/` directly; the orient → build →
  execute → write-handoff session lifecycle; worktree resolution; conflict
  handling; anti-patterns.
- **Compaction policy** (verbatim-line selection) and **per-step output
  contracts** on skill_flow steps, both rendered into generated workflows.
- **`dirf status`** and **`dirf plan`** lifecycle commands (from merged remote
  work).
- **TypeScript Stage 0 scaffolding**: `typescript` devDep, `tsconfig.json`
  (strict, nodenext, allowJs during staged migration, noEmit — Node 22 strips
  types at runtime), `npm run typecheck`. No code converted yet; foundation
  for the staged JS→TS conversion.

### Changed
- **Config moved from per-target `.dirf/config.json` to the central store**;
  schema bumped to v2 (drops `attempt_root`, adds `slug`). `dirf setup`
  migrates a legacy `.dirf/` into the store (config upgrade + attempts + handoff
  move) in one step.
- **Engines requirement bumped: Node ≥18.17 → ≥22** (for native TypeScript
  type stripping during the staged conversion).
- **Worktree-advisory prose** in `renderer.js`, `workflow-policy.md`, and
  `README.md` updated to reflect the central-store model.
- `.gitignore` hardened: `.dirf/`, `.dirf.migrating.*/`, `.zcode/` now ignored
  at repo root (previously only `.dirf/attempts/`).

### Fixed
- **Worktree drift**: the motivating bug. A git worktree read a stale
  per-checkout `HANDOFF.md` because `.dirf/` was untracked and per-checkout.
  Resolved structurally — identity via `git-common-dir` collapses all
  worktrees of a repo to one store entry, so there is no local state to drift.
- **Cross-volume migration (EXDEV)**: `renameSync` across drives (e.g. project
  on `E:`, store on `C:`) threw `EXDEV`. Fixed via `moveAcrossVolumes`
  (copy-then-delete) for attempt-directory migration.
- **`dirf flow` / `dirf create` routing divergence**: `cmdFlow` passed `null`
  to `assembleTaskRouting` while `create`/`build` passed `projectRoot(args.path)`,
  so the same task routed differently. `cmdFlow` now resolves cwd the same way
  every other command does.
- **`dirf setup` now migrates legacy content** (was registering + writing config
  but leaving HANDOFF/attempts stranded, because the "already registered" guard
  in `migrateProject` made migration unreachable after setup registered).

### Known limitations (pre-1.0)
- **TypeScript conversion is mid-flight** (Stage 0 only). Source is still `.js`;
  types are scaffolded but not yet applied. The `buildPlan` signature (the
  class of bug that motivated the conversion) is still untyped.
- **`dirf flow`/`create` regression test is a contract guard, not a
  reproduction**: the routing divergence only manifests on a genuinely
  fact-heavy repo (real branch + many changes + planning state) and could not
  be reproduced in a synthetic fixture. The test locks in the "flow no-path
  agrees with flow --path" contract; the fix is provably correct by code
  inspection.
- **`dirf state which` does not report the git branch** — load-bearing for
  resuming work across sessions. Logged as a project observation.
- **MCP tools don't expose `dirf notice`** in this release (CLI only).
- **No `dirf state` delete/prune** — stale project entries (e.g. a deleted
  repo's) linger in the registry until manually edited.

### Merged remote work
This release incorporates four commits that landed on `origin/main` during
development: `#8` ui-ux acceptance matrix, `#9` focused workflow output,
`#10` `dirf status` command, `#11` `dirf plan` lifecycle. Reconciled with the
canonical-state work (combined `buildPlan` signatures, unioned parse flags,
merged playbook `skill_flow` as their stages + per-step output contracts).
