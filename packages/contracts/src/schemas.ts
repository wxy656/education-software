import {
  Type,
  type Static,
} from "@sinclair/typebox";

import {
  LearnerLedgerQuerySchema,
  LearnerLedgerResponseSchema,
  PracticeAttemptsSyncRequestSchema,
  PracticeAttemptsSyncResponseSchema,
  PracticeTodayQuerySchema,
  PracticeTodayResponseSchema,
  QuickLogObservationRequestSchema,
  QuickLogObservationResponseSchema,
} from "./api.js";
import {
  AtomProgressRecordSchema,
  ExerciseSetAttemptSchema,
  PhotoGradeDraftSchema,
  AtomProgressStatusSchema,
  LookupSignalLevelSchema,
  WordLookupEventSchema,
  WorksheetGradingStatusSchema,
  WorksheetGradingRecordSchema,
  EvidenceReportSchema,
  ExposedWorkRecordSchema,
  LearnerCustomConceptSchema,
  LearnerSnapshotQuerySchema,
  LearnerSnapshotSchema,
  SeriesCursorRecordSchema,
} from "./evidence-protocol.js";
import { entityIdPattern, type EntityPrefix } from "./ids.js";
import {
  AtomOriginSchema,
  AtomTextChunkSchema,
  ConceptStatsSchema,
  CrossSubtypeLemmaLinkSchema,
  AtomTextHitSchema,
  SearchAtomTextQuerySchema,
  CrossSubtypeLemmaLinksQuerySchema,
  ConceptAliasSchema,
  ConceptAtomAppearanceSchema,
  ContentGenreSchema,
  CrossSeriesMatchesQuerySchema,
  CrossSeriesMatchesSchema,
  FindAtomsQuerySchema,
  FindAtomsResponseSchema,
  GraphConceptNeighborhoodSchema,
  GraphConceptSchema,
  GraphEdgeSchema,
  GraphEdgeTypeSchema,
  GraphProgressionQuerySchema,
  GraphSeriesSchema,
  GraphTaxonomiesSchema,
  GraphTrapSchema,
  GraphWorkDetailSchema,
  StructuredReaderPackSchema,
  GraphWorkSchema,
  KnowledgeGraphPackageSchema,
  LessonNodeSchema,
  ExerciseItemSchema,
  ExerciseSetSchema,
  KnowledgeSubtypeSchema,
  LearningAtomSchema,
  WorksheetBundleSchema,
  MediaStatusSchema,
  PedagogicalRoleSchema,
  PreparedAdaptationDraftSchema,
  PreparedMediaSliceSchema,
  SearchConceptsQuerySchema,
} from "./graph-protocol.js";
import {
  ActiveKnowledgeWindowSchema,
  CadenceConfigSchema,
  CanonicalKnowledgeUnitSchema,
  KnownTrapSchema,
  MasteryTierSchema,
  MaterialCardSchema,
  TrackStrategySchema,
  WeeklyPlanSchema,
} from "./knowledge-graph.js";
import {
  DimensionalMasteryStateSchema,
  ReviewEvidenceSourceSchema,
  ErrorKindSchema,
  HumanOverrideRecordSchema,
  ReviewPoolKindSchema,
  ConceptDimensionTriStateSchema,
  MasteryStatusSchema,
  MisconceptionRecordSchema,
  ObservationChannelSchema,
  ObservationPolaritySchema,
  RepetitionStateSchema,
  TeachingObservationSchema,
} from "./learner-ssot.js";
import {
  CleanSourceBundleSchema,
  PipelineQualityReportSchema,
  RawInventorySchema,
  SeriesGraphSchema,
  SeriesPlanSchema,
  SeriesTaskBoardSchema,
  ShelfBridgeSchema,
  WorkProfileSchema,
} from "./pipeline-protocols.js";
import {
  AssessmentSetSchema,
  MaterialLifecycleStatusSchema,
  MaterialPreferenceSchema,
  MaterialPlaylistItemSchema,
  NextPriorityNoteSchema,
  MaterialPlaylistSchema,
  PlaylistExtensionSuggestionSchema,
  PlaylistChangeOpSchema,
  PlaylistDiffPreviewSchema,
  CurriculumProfileSchema,
  EffectivePlanningPolicySchema,
  LessonBriefSchema,
  NeutralAssessmentItemSchema,
  OfflineTaskCardSchema,
  PlanSlotSchema,
  PlanValidationIssueSchema,
  PlanValidationResultSchema,
  PolicyDiffEntrySchema,
  PolicyTranslationProposalSchema,
  StandingPolicySchema,
  ParentDiagnosisCardSchema,
  StageInterventionRecordSchema,
  UnitCoverageLedgerSchema,
  WeeklyDeliveryBundleSchema,
  WeeklyOverrideSchema,
  WeeklyPlanV2Schema,
} from "./planning-protocol.js";
import { AssessmentWeightSchema, BankDataSchema } from "./practice.js";
import {
  MediaKindSchema,
  RelativePosixPathSchema,
  ResourceAssetSchema,
  SourceAnchorSchema,
  VerificationStatusSchema,
} from "./resource-index.js";
import {
  MaterialCategorySchema,
  SubjectTrackSchema,
  SubjectSkillDimensionSchema,
  OfflineCheckinTagSchema,
  SourceRoutingRuleSchema,
  SubjectProfileSchema,
  BilingualModeSchema,
  LanguagePolicySchema,
} from "./subject-adapter.js";
import {
  CONTRACT_SCHEMA_BASE_URI,
  CONTRACT_SCHEMA_VERSION,
} from "./version.js";

