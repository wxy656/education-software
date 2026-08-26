# Module boundaries

这些 ports 固定模块输入、输出和控制权，不包含 Phase 1 之后的具体实现。

| Module | Inputs | Outputs | Owns | Must not do |
|---|---|---|---|---|
| Course Understanding | logical course sources, processing profile | Course Package | course fact extraction | choose teaching behavior or read Learner Model |
| Learner Model | learner ID, accepted evidence, expected revision | versioned Learner Model | snapshot consistency | infer state from raw chat or unaccepted evidence |
| Session Planner | Course Package, Learner Model, Tutor Profile | Session Plan | plan creation and recorded adjustments | control the player or call a concrete model |
| Tutor Runtime | current state, Session Plan, deterministic command | next state and effects | phase transitions, event order, player effects | let a model execute effects directly |
| Evidence Engine | candidate evidence, source events, policies | accepted/rejected evidence, next learner revision | evidence resolution and state update proposal | accept evidence without traceable events |
| AI Harness | typed teaching task and bounded context | content, action proposals, candidate evidence, call trace | task orchestration and Provider routing | write Learner Model or mutate Runtime state |
| Speech Runtime | audio/text task and speech profile refs | ASR Transcript or non-blocking TTS playback outcome | batch ASR, live ASR and TTS lifecycle | depend on an LLM Provider interface |

Dependencies point inward to `src/contracts` and `src/modules/shared.ts`. Profile data and Provider implementations stay outside these generic ports.

The Phase 4.1 Session Planner implementation lives in `src/session-planner/`; it implements this port without changing the ownership boundaries above.

The Phase 4.3 deterministic Tutor Runtime lives in `src/tutor-runtime/`; the MVP application service persists its event effects and progress without giving Model Providers player or state ownership.
