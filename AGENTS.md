# AGENTS.md — DIRF

DIRF (Do It Right First) is a Node.js workflow kit with no runtime dependencies.

> **Using DIRF against a project** — read
> [`docs/AGENT_GUIDE.md`](docs/AGENT_GUIDE.md) instead. This file is for agents
> **contributing to the DIRF repo itself.**

## What this is

A task description becomes a small Markdown workflow and an HTML view, using
the skills and agents available in the host project.

DIRF coordination state (config, attempts, the canonical handoff) lives in a
**central store** at `~/.dirf/projects/<slug>/`, keyed by
`git rev-parse --git-common-dir` so every worktree of a repo collapses to the
same store entry. Worktrees share the same store; continuation still requires checking task ownership and current evidence.

## Two governing principles

1. **Agnostic skill mapping.** Never hardcode skills. Scan the host repo's skill
   folders, index what's installed, resolve references. Referenced-but-absent =
   flagged "recommended, not installed" and is normally non-fatal. An explicitly
   requested human router is the exception: every model dependency it declares
   must resolve so DIRF never runs only part of that router's workflow.
2. **Lean output.** Smallest correct artifact first. A small
   always-loaded router + lazy-loaded detail one level deep. Unread files cost
   zero tokens. No monoliths, no prose padding.

## Quick start (developing DIRF)

```bash
node src/cli.js build demo "build a landing page"
node src/cli.js skills scan     # see installed skills + resolved refs
node src/cli.js validate        # validate registries + workflows
node --test                    # run the suite
```

## Where things live

- `src/state.js` — **the only module that reads/writes canonical state**
  (enforced by `npm run check:boundary`). Slug
  derivation, registry, handoff, attempts, migration, conflict
  contract. CLI + MCP are thin shells over this.
- `src/cli.js` — the entry point and command dispatcher.
- `src/project.js` — config validation + target-side scaffolding; `createAttempt`/
  `listAttempts`/`findAttempt` are thin delegates to `state.js`.
- `src/mcp.js` — optional stdio JSON-RPC MCP server over `state.js` (no SDK).
- `src/router.js`, `src/model-advice.js`, `src/skills.js`, `src/renderer.js`,
  `src/validate.js`, `src/paths.js` — routing, model advice, skill discovery,
  rendering, validation, and repository paths.
- `registry/` — agent and skill metadata plus the generated playbook compatibility export.
- `playbooks/*/README.md` — the authoritative playbook source.
- `agents/` — bundled default agent definitions, used only as fallbacks when the
  host has no matching installed agent (`discoverAgents` in `src/skills.js` casts
  roles installed-first).
- `policies/workflow-policy.md` — the core policy, linked from every generated
  instruction set. `policies/topics/` holds the rules that load on demand; each
  file states its trigger on a `Read when:` line (`src/policy.js`).
- `~/.dirf/projects/<slug>/` — the central store (per-user, not committed):
  `config.json`, `HANDOFF.md`, `attempts/<id>/`, and `shared/policy/<digest>/`,
  the policy that its attempts link.

## Conventions

- **Zero runtime dependencies.** The CLI uses Node.js built-ins. Contributors
  run `npm ci --ignore-scripts` for TypeScript and Node type definitions.
- One entry point: `src/cli.js`.
- `src/state.js` is the single source of truth in code for canonical state — CLI
  and MCP delegate to it, never duplicate logic ("one core, two shells").
- Markdown is source; HTML is a regenerable render (gitignored).
- Migration of legacy per-target `.dirf/` into the store is **non-destructive**
  (backup at `.dirf.migrating.<ts>/` first); a local `HANDOFF.md` newer than the
  store's is never silently overwritten.
- Run `npm run check:release` before committing. It includes validation,
  JavaScript syntax, incremental type checking, tests, smoke, and repository
  and package publication checks. Type checking currently covers modules with
  `@ts-check`; it does not certify the entire JavaScript codebase.
- Authoring guidance for playbooks and agents (descriptions as routing hints,
  checkable completion criteria, progressive disclosure):
  `docs/writing-great-playbooks.md`.

## Current architecture

- `docs/design/central-state.md`
- `docs/adr/0001-external-dirf-flow-board.md`
- `docs/writing-great-playbooks.md`

<!-- dirf:bootstrap -->
## DIRF — coordination bootstrap

- Start every session with `dirf state active` and follow what it reports: reuse an active attempt, build new work only when idle, stop and ask on conflict.
- Canonical state lives outside this repo at `~/.dirf/projects/<slug>` — resolve the exact path with `dirf state which`. Never read or write `.dirf/` directly — it is legacy/inert.
- Resume with `dirf resume <name-or-id>`; read the project handoff with `dirf show me the handoff`.
