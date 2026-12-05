# Coding Agent Instructions

## Before changing code

For development-time course-content analysis (such as selecting question timestamps from video, subtitles, or handouts), delegate to a `gpt-5.6-luna` subagent with `medium` reasoning. Keep code implementation on the model selected for the current turn. This does not configure the application's batch-processing or classroom API providers. If that subagent is unavailable, report the limitation instead of silently substituting another model.

Read these files in order:

1. `COMPANION_ARCHITECTURE.md`（统一伴学产品框架与核心接口基准）
2. `PRODUCT_ARCHITECTURE.md`
3. `AI_HARNESS_AND_SPEECH.md`
4. `TODO.md`
5. `LOCAL_DATA.md`

Use `TODO.md` as the implementation sequence. Do not start a later phase merely because it is more interesting.

## Architectural invariants

- The product is a universal one-to-one AI tutor. Primary-school mathematics is the current MVP profile, not a core-system assumption.
- Keep generic infrastructure separate from `Course Profile`, `Learner Profile`, `Tutor Profile`, and `Session Plan`.
- Keep `AI Harness` separate from `Model Provider`. Replacing a model must not require changes to the player, session state machine, or learner model.
- Keep `Speech Runtime` separate from LLM providers. Batch course ASR and live learner ASR have different requirements.
- The model may propose tutor actions and candidate evidence, but deterministic application code owns session transitions, player control, persistence, and final learner-state updates.
- Chat transcripts are raw records, not the Learner Model.
- Every durable learner-state change must be traceable to learning evidence.
- Avoid internal over-validation and defensive boilerplate: trust TypeScript types and internal module boundaries, keeping runtime validation focused on external/HTTP/model-output boundaries.
- Keep `practice-app/` decoupled from `ai-tutor/` companion flows until subject-level curriculum structures are explicitly planned.

If a requested implementation conflicts with an invariant, stop and update the architecture document only after the user confirms the change.

## Current scope

- Use a modular monolith, not microservices.
- Use local storage and a single fixed learner for the MVP.
- Do not add account, organization, class, marketplace, payment, or multi-tenant systems unless explicitly requested.
- Do not build a content-quality or curriculum-management platform.
- Do not add a standalone vector database or heavy agent framework without a demonstrated need.

## Local and Git data boundary

- Never commit course video, PDF, audio, complete transcripts, OCR images, real learner voice, chat history, local databases, API keys, or generated course output.
- Follow `.gitignore` and `LOCAL_DATA.md`.
- Keep local Codex `PROJECT_STATE.md` and `HISTORY/` untracked.
- Use synthetic, minimal fixtures for automated tests.
- Before committing, inspect the exact file list for generated artifacts, secrets, absolute local paths, and personal data.

## Documentation discipline

- Update `TODO.md` when a phase or acceptance condition materially changes.
- Update the relevant architecture document before implementing a changed module boundary or product decision.
- Keep implementation details out of the product architecture unless they represent a long-lived technical decision.

## Verification

- Verify changes in proportion to risk.
- Prefer replayable state-machine, provider-failure, learner-state, and ASR evaluation tests.
- A feature is not complete until its corresponding `TODO.md` acceptance condition is satisfied.