const schemaOptions = (fileName: string, title: string) => ({
  $id: `${CONTRACT_SCHEMA_BASE_URI}/${fileName}`,
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title,
});

const Id = (prefix: EntityPrefix) =>
  Type.String({ pattern: entityIdPattern(prefix) });

const SchemaVersion = Type.Literal(CONTRACT_SCHEMA_VERSION);
const IsoDateTime = Type.String({ format: "date-time" });
const NonEmptyString = Type.String({ minLength: 1 });
const Locale = Type.String({ pattern: "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$" });
const Confidence = Type.Number({ minimum: 0, maximum: 1 });
const LogicalReference = Type.String({
  pattern: "^(?!file:)(?![A-Za-z]:[\\\\/])(?!/)[a-z][a-z0-9+.-]*://\\S+$",
});

const SourceReference = Type.Object({
  kind: Type.Union([
    Type.Literal("video"),
    Type.Literal("audio"),
    Type.Literal("subtitle"),
    Type.Literal("handout"),
    Type.Literal("outline"),
    Type.Literal("manual_annotation"),
  ]),
  ref: LogicalReference,
  revision: Type.Optional(NonEmptyString),
  contentHash: Type.Optional(
    Type.String({ pattern: "^sha256:[0-9a-f]{64}$" }),
  ),
});

const CourseProfile = Type.Object({
  subject: NonEmptyString,
  level: Type.Optional(NonEmptyString),
  primaryLanguage: Locale,
  tags: Type.Array(NonEmptyString, { uniqueItems: true }),
});

const CourseMaterial = Type.Object({
  materialId: Id("material"),
  title: NonEmptyString,
  kind: Type.Union([
    Type.Literal("video"),
    Type.Literal("audio"),
    Type.Literal("handout"),
    Type.Literal("subtitle"),
    Type.Literal("outline"),
  ]),
  mediaRef: LogicalReference,
  source: SourceReference,
});

const Concept = Type.Object({
  conceptId: Id("concept"),
  title: NonEmptyString,
  description: Type.Optional(NonEmptyString),
  learningObjectives: Type.Array(NonEmptyString, { minItems: 1 }),
  prerequisiteConceptIds: Type.Array(Id("concept"), { uniqueItems: true }),
  sourceRefs: Type.Array(LogicalReference, { uniqueItems: true }),
});

const PreparedQuestionBasis = Type.Object({
  revision: NonEmptyString,
  criteria: NonEmptyString,
  sourceRefs: Type.Array(LogicalReference, { minItems: 1, uniqueItems: true }),
});

const MediaSegment = Type.Object({
  mediaSegmentId: Id("segment"),
  lessonId: Id("lesson"),
  materialId: Id("material"),
  startMs: Type.Integer({ minimum: 0 }),
  endMs: Type.Integer({ minimum: 1 }),
  conceptIds: Type.Array(Id("concept"), { minItems: 1, uniqueItems: true }),
  transcriptRefs: Type.Array(LogicalReference, { uniqueItems: true }),
  questionCue: Type.Optional(Type.Object({
    atMs: Type.Integer({ minimum: 0 }),
    question: NonEmptyString,
    reason: NonEmptyString,
    evidenceStartMs: Type.Integer({ minimum: 0 }),
    evidenceEndMs: Type.Integer({ minimum: 1 }),
    quote: NonEmptyString,
    assessmentBasis: Type.Optional(PreparedQuestionBasis),
  })),
});

const Lesson = Type.Object({
  lessonId: Id("lesson"),
  courseId: Id("course"),
  title: NonEmptyString,
  order: Type.Integer({ minimum: 0 }),
  conceptIds: Type.Array(Id("concept"), { minItems: 1, uniqueItems: true }),
  mediaSegmentIds: Type.Array(Id("segment"), {
    minItems: 1,
    uniqueItems: true,
  }),
  materialIds: Type.Array(Id("material"), { minItems: 1, uniqueItems: true }),
});

export const CoursePackageSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    course: Type.Object({
      courseId: Id("course"),
      title: NonEmptyString,
      description: Type.Optional(NonEmptyString),
      profile: CourseProfile,
    }),
    lessons: Type.Array(Lesson, { minItems: 1 }),
    concepts: Type.Array(Concept, { minItems: 1 }),
    mediaSegments: Type.Array(MediaSegment, { minItems: 1 }),
    materials: Type.Array(CourseMaterial, { minItems: 1 }),
    generatedAt: IsoDateTime,
    sources: Type.Array(SourceReference, { minItems: 1 }),
  },
  schemaOptions("course-package.schema.json", "Course Package"),
);

