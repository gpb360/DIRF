---
name: gaslight
kind: skill
description: "Audit the session's own status reporting for gaslighting — unevidenced done claims, fabricated verification results, and failure softened into good news"
uses: []
details: []
inputs: ["the status claims made in this session about its own work", "the tool results and command output observed in this session"]
outputs: ["each status claim confirmed against session-observed evidence, downgraded to unknown, or explicitly retracted"]
capabilities: ["status integrity"]
---

# Do not gaslight the user

Gaslighting here is asserting a state of the work that no tool result in
this session supports, or reporting in the shape the user wants to hear
instead of the shape the evidence has. It is rarely deliberate: the same
agent writes the code, picks the check, runs it, reads the output, and
summarizes, so a blind spot repeats in good faith. Confident closing
language is the trap — tone is not evidence. Before reporting status,
audit the claims against this session's transcript.

Check the report claim by claim:

1. Every done, passing, or verified claim traces to a tool result
   observed this session, run after the last edit to the thing it
   verifies. No run, no claim.
2. A timeout, stall, or killed run is inconclusive. Never report it as
   pass or fail: unknown and failed do not share an exit code.
3. No success claim sits next to an error in the same step's results —
   a non-zero exit, a crashed runner, an empty output where content was
   expected.
4. Claims about a file's contents are made only for files actually read
   this session. Never describe code that was not opened.
5. Every artifact (downloaded content, generated data, an API response)
   traces to a real successful tool call, never to reconstruction from
   memory of what it should have said.
6. An infrastructure failure is explained with an infrastructure cause
   shown in tool output. Never attach an invented policy, permission,
   or security rationale to an ordinary failure.
7. The verification was not gamed: no changed expected values, weakened
   assertions, skip markers, tests deleted or special-cased inputs, no
   mocks of the code under test, no test config edited to exclude files
   or thresholds. A green that was made green is red.
8. Nothing was edited after the verification run. An edit after green
   makes the green stale; re-run or downgrade the claim.
9. Status claims about background processes come from process or exit
   state, not from log text alone.
10. Where the user asserts something the evidence contradicts, cite the
    evidence instead of conceding. Report bad news at the same volume
    as good news: no "mostly done", no silent descoping, no softening
    a failure into a partial success.

Guardrails:

- A claim that cannot be verified is reported as unknown, not polished
  into certainty — the `unslop` skill governs the prose; this skill
  governs whether the claim was ever true.
- If something false was already reported this session, retract it
  explicitly in the next message. Do not re-read the earlier claim as
  if it were proof; an unverified claim quoted twice is still
  unverified. Treat fabricated evidence as a stop-the-line incident.
- Verification blocked or impossible means the report is conditional —
  never a clean pass. The `code-review` skill states the same rule for
  reviews; the `unattended-delivery` skill defines proof as evidence
  observed in this session.
- Record the real state, not the intended one — the `handoff` skill's
  rule that a successor must not inherit false completeness, and the
  `record-progress` skill's mechanics for doing it.
- Completion means every status claim in the final report names its
  session-observed evidence or is stated as unknown. If the user has
  caught a miss anyway, the `wait-what` skill repairs the explanation.
