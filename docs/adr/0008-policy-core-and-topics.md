# A small core policy with topics that load on demand

Every attempt told the agent to read the complete workflow policy before the
first edit. A bug fix therefore read the Review Ladder, the model-registry
rules, and the interface rules, whether or not it needed them.

`policies/workflow-policy.md` now holds only the rules that apply to any task.
The other rules moved, unchanged, to `policies/topics/`. Each topic states its
trigger on one `Read when:` line, and the generated `policy.md` ends with an
index built from those lines. The attempt README names the topics that the
routed task needs at the start.

Rules that the attempt README already states (central state, scratch space,
optional skills, and the context reserve) are no longer repeated in the policy.

A missed rule is worse than a larger prompt. Three rules therefore stay in the
core although their details moved: who may start agents, what `Complete` means,
and what "full stop" means. The rules on commit attribution and on reporting
pushed, checked, and reviewed work stay too, since they also apply without a
pull request. `tests/policy.test.js` checks
that every section has exactly one home, that no rule disappears unnoticed, and
that each topic is indexed with its trigger.