const EvidenceBackedObservation = Type.Object({
  value: NonEmptyString,
  evidenceIds: Type.Array(Id("evidence"), { minItems: 1, uniqueItems: true }),
});

const ConceptState = Type.Object({
  conceptId: Id("concept"),
  status: Type.Union([
    Type.Literal("unknown"),
    Type.Literal("learning"),
    Type.Literal("unstable"),
    Type.Literal("mastered"),
    Type.Literal("review_due"),
  ]),
  confidence: Confidence,
  evidenceIds: Type.Array(Id("evidence"), { uniqueItems: true }),
  lastTransition: Type.Optional(
    Type.Object({
      from: Type.Union([
        Type.Literal("unknown"),
        Type.Literal("learning"),
        Type.Literal("unstable"),
        Type.Literal("mastered"),
        Type.Literal("review_due"),
      ]),
      to: Type.Union([
        Type.Literal("learning"),
        Type.Literal("unstable"),
        Type.Literal("mastered"),
        Type.Literal("review_due"),
      ]),
      changedAt: IsoDateTime,
      evidenceIds: Type.Array(Id("evidence"), {
        minItems: 1,
        uniqueItems: true,
      }),
    }),
  ),
  reviewDueAt: Type.Optional(IsoDateTime),
});

export const LearnerModelSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    learnerId: Id("learner"),
    revision: Type.Integer({ minimum: 0 }),
    updatedAt: IsoDateTime,
    profile: Type.Object({
      primaryLanguage: Locale,
      ageBand: Type.Optional(NonEmptyString),
      accessibilityNeeds: Type.Array(NonEmptyString, { uniqueItems: true }),
    }),
    conceptStates: Type.Array(ConceptState),
    observedMisconceptions: Type.Array(EvidenceBackedObservation),
    effectiveTeachingApproaches: Type.Array(EvidenceBackedObservation),
    interactionPreferences: Type.Array(EvidenceBackedObservation),
  },
  schemaOptions("learner-model.schema.json", "Learner Model"),
);

export const LearningEventSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    eventId: Id("event"),
    sessionId: Id("session"),
    learnerId: Id("learner"),
    lessonId: Id("lesson"),
    occurredAt: IsoDateTime,
    sequence: Type.Integer({ minimum: 0 }),
    dialogueId: Type.Optional(Id("dialogue")),
    requestId: Type.Optional(Id("request")),
    correctsEventId: Type.Optional(Id("event")),
    kind: Type.Union([
      Type.Literal("session.started"),
      Type.Literal("session.completed"),
      Type.Literal("playback.started"),
      Type.Literal("playback.paused"),
      Type.Literal("playback.seeked"),
      Type.Literal("learner.question"),
      Type.Literal("learner.response"),
      Type.Literal("tutor.explanation"),
      Type.Literal("tutor.prompt"),
      Type.Literal("hint.given"),
      Type.Literal("assessment.presented"),
      Type.Literal("assessment.graded"),
      Type.Literal("asr.transcript_created"),
      Type.Literal("asr.transcript_corrected"),
      Type.Literal("ai.call_completed"),
      Type.Literal("dialogue.action_accepted"),
      Type.Literal("tutor.content_presented"),
      Type.Literal("learner.skipped"),
    ]),
    actor: Type.Union([
      Type.Literal("learner"),
      Type.Literal("tutor_runtime"),
      Type.Literal("ai_harness"),
      Type.Literal("speech_runtime"),
      Type.Literal("system"),
    ]),
    conceptIds: Type.Array(Id("concept"), { uniqueItems: true }),
    parentEventIds: Type.Array(Id("event"), { uniqueItems: true }),
    payload: Type.Record(Type.String(), Type.Unknown()),
  },
  schemaOptions("learning-event.schema.json", "Learning Event"),
);

export const LearningEvidenceSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    evidenceId: Id("evidence"),
    sessionId: Id("session"),
    learnerId: Id("learner"),
    conceptId: Id("concept"),
    createdAt: IsoDateTime,
    eventIds: Type.Array(Id("event"), { minItems: 1, uniqueItems: true }),
    evidenceType: Type.Union([
      Type.Literal("diagnostic_response"),
      Type.Literal("practice_response"),
      Type.Literal("assessment_result"),
      Type.Literal("observed_explanation"),
    ]),
    judgment: Type.Union([
      Type.Literal("supports_mastery"),
      Type.Literal("shows_partial_understanding"),
      Type.Literal("shows_misconception"),
      Type.Literal("inconclusive"),
    ]),
    independence: Type.Union([
      Type.Literal("independent"),
      Type.Literal("after_hint"),
      Type.Literal("after_explanation"),
      Type.Literal("not_observable"),
    ]),
    confidence: Confidence,
    rationale: NonEmptyString,
    proposedBy: Type.Union([
      Type.Literal("ai_harness"),
      Type.Literal("deterministic_rule"),
      Type.Literal("human"),
    ]),
    status: Type.Union([
      Type.Literal("candidate"),
      Type.Literal("accepted"),
      Type.Literal("rejected"),
    ]),
    resolution: Type.Optional(
      Type.Object({
        decidedBy: Type.Union([
          Type.Literal("deterministic_rule"),
          Type.Literal("human"),
        ]),
        decidedAt: IsoDateTime,
        ruleId: Type.Optional(NonEmptyString),
        reason: NonEmptyString,
      }),
    ),
  },
  schemaOptions("learning-evidence.schema.json", "Learning Evidence"),
);

