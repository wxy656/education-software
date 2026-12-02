# Module boundaries

这些模块的共享类型描述输入、输出和控制权。应用直接调用确定性模块，AI Harness 保留可注入的执行接口。

| Module | Inputs | Outputs | Owns | Must not do |
|---|---|---|---|---|
| Course Understanding | logical course sources, processing profile | Course Package | course fact extraction | choose teaching behavior or read Learner Model |
| Learner Model | learner ID, accepted evidence, expected revision | versioned Learner Model | snapshot consistency | infer state from raw chat or unaccepted evidence |
| Session Planner | Course Package, Learner Model, Tutor Profile | Session Plan | plan creation and recorded adjustments | control the player or call a concrete model |
| Tutor Runtime | current state, Session Plan, deterministic command | next state and effects | phase transitions, event order, player effects | let a model execute effects directly |
| Evidence Engine | candidate evidence, source events, policies | accepted/rejected evidence, next learner revision | evidence resolution and state update proposal | accept evidence without traceable events |
| AI Harness | typed teaching task and bounded context | content, action proposals, candidate evidence, call trace | task orchestration and Provider routing | write Learner Model or mutate Runtime state |
| Speech Runtime | audio/text task and speech profile refs | ASR Transcript or non-blocking TTS playback outcome | batch ASR, live ASR and TTS lifecycle | depend on an LLM Provider interface |

Module contracts and result types come from `@education-software/contracts`. The AI Harness port and evidence engine types come from their respective shared packages. Profile data and Provider implementations stay outside these shared types.

The Phase 4.1 Session Planner implementation lives in `src/session-planner/`; the planner owns both plan creation and evidence-based adjustments.

The Phase 4.3 deterministic Tutor Runtime lives in `src/tutor-runtime/`; the MVP application service persists its event effects and progress without giving Model Providers player or state ownership.


## Memory contracts, persistence, dialogue inputs and retrieval (Phase 4.5, first four subtasks)

The contracts are defined in `packages/contracts/src/schemas.ts`; `src/local-data/` persists accepted dialogue actions, rebuildable dialogue views and immutable Session Memory versions. Accepted action events carry an action name, expected revision and the accepted next dialogue view; replay applies these recorded decisions without a model. The in-session application service now connects text and confirmed speech to these views, with explicit answer intent and dialogue lifecycle operations; event/view/progress writes share a transaction. The application requests bounded, source-backed material and Session-history retrieval from `src/memory/` before calling Harness. Missing content, transcription uncertainty and omissions remain explicit; automatic memory consolidation is not implemented yet. Memory owns dialogue/session working views and validation of proposed memory changes. Runtime retains dialogue assignment, accepted actions, Session transitions and player control; AI Harness retains model invocation and prompt assembly; Evidence Engine and Learner Model retain evidence decisions and durable learner-state ownership.

| Record | Meaning and ownership |
|---|---|
| Learning Event | Append-only facts owned by the application event store; optional dialogue/request IDs preserve compatibility with old events. Corrections point to the original event. Raw utterances and actual presentation records remain here. |
| Teaching Dialogue | Memory's versioned working view of a Runtime-assigned discussion: goal (null when unknown), original presented question, response opportunity, temporary issues and help progress. Resolving a dialogue does not assert mastery. |
| Teaching Request | One cancellable application invocation within a dialogue, with input events and expected dialogue/memory revisions. Cancelling it does not end the Session or erase the dialogue. |
| Session Memory | Derived discussion summaries, explanation attempts and uncertain observations, plus references to unresolved dialogue issues and existing evidence/learner revision. It contains no writable learner-state snapshot. |

Every memory view is scoped to one learner, course, lesson, video material and Session. Entries inherit that scope, retain exact covered event IDs, source references and revisions, and may supersede an earlier entry version. Schema version describes the format; revision describes the view or source content. Material sources require a content revision, not merely a schema version. Event corrections append new facts and invalidate dependent entries; regenerated summaries retain a new version rather than replacing historical decisions. Source existence, matching scope, revision freshness and tentative-observation semantics must be checked by Memory when accepting changes; JSON Schema checks shape only. Evidence IDs are references, not acceptance decisions: their current status must be read from Evidence Engine records. Unresolved items and help progress remain structured independently of summary text.

The current MVP scope is one video Session, including restart recovery, with no cross-session dialogue recall. See the [unified architecture](../../PRODUCT_ARCHITECTURE.md#memory) and [implementation plan](../../开发细节.md#memory-development).


## Planned real-video teaching integration

After Memory, the next delivery unit joins Course Library, Course Understanding, Batch ASR, Catalog, Planner, Runtime and Memory into one real-video workflow. It does not transfer their ownership into a new runtime. It covers material processing, in-video question preparation, review/versioned publication, continuous tutoring within one video, and completion with a factual summary. Post-session question preparation/verification is reserved and excluded from this MVP; existing post-session code is retained. See the [architecture](../../PRODUCT_ARCHITECTURE.md#real-video-teaching) and [implementation plan](../../开发细节.md#real-video-development).
