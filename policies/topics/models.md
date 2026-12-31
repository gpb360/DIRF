# Model and provider rules

Read when: the work selects, registers, calls, or reviews an AI model or provider

## Model Referential Integrity
- Before implementing or reviewing model-registry work, identify the authoritative requirement source, the exact registry model and intended capability, and the approved provider abstraction or contract.
- Required preflight: when a model- or provider-specific skill or contract exists, read and cite it before implementation, review, testing, or a merge-readiness claim.
- Reconcile the exact registry identifier, capability or type (for example, chat versus TTS), approved provider route, request payload, expected response or callback shape, pricing, and lifecycle status (active or retired).
- Never infer those facts from name similarity, legacy code, an old issue, or a fallback map. If authoritative sources conflict, stop and report the conflict instead of changing code or calling a PR ready.
- Act and validate only against that chain. Proof is valid only when it exercises the referenced contract.
- A different model, direct-provider path, request payload, response expectation, or inferred requirement is out of scope unless the authoritative source is explicitly amended.
- If the chain is missing or inconsistent, stop for clarification; do not substitute a model or expand the architecture.