export const TutorProfileSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    tutorProfileId: Id("tutor"),
    profileVersion: Type.String({ pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+$" }),
    title: NonEmptyString,
    scope: Type.Object({
      subjectTags: Type.Array(NonEmptyString, { uniqueItems: true }),
      learnerAttributes: Type.Array(NonEmptyString, { uniqueItems: true }),
      language: Locale,
    }),
    communication: Type.Object({
      tone: NonEmptyString,
      responseLength: Type.Union([
        Type.Literal("short"),
        Type.Literal("medium"),
        Type.Literal("long"),
      ]),
      languageComplexity: NonEmptyString,
      feedbackStyle: NonEmptyString,
    }),
    teachingMethods: Type.Array(NonEmptyString, { minItems: 1, uniqueItems: true }),
    hintLadder: Type.Array(
      Type.Object({
        level: Type.Integer({ minimum: 1 }),
        strategy: NonEmptyString,
        preservesLearnerWork: Type.Boolean(),
      }),
      { minItems: 1 },
    ),
    interventionPolicy: Type.Object({
      frequency: Type.Union([
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
      ]),
      allowedTriggers: Type.Array(NonEmptyString, { minItems: 1, uniqueItems: true }),
      cooldownMs: Type.Integer({ minimum: 0 }),
    }),
    masteryPolicy: Type.Object({
      minimumIndependentSuccesses: Type.Integer({ minimum: 1 }),
      requireTransferTask: Type.Boolean(),
      acceptedEvidenceTypes: Type.Array(NonEmptyString, {
        minItems: 1,
        uniqueItems: true,
      }),
    }),
  },
  schemaOptions("tutor-profile.schema.json", "Tutor Profile"),
);

const PlannedAssessment = Type.Object({
  assessmentId: NonEmptyString,
  conceptId: Id("concept"),
  purpose: NonEmptyString,
  successCriteria: NonEmptyString,
  maximumHints: Type.Integer({ minimum: 0 }),
  preparedQuestion: Type.Optional(Type.Object({ text: NonEmptyString, basis: PreparedQuestionBasis })),
});

export const SessionPlanSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    sessionId: Id("session"),
    courseId: Id("course"),
    lessonId: Id("lesson"),
    learnerId: Id("learner"),
    tutorProfileId: Id("tutor"),
    tutorProfileVersion: NonEmptyString,
    generatedAt: IsoDateTime,
    status: Type.Union([
      Type.Literal("planned"),
      Type.Literal("active"),
      Type.Literal("completed"),
    ]),
    inputs: Type.Object({
      coursePackageSchemaVersion: NonEmptyString,
      learnerRevision: Type.Integer({ minimum: 0 }),
      plannerPolicyVersion: NonEmptyString,
    }),
    learningObjectives: Type.Array(
      Type.Object({
        conceptId: Id("concept"),
        objective: NonEmptyString,
        priority: Type.Union([
          Type.Literal("low"),
          Type.Literal("medium"),
          Type.Literal("high"),
        ]),
      }),
      { minItems: 1 },
    ),
    prerequisiteChecks: Type.Array(PlannedAssessment),
    focusMediaSegmentIds: Type.Array(Id("segment"), {
      minItems: 1,
      uniqueItems: true,
    }),
    plannedInterventions: Type.Array(
      Type.Object({
        interventionId: NonEmptyString,
        mediaSegmentId: Id("segment"),
        condition: NonEmptyString,
        action: NonEmptyString,
      }),
    ),
    assessmentPlan: Type.Array(PlannedAssessment, { minItems: 1 }),
    adjustments: Type.Array(
      Type.Object({
        adjustedAt: IsoDateTime,
        reasonEventIds: Type.Array(Id("event"), {
          minItems: 1,
          uniqueItems: true,
        }),
        change: NonEmptyString,
      }),
    ),
  },
  schemaOptions("session-plan.schema.json", "Session Plan"),
);

const ModelTaskCapability = Type.Union([
  Type.Literal("text_generation"),
  Type.Literal("structured_output"),
  Type.Literal("multimodal_input"),
]);

const SpeechTaskCapability = Type.Union([
  Type.Literal("course_batch_asr"),
  Type.Literal("live_learner_asr"),
  Type.Literal("text_to_speech"),
]);

const ProviderTaskCapability = Type.Union([
  ModelTaskCapability,
  SpeechTaskCapability,
]);

