# Delegation rules

Read when: you start or act as a child agent, or plan parallel work

## Delegated Status
- The orchestrator is the only execution-registry writer for its Attempt; user-owned lifecycle and decision actions remain separate.
- The harness binds the execution authority token during trusted setup before children run and keeps it out of child environments; identity variables and a self-written transfer reason do not grant registry authority or abandonment rights.
- Every child assignment identifies the parent Attempt and requires the child to report its state, result, blocker, and handoff back to the orchestrator.
- Child agents do not call DIRF state commands. The orchestrator submits their reports as one bounded execution snapshot.
- A child agent does not start agents. Only the orchestrator starts agents.
- A child is a separate Attempt only when it needs an independent lifecycle and handoff.

## Cost-Aware Planning
- Use the cheapest agent/model that can answer the question safely.
- Use expensive/frontier reasoning only for unclear architecture, repeated failures, or high-risk root cause work.
- Split parallel agents only when scopes are disjoint and file/module ownership is explicit.
- Do not spawn agents only to look busy.
- Define verification gates before merge or release.
