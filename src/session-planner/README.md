# Session Planner

Phase 4.1 provides a deterministic, provider-independent planner in two steps:

1. `buildCoursePlanDraft` derives reusable lesson facts and media mappings from a validated Course Package. The draft contains no learner or tutor data.
2. `DeterministicSessionPlanner` merges that draft with a Learner Model and Tutor Profile to create a contract-valid Session Plan, then applies traceable in-session adjustments from accepted Learning Evidence.

The planner records the learner revision, Course Package schema version, Tutor Profile version, lesson scope, and planner policy version. Adjustments only consume accepted evidence whose source events belong to the same Session. It does not control playback, update the Learner Model, or call a concrete Model Provider.
