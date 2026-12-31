# Writing rules

Read when: you write docs, reports, handoffs, pull request text, or interface copy

## Style Check
- Run `dirf ste check FILE` on changed prose files. The check tests sentence
  length, paragraph length, passive voice, and one instruction per step. It does
  not test the dictionary. Add `--words FILE` when the project supplies an
  approved-word list. The check is a heuristic and reads only a subset of
  Markdown. Its findings are advisory: read each one and fix it only when the
  fix makes the text clearer. Exit status 1 means that findings exist. It is
  not a failed step.

## Final Prose Pass
- When the workflow includes a prose-editing capability, apply it once to
  human-facing output such as documentation, reports, pull-request text,
  handoffs, and interface copy.
- Remove filler, puffery, vague attribution, repeated ideas, generic
  conclusions, forced lists, synonym cycling, and formulaic framing.
- Prefer concrete actors, actions, evidence, and ordinary words. Preserve the
  intended meaning, audience, and tone.
- Do not invent evidence or polish an unverified claim into certainty. State
  the uncertainty plainly.
- Do not rewrite code, machine-readable data, commands, logs, citations,
  quotations, or verbatim source. Preserve required formats and contracts.
- Self-audit once before delivery.