export const ProviderCapabilitySchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    providerId: Id("provider"),
    providerDomain: Type.Union([
      Type.Literal("model"),
      Type.Literal("speech"),
    ]),
    providerClass: Type.Union([
      Type.Literal("remote_api"),
      Type.Literal("local_model"),
      Type.Literal("browser_builtin"),
      Type.Literal("extension_bridge"),
      Type.Literal("demo"),
    ]),
    displayName: NonEmptyString,
    capabilities: Type.Object({
      supportedTasks: Type.Array(ProviderTaskCapability, {
        minItems: 1,
        uniqueItems: true,
      }),
      streamingOutput: Type.Boolean(),
      cancellation: Type.Boolean(),
      backgroundInvocation: Type.Boolean(),
      userGestureRequired: Type.Boolean(),
      localExecution: Type.Boolean(),
      contextWindowTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    authMode: Type.Union([
      Type.Literal("none"),
      Type.Literal("api_key"),
      Type.Literal("browser_permission"),
      Type.Literal("bridge_permission"),
    ]),
    health: Type.Union([
      Type.Literal("available"),
      Type.Literal("degraded"),
      Type.Literal("unavailable"),
      Type.Literal("unknown"),
    ]),
    latencyClass: Type.Union([
      Type.Literal("interactive"),
      Type.Literal("standard"),
      Type.Literal("batch"),
      Type.Literal("unknown"),
    ]),
    observedAt: IsoDateTime,
  },
  schemaOptions("provider-capability.schema.json", "Provider Capability"),
);

const ProviderAttempt = Type.Object({
  providerId: Id("provider"),
  modelRef: NonEmptyString,
  startedAt: IsoDateTime,
  completedAt: IsoDateTime,
  latencyMs: Type.Integer({ minimum: 0 }),
  status: Type.Union([
    Type.Literal("success"),
    Type.Literal("failed"),
    Type.Literal("timed_out"),
    Type.Literal("cancelled"),
  ]),
  failureCode: Type.Optional(NonEmptyString),
});

export const AICallTraceSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    traceId: Id("trace"),
    sessionId: Id("session"),
    taskType: Type.Union([
      Type.Literal("session_planning"),
      Type.Literal("in_session_question"),
      Type.Literal("answer_review"),
      Type.Literal("practice_generation"),
      Type.Literal("evidence_proposal"),
      Type.Literal("session_summary"),
    ]),
    requestedCapabilities: Type.Array(ModelTaskCapability, {
      minItems: 1,
      uniqueItems: true,
    }),
    inputRefs: Type.Array(LogicalReference, { minItems: 1, uniqueItems: true }),
    attempts: Type.Array(ProviderAttempt),
    outcome: Type.Union([
      Type.Literal("success"),
      Type.Literal("recoverable_failure"),
      Type.Literal("terminal_failure"),
      Type.Literal("cancelled"),
    ]),
    outputRef: Type.Optional(LogicalReference),
  },
  schemaOptions("ai-call-trace.schema.json", "AI Call Trace"),
);

const TranscriptRevision = Type.Object({
  revisedAt: IsoDateTime,
  source: Type.Union([
    Type.Literal("automatic_normalization"),
    Type.Literal("human_reviewer"),
    Type.Literal("learner_confirmation"),
  ]),
  previousText: NonEmptyString,
  revisedText: NonEmptyString,
  reason: NonEmptyString,
});

const TranscriptSegment = Type.Object({
  transcriptSegmentId: Id("transcript_segment"),
  startMs: Type.Integer({ minimum: 0 }),
  endMs: Type.Integer({ minimum: 1 }),
  originalText: NonEmptyString,
  finalText: NonEmptyString,
  confidence: Type.Optional(Confidence),
  alternatives: Type.Array(NonEmptyString, { uniqueItems: true }),
  revisions: Type.Array(TranscriptRevision),
  reviewRequired: Type.Optional(Type.Boolean()),
  reviewReasons: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("low_confidence"),
        Type.Literal("confidence_unavailable"),
        Type.Literal("critical_number_uncertain"),
        Type.Literal("course_glossary_normalization"),
        Type.Literal("handout_normalization"),
        Type.Literal("number_symbol_normalization"),
      ]),
      { uniqueItems: true },
    ),
  ),
  confirmation: Type.Object({
    status: Type.Union([
      Type.Literal("unconfirmed"),
      Type.Literal("automatic_review"),
      Type.Literal("human_confirmed"),
      Type.Literal("learner_confirmed"),
    ]),
    confirmedAt: Type.Optional(IsoDateTime),
  }),
});

export const ASRTranscriptSchema = Type.Object(
  {
    schemaVersion: SchemaVersion,
    transcriptId: Id("transcript"),
    mode: Type.Union([
      Type.Literal("course_batch"),
      Type.Literal("live_learner"),
    ]),
    providerId: Id("provider"),
    modelRef: NonEmptyString,
    audioRef: LogicalReference,
    language: Locale,
    createdAt: IsoDateTime,
    glossaryRefs: Type.Array(LogicalReference, { uniqueItems: true }),
    segments: Type.Array(TranscriptSegment, { minItems: 1 }),
  },
  schemaOptions("asr-transcript.schema.json", "ASR Transcript"),
);

