# Pre-session

Phase 4.2 prepares a Session before video playback. `PreSessionCoordinator` composes the existing Session Planner and AI Harness, then projects the validated Session Plan into learner-facing focus, intervention, and post-session goal summaries.

Warmup is conditional: it appears only when the plan contains prerequisite checks, is capped at two items, and is always skippable. Responses and skips become raw pre-session Learning Events with `eligibleForLearnerModelUpdate: false`; this module does not create Learning Evidence or modify the Learner Model.

AI background preparation is optional enrichment. Provider failure leaves the deterministic plan ready in `deterministic_fallback` mode, while explicit cancellation stops preparation.
