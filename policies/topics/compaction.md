# Compaction rules

Read when: context runs low or you compact a session

## Compaction
- Under context pressure, prefer dropping lines by selection over rewriting or summarizing.
- Surviving lines stay byte-identical to their source — never paraphrase a line you keep.
- Run one global pass, not chunked summarization.
- Protect the objective, definition of done, policy, and open decisions from compaction.
- Preserve the most recent turns intact before any historical trimming.
- If the host cannot do verbatim-line compaction, fall back to its native compaction but still protect the sections above.