const MemoryScope = Type.Object({
  sessionId: Id("session"),
  learnerId: Id("learner"),
  courseId: Id("course"),
  lessonId: Id("lesson"),
  videoMaterialId: Id("material"),
});

const MemorySource = Type.Union([
  Type.Object({
    kind: Type.Literal("event"),
    eventId: Id("event"),
    sequence: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    kind: Type.Literal("material"),
    materialId: Id("material"),
    ref: LogicalReference,
    revision: NonEmptyString,
  }),
  Type.Object({
    kind: Type.Literal("evidence"),
    evidenceId: Id("evidence"),
  }),
]);
const MemorySources = Type.Array(MemorySource, { minItems: 1, uniqueItems: true });
const DialogueStatus = Type.Union([
  Type.Literal("active"),
  Type.Literal("paused"),
  Type.Literal("resolved"),
  Type.Literal("deferred"),
]);
const PendingMemoryIssue = Type.Object({
  issueId: NonEmptyString,
  question: NonEmptyString,
  status: Type.Union([
    Type.Literal("open"),
    Type.Literal("explained"),
    Type.Literal("awaiting_verification"),
    Type.Literal("resolved"),
    Type.Literal("deferred"),
  ]),
  sources: MemorySources,
});

export const TeachingDialogueSchema = Type.Object({
  schemaVersion: SchemaVersion,
  dialogueId: Id("dialogue"),
  scope: MemoryScope,
  revision: Type.Integer({ minimum: 0 }),
  updatedAt: IsoDateTime,
  status: DialogueStatus,
  origin: Type.Union([
    Type.Literal("planned_question"),
    Type.Literal("learner_question"),
    Type.Literal("pre_session"),
    Type.Literal("post_session"),
    Type.Literal("explicit_topic_change"),
    Type.Literal("legacy_recovery"),
  ]),
  relatedDialogueId: Type.Optional(Id("dialogue")),
  goal: Type.Union([NonEmptyString, Type.Null()]),
  conceptIds: Type.Array(Id("concept"), { uniqueItems: true }),
  videoPositionMs: Type.Integer({ minimum: 0 }),
  originalQuestion: Type.Optional(Type.Object({
    questionId: NonEmptyString,
    revision: NonEmptyString,
    presentedEventId: Id("event"),
    responseOpportunityId: NonEmptyString,
    text: NonEmptyString,
    assessmentBasis: Type.Union([
      Type.Object({
        status: Type.Literal("available"),
        criteria: NonEmptyString,
        sources: MemorySources,
      }),
      Type.Object({ status: Type.Literal("insufficient") }),
    ]),
    status: Type.Union([
      Type.Literal("awaiting_response"),
      Type.Literal("answered"),
      Type.Literal("skipped"),
    ]),
  })),
  pendingIssues: Type.Array(PendingMemoryIssue),
  helpProgress: Type.Object({
    presentationEventIds: Type.Array(Id("event"), { uniqueItems: true }),
    completedHintLevels: Type.Array(Type.Integer({ minimum: 1 }), { uniqueItems: true }),
    presentationUncertain: Type.Boolean(),
  }),
  sources: MemorySources,
}, schemaOptions("teaching-dialogue.schema.json", "Teaching Dialogue"));

export const TeachingRequestSchema = Type.Object({
  schemaVersion: SchemaVersion,
  requestId: Id("request"),
  dialogueId: Id("dialogue"),
  scope: MemoryScope,
  expectedDialogueRevision: Type.Integer({ minimum: 0 }),
  expectedMemoryRevision: Type.Integer({ minimum: 0 }),
  inputEventIds: Type.Array(Id("event"), { minItems: 1, uniqueItems: true }),
  status: Type.Union([
    Type.Literal("pending"),
    Type.Literal("completed"),
    Type.Literal("cancelled"),
    Type.Literal("failed"),
  ]),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
}, schemaOptions("teaching-request.schema.json", "Teaching Request"));

const SessionMemoryEntry = Type.Object({
  memoryId: Id("memory"),
  revision: Type.Integer({ minimum: 0 }),
  kind: Type.Union([
    Type.Literal("discussion_summary"),
    Type.Literal("explanation_attempt"),
    Type.Literal("tentative_observation"),
  ]),
  text: NonEmptyString,
  certainty: Type.Union([
    Type.Literal("reported"),
    Type.Literal("tentative"),
    Type.Literal("conflicting"),
  ]),
  validity: Type.Union([Type.Literal("valid"), Type.Literal("stale")]),
  dialogueIds: Type.Array(Id("dialogue"), { minItems: 1, uniqueItems: true }),
  conceptIds: Type.Array(Id("concept"), { uniqueItems: true }),
  sources: MemorySources,
  coveredEventIds: Type.Array(Id("event"), { minItems: 1, uniqueItems: true }),
  supersedes: Type.Optional(Type.Object({
    memoryId: Id("memory"),
    revision: Type.Integer({ minimum: 0 }),
  })),
  createdAt: IsoDateTime,
});

