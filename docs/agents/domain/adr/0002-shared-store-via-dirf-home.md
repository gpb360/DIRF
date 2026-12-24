# ADR-0002: Cross-machine state sharing via a DIRF_HOME shared store

Status: accepted, 2026-12-19
Decided in: attempt `20261219T100423722Z-dirf-home-latitude-test` (grill-with-docs interview)

## Decision

When a project is opened on a second machine (fleet laptop, cloud session), it
joins **one shared attempt ledger**: every machine points `DIRF_HOME` at the
same state directory (network share reachable over the tailnet), and a machine
whose clone path derives a different slug joins the project with
`dirf state link --slug S`. One attempt has one owning machine at a time.

## Context

The central-state design lists "No multi-user / sync" as an explicit non-goal,
and nothing about this decision changes that: state still never rides git,
GitHub, or PRs. What was undecided is what a user should expect when opening
the same project on another machine. Three outcomes were considered:

1. **One shared attempt ledger** (chosen) — full continuity; the store is a
   reachability dependency, writes are last-writer-wins with no merge.
2. Clean local state, handoff carried separately — no shared-store
   dependency, but two machines can silently work the same attempt in
   parallel and DIRF will not warn.
3. Shared read / local write — safest against clobbering, but DIRF has no
   read-shared/write-local split; it would be new state.js feature work.

## Why this is worth an ADR

It is surprising (it sits directly against a documented non-goal) and it is a
real tradeoff (availability and last-writer-wins risk in exchange for
continuity). It is recorded so the exception is deliberate and findable, not
an accident of configuration.

## Constraints accepted with it

- Project checkouts that derive slugs locally should live at the same
  absolute path on every machine (slug hashes the path); everything else uses
  `dirf state link`.
- The share must never be a sync-folder service (OneDrive/Dropbox); atomic
  writes + the mkdir/rename lock assume a real network filesystem.
- One fleet-wide `DIRF_ORCHESTRATOR_TOKEN`; the authority hash rejects
  mismatches.
- One attempt owned by one machine at a time; conflicts surface through the
  existing ownership machinery, never merge.

## Consequences

- `DIRF_HOME` and `dirf state link` are now load-bearing for the fleet, not
  test conveniences — behavior changes to them (such as the PR #132
  trusted-sources change) must be validated against a shared store, e.g. the
  pending Latitude sandbox test.
- If the shared store is unreachable, DIRF resolves nothing on that machine;
  this is accepted and must present as a clear error, not local fallback.