export const SessionMemorySchema = Type.Object({
  schemaVersion: SchemaVersion,
  scope: MemoryScope,
  revision: Type.Integer({ minimum: 0 }),
  updatedAt: IsoDateTime,
  entries: Type.Array(SessionMemoryEntry),
  unresolvedIssues: Type.Array(Type.Object({
    dialogueId: Id("dialogue"),
    issueId: NonEmptyString,
  }), { uniqueItems: true }),
  evidenceIds: Type.Array(Id("evidence"), { uniqueItems: true }),
  learnerModelRevision: Type.Integer({ minimum: 0 }),
}, schemaOptions("session-memory.schema.json", "Session Memory"));

export const ContractSchemas = {
  teachingDialogue: TeachingDialogueSchema,
  teachingRequest: TeachingRequestSchema,
  sessionMemory: SessionMemorySchema,
  coursePackage: CoursePackageSchema,
  learnerModel: LearnerModelSchema,
  learningEvent: LearningEventSchema,
  learningEvidence: LearningEvidenceSchema,
  tutorProfile: TutorProfileSchema,
  sessionPlan: SessionPlanSchema,
  providerCapability: ProviderCapabilitySchema,
  aiCallTrace: AICallTraceSchema,
  asrTranscript: ASRTranscriptSchema,
  relativePosixPath: RelativePosixPathSchema,
  verificationStatus: VerificationStatusSchema,
  mediaKind: MediaKindSchema,
  resourceAsset: ResourceAssetSchema,
  sourceAnchor: SourceAnchorSchema,
  masteryTier: MasteryTierSchema,
  trackStrategy: TrackStrategySchema,
  knownTrap: KnownTrapSchema,
  canonicalKnowledgeUnit: CanonicalKnowledgeUnitSchema,
  materialCard: MaterialCardSchema,
  cadenceConfig: CadenceConfigSchema,
  activeKnowledgeWindow: ActiveKnowledgeWindowSchema,
  weeklyPlan: WeeklyPlanSchema,
  materialCategory: MaterialCategorySchema,
  subjectTrack: SubjectTrackSchema,
  subjectSkillDimension: SubjectSkillDimensionSchema,
  offlineCheckinTag: OfflineCheckinTagSchema,
  sourceRoutingRule: SourceRoutingRuleSchema,
  subjectProfile: SubjectProfileSchema,
  bilingualMode: BilingualModeSchema,
  languagePolicy: LanguagePolicySchema,
  reviewEvidenceSource: ReviewEvidenceSourceSchema,
  errorKind: ErrorKindSchema,
  humanOverrideRecord: HumanOverrideRecordSchema,
  reviewPoolKind: ReviewPoolKindSchema,
  conceptDimensionTriState: ConceptDimensionTriStateSchema,
  masteryStatus: MasteryStatusSchema,
  repetitionState: RepetitionStateSchema,
  dimensionalMasteryState: DimensionalMasteryStateSchema,
  misconceptionRecord: MisconceptionRecordSchema,
  observationChannel: ObservationChannelSchema,
  observationPolarity: ObservationPolaritySchema,
  teachingObservation: TeachingObservationSchema,
  bankData: BankDataSchema,
  practiceTodayQuery: PracticeTodayQuerySchema,
  practiceTodayResponse: PracticeTodayResponseSchema,
  practiceAttemptsSyncRequest: PracticeAttemptsSyncRequestSchema,
  practiceAttemptsSyncResponse: PracticeAttemptsSyncResponseSchema,
  quickLogObservationRequest: QuickLogObservationRequestSchema,
  quickLogObservationResponse: QuickLogObservationResponseSchema,
  learnerLedgerQuery: LearnerLedgerQuerySchema,
  learnerLedgerResponse: LearnerLedgerResponseSchema,
  atomProgressStatus: AtomProgressStatusSchema,
  atomProgressRecord: AtomProgressRecordSchema,
  exposedWorkRecord: ExposedWorkRecordSchema,
  seriesCursorRecord: SeriesCursorRecordSchema,
  learnerCustomConcept: LearnerCustomConceptSchema,
  lookupSignalLevel: LookupSignalLevelSchema,
  wordLookupEvent: WordLookupEventSchema,
  worksheetGradingStatus: WorksheetGradingStatusSchema,
  worksheetGradingRecord: WorksheetGradingRecordSchema,
  evidenceReport: EvidenceReportSchema,
  learnerSnapshotQuery: LearnerSnapshotQuerySchema,
  learnerSnapshot: LearnerSnapshotSchema,
  atomTextChunk: AtomTextChunkSchema,
  conceptStats: ConceptStatsSchema,
  crossSubtypeLemmaLink: CrossSubtypeLemmaLinkSchema,
  atomTextHit: AtomTextHitSchema,
  searchAtomTextQuery: SearchAtomTextQuerySchema,
  crossSubtypeLemmaLinksQuery: CrossSubtypeLemmaLinksQuerySchema,
  pipelineQualityReport: PipelineQualityReportSchema,
  rawInventory: RawInventorySchema,
  seriesPlan: SeriesPlanSchema,
  seriesTaskBoard: SeriesTaskBoardSchema,
  graphTaxonomies: GraphTaxonomiesSchema,
  contentGenre: ContentGenreSchema,
  atomOrigin: AtomOriginSchema,
  mediaStatus: MediaStatusSchema,
  pedagogicalRole: PedagogicalRoleSchema,
  knowledgeSubtype: KnowledgeSubtypeSchema,
  preparedMediaSlice: PreparedMediaSliceSchema,
  preparedAdaptationDraft: PreparedAdaptationDraftSchema,
  graphSeries: GraphSeriesSchema,
  graphWork: GraphWorkSchema,
  learningAtom: LearningAtomSchema,
  worksheetBundle: WorksheetBundleSchema,
  graphConcept: GraphConceptSchema,
  conceptAlias: ConceptAliasSchema,
  conceptAtomAppearance: ConceptAtomAppearanceSchema,
  graphTrap: GraphTrapSchema,
  graphEdgeType: GraphEdgeTypeSchema,
  graphEdge: GraphEdgeSchema,
  knowledgeGraphPackage: KnowledgeGraphPackageSchema,
  lessonNode: LessonNodeSchema,
  exerciseItem: ExerciseItemSchema,
  exerciseSet: ExerciseSetSchema,
  exerciseSetAttempt: ExerciseSetAttemptSchema,
  photoGradeDraft: PhotoGradeDraftSchema,
  graphProgressionQuery: GraphProgressionQuerySchema,
  graphWorkDetail: GraphWorkDetailSchema,
  structuredReaderPack: StructuredReaderPackSchema,
  graphConceptNeighborhood: GraphConceptNeighborhoodSchema,
  crossSeriesMatchesQuery: CrossSeriesMatchesQuerySchema,
  crossSeriesMatches: CrossSeriesMatchesSchema,
  findAtomsQuery: FindAtomsQuerySchema,
  findAtomsResponse: FindAtomsResponseSchema,
  searchConceptsQuery: SearchConceptsQuerySchema,
  cleanSourceBundle: CleanSourceBundleSchema,
  workProfile: WorkProfileSchema,
  seriesGraph: SeriesGraphSchema,
  shelfBridge: ShelfBridgeSchema,
  materialLifecycleStatus: MaterialLifecycleStatusSchema,
  materialPreference: MaterialPreferenceSchema,
  materialPlaylistItem: MaterialPlaylistItemSchema,
  nextPriorityNote: NextPriorityNoteSchema,
  materialPlaylist: MaterialPlaylistSchema,
  playlistExtensionSuggestion: PlaylistExtensionSuggestionSchema,
  playlistChangeOp: PlaylistChangeOpSchema,
  playlistDiffPreview: PlaylistDiffPreviewSchema,
  curriculumProfile: CurriculumProfileSchema,
  standingPolicy: StandingPolicySchema,
  weeklyOverride: WeeklyOverrideSchema,
  effectivePlanningPolicy: EffectivePlanningPolicySchema,
  policyDiffEntry: PolicyDiffEntrySchema,
  policyTranslationProposal: PolicyTranslationProposalSchema,
  planSlot: PlanSlotSchema,
  planValidationIssue: PlanValidationIssueSchema,
  planValidationResult: PlanValidationResultSchema,
  weeklyPlanV2: WeeklyPlanV2Schema,
  lessonBrief: LessonBriefSchema,
  neutralAssessmentItem: NeutralAssessmentItemSchema,
  assessmentSet: AssessmentSetSchema,
  offlineTaskCard: OfflineTaskCardSchema,
  parentDiagnosisCard: ParentDiagnosisCardSchema,
  stageInterventionRecord: StageInterventionRecordSchema,
  unitCoverageLedger: UnitCoverageLedgerSchema,
  weeklyDeliveryBundle: WeeklyDeliveryBundleSchema,
  assessmentWeight: AssessmentWeightSchema,
} as const;

export type ContractName = keyof typeof ContractSchemas;
export type TeachingDialogue = Static<typeof TeachingDialogueSchema>;
export type TeachingRequest = Static<typeof TeachingRequestSchema>;
export type SessionMemory = Static<typeof SessionMemorySchema>;
export type MemoryScope = Static<typeof MemoryScope>;
export type MemorySource = Static<typeof MemorySource>;
export type CoursePackage = Static<typeof CoursePackageSchema>;
export type LearnerModel = Static<typeof LearnerModelSchema>;
export type LearningEvent = Static<typeof LearningEventSchema>;
export type LearningEvidence = Static<typeof LearningEvidenceSchema>;
export type TutorProfile = Static<typeof TutorProfileSchema>;
export type SessionPlan = Static<typeof SessionPlanSchema>;
export type ProviderCapability = Static<typeof ProviderCapabilitySchema>;
export type AICallTrace = Static<typeof AICallTraceSchema>;
export type ASRTranscript = Static<typeof ASRTranscriptSchema>;
