import { Type, type Static } from "@sinclair/typebox";

import {
  PedagogicalRoleSchema,
  PreparedAdaptationDraftSchema,
  PreparedMediaSliceSchema,
} from "./graph-protocol.js";
import { MasteryTierSchema } from "./knowledge-graph.js";
import { AssessmentWeightSchema, TaskTierSchema } from "./practice.js";
import { SourceAnchorSchema } from "./resource-index.js";

const Text = Type.String({ minLength: 1 });
const Count = Type.Integer({ minimum: 0 });
const Minutes = Type.Number({ minimum: 0 });
const Ids = Type.Array(Text, { uniqueItems: true });
const IsoDateTime = Type.String({ format: "date-time" });
const Closed = { additionalProperties: false } as const;
const Anchor = Type.Object(SourceAnchorSchema.properties, Closed);

export const CurriculumProfileSchema = Type.Object({
  curriculumId: Text,
  mainSeriesId: Text,
  tierByPedagogicalRole: Type.Partial(Type.Record(PedagogicalRoleSchema, MasteryTierSchema), Closed),
  conceptTierOverrides: Type.Optional(Type.Record(Text, MasteryTierSchema)),
}, Closed);
export type CurriculumProfile = Static<typeof CurriculumProfileSchema>;

const PlanningSettings = Type.Object({
  skillWeights: Type.Record(Text, Type.Number({ minimum: 0 })),
  seriesTargets: Type.Record(Text, Count),
  carryOverUnfinished: Type.Boolean(),
});

export const StandingPolicySchema = Type.Object({
  policyId: Text,
  kind: Type.Literal("standing"),
  curriculumId: Text,
  ...PlanningSettings.properties,
}, Closed);
export type StandingPolicy = Static<typeof StandingPolicySchema>;

export const StageFocusSchema = Type.Union([
  Type.Literal("regular"),
  Type.Literal("unit_assessment_sprint"),
  Type.Literal("remediation_focus"),
]);
export type StageFocus = Static<typeof StageFocusSchema>;

const WeeklySettings = {
  focusConceptIds: Type.Optional(Ids),
  stageFocus: Type.Optional(StageFocusSchema),
  focusThemeIds: Type.Optional(Ids),
  excludedWorkIds: Type.Optional(Ids),
  notes: Type.Optional(Text),
};

export const WeeklyOverrideSchema = Type.Object({
  policyId: Text,
  kind: Type.Literal("weekly_override"),
  curriculumId: Text,
  weekLabel: Text,
  ...Type.Partial(PlanningSettings).properties,
  ...WeeklySettings,
}, Closed);
export type WeeklyOverride = Static<typeof WeeklyOverrideSchema>;

export const EffectivePlanningPolicySchema = Type.Object({
  curriculumProfile: CurriculumProfileSchema,
  weekLabel: Text,
  ...PlanningSettings.properties,
  ...WeeklySettings,
}, Closed);
export type EffectivePlanningPolicy = Static<typeof EffectivePlanningPolicySchema>;

const PolicyValue = Type.Union([
  Text, Type.Number(), Type.Boolean(), Type.Record(Text, Type.Number()), Type.Array(Text),
]);

export const PolicyDiffEntrySchema = Type.Object({
  path: Text,
  before: Type.Optional(PolicyValue),
  after: Type.Optional(PolicyValue),
}, Closed);
export type PolicyDiffEntry = Static<typeof PolicyDiffEntrySchema>;

export const PolicyTranslationProposalSchema = Type.Object({
  mode: Type.Union([Type.Literal("llm"), Type.Literal("direct")]),
  proposedPolicy: Type.Union([StandingPolicySchema, WeeklyOverrideSchema]),
  diff: Type.Array(PolicyDiffEntrySchema),
  summary: Type.Optional(Text),
  groundedEntities: Type.Optional(Type.Array(Type.Object({
    kind: Text,
    id: Text,
    label: Text,
  }, Closed))),
  ambiguities: Type.Optional(Type.Array(Text)),
}, Closed);
export type PolicyTranslationProposal = Static<typeof PolicyTranslationProposalSchema>;

export const UnlockAfterEvidenceSchema = Type.Object({
  conceptId: Text,
  skillDimension: Text,
  minElapsedHours: Type.Number({ minimum: 0 }),
  requiredAspect: Type.Optional(Text),
}, Closed);
export type UnlockAfterEvidence = Static<typeof UnlockAfterEvidenceSchema>;

const TaskSettings = {
  taskTier: Type.Optional(TaskTierSchema),
  unlockAfterAtomIds: Type.Optional(Ids),
  unlockAfterEvidence: Type.Optional(UnlockAfterEvidenceSchema),
};

export const PlanSlotSchema = Type.Object({
  slotId: Text,
  dayIndex: Type.Optional(Type.Integer({ minimum: 1, maximum: 7 })),
  sequenceOrder: Type.Optional(Type.Integer({ minimum: 1 })),
  ...TaskSettings,
  workId: Text,
  atomId: Text,
  seriesId: Type.Optional(Text),
  activityKind: Type.Optional(Type.Union([
    Type.Literal("teach"),
    Type.Literal("practice"),
    Type.Literal("review_clip"),
    Type.Literal("read"),
    Type.Literal("quiz"),
    Type.Literal("assessment"),
    Type.Literal("offline_task"),
  ])),
  focusConceptIds: Type.Optional(Ids),
  isCarryover: Type.Optional(Type.Boolean()),
  playback: Type.Optional(Type.Object({ startMs: Count, endMs: Count }, Closed)),
  estimatedMinutes: Minutes,
  rationale: Text,
}, Closed);
export type PlanSlot = Static<typeof PlanSlotSchema>;

export const PlanValidationIssueSchema = Type.Object({
  severity: Type.Union([Type.Literal("blocking_error"), Type.Literal("coverage_warning")]),
  code: Text,
  message: Text,
  slotId: Type.Optional(Text),
  conceptId: Type.Optional(Text),
}, Closed);
export type PlanValidationIssue = Static<typeof PlanValidationIssueSchema>;

export const PlanValidationResultSchema = Type.Object({
  valid: Type.Boolean(),
  issues: Type.Array(PlanValidationIssueSchema),
  conflictDiagnosis: Type.Optional(Type.Array(Text)),
}, Closed);
export type PlanValidationResult = Static<typeof PlanValidationResultSchema>;

export const WeeklyPlanV2Schema = Type.Object({
  planId: Text,
  curriculumId: Text,
  weekLabel: Text,
  status: Type.Union([
    Type.Literal("draft"), Type.Literal("approved"), Type.Literal("active"), Type.Literal("completed"),
  ]),
  slots: Type.Array(PlanSlotSchema),
  generatedAt: IsoDateTime,
  publishedAt: Type.Optional(IsoDateTime),
}, Closed);
export type WeeklyPlanV2 = Static<typeof WeeklyPlanV2Schema>;

export const LessonBriefSchema = Type.Object({
  slotId: Text,
  workId: Text,
  atomId: Text,
  title: Type.Optional(Text),
  conceptIds: Ids,
  trapIds: Type.Optional(Ids),
  objectives: Type.Array(Text),
  sourceAnchors: Type.Array(Anchor),
  storyContinuity: Type.Optional(Type.Object({
    prevWorkId: Type.Optional(Text),
    prevTitle: Type.Optional(Text),
    recapCue: Type.Optional(Text),
  }, Closed)),
  postVideoCheckItemIds: Type.Optional(Ids),
  crossSeriesHooks: Type.Optional(Type.Array(Type.Object({
    conceptId: Text,
    seriesId: Text,
    workId: Text,
    title: Text,
    atomId: Type.Optional(Text),
    teacherCue: Type.Optional(Text),
    relationType: Type.Optional(Text),
    conditionAtomIds: Type.Optional(Ids),
  }, Closed))),
  topologyNotes: Type.Optional(Type.Array(Type.Object({
    edgeType: Type.Union([
      Type.Literal("requires"), Type.Literal("extends"), Type.Literal("confusable_with"),
      Type.Literal("polysemy_link"), Type.Literal("combines_with"),
    ]),
    fromConceptId: Text,
    toConceptId: Text,
    note: Text,
  }, Closed))),
  lookaheadFocus: Type.Optional(Type.Array(Type.Object({
    conceptId: Text,
    upcomingWorkId: Text,
    upcomingTitle: Type.Optional(Text),
    note: Text,
  }, Closed))),
  dynamicInterventionNotes: Type.Optional(Type.Array(Text)),
  hasTimedAsr: Type.Optional(Type.Boolean()),
  guideMode: Type.Optional(Type.Union([
    Type.Literal("timed_asr"),
    Type.Literal("page_or_chapter_manual"),
  ])),
}, Closed);
export type LessonBrief = Static<typeof LessonBriefSchema>;

const Draft = PreparedAdaptationDraftSchema.properties;

export const NeutralAssessmentItemSchema = Type.Object({
  ...TaskSettings,
  verificationAspect: Type.Optional(Text),
  itemId: Text,
  atomId: Text,
  workId: Type.Optional(Text),
  seriesId: Type.Optional(Text),
  // Day 8 defers verification to the following week without dropping the item.
  scheduledAfterDay: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
  conceptIds: Ids,
  trapIds: Type.Optional(Ids),
  skillDimension: Text,
  interactionFormId: Text,
  prompt: Text,
  passage: Type.Optional(Text),
  conflictFlag: Type.Optional(Type.Boolean()),
  sourceAnchor: Anchor,
  audioRelPath: Draft.audioRelPath,
  imageRelPath: Draft.imageRelPath,
  options: Type.Optional(Draft.options),
  correctOptionIds: Type.Optional(Draft.correctOptionIds),
  expectedResponse: Type.Optional(Text),
  assessmentWeight: Type.Optional(AssessmentWeightSchema),
  preparedMediaSlices: Type.Optional(Type.Array(PreparedMediaSliceSchema)),
}, Closed);
export type NeutralAssessmentItem = Static<typeof NeutralAssessmentItemSchema>;

export const AssessmentSetSchema = Type.Object({
  assessmentSetId: Text,
  items: Type.Array(NeutralAssessmentItemSchema),
}, Closed);
export type AssessmentSet = Static<typeof AssessmentSetSchema>;

export const OfflineTaskCardSchema = Type.Object({
  ...TaskSettings,
  skillDimension: Type.Optional(Text),
  interactionFormId: Type.Optional(Text),
  taskId: Text,
  kind: Type.Union([Type.Literal("paper"), Type.Literal("oral")]),
  slotId: Type.Optional(Text),
  conceptIds: Ids,
  instructions: Text,
  sourceAnchors: Type.Array(Anchor),
}, Closed);
export type OfflineTaskCard = Static<typeof OfflineTaskCardSchema>;

export const UnitCoverageStatusSchema = Type.Union([
  Type.Literal("taught"),
  Type.Literal("scheduled_for_check"),
  Type.Literal("verified"),
]);
export type UnitCoverageStatus = Static<typeof UnitCoverageStatusSchema>;

export const UnitCoverageCellSchema = Type.Object({
  relatedBridgeHint: Type.Optional(Text),
  conceptId: Text,
  displayText: Text,
  skillDimension: Text,
  aspect: Type.Optional(Text),
  status: UnitCoverageStatusSchema,
}, Closed);
export type UnitCoverageCell = Static<typeof UnitCoverageCellSchema>;

export const UnitCoverageLedgerSchema = Type.Object({
  workId: Text,
  unitTitle: Text,
  stageProgressLabel: Type.Optional(Text),
  cells: Type.Array(UnitCoverageCellSchema),
  summary: Type.Object({
    total: Count,
    taught: Count,
    scheduledForCheck: Count,
    verified: Count,
  }, Closed),
}, Closed);
export type UnitCoverageLedger = Static<typeof UnitCoverageLedgerSchema>;

export const InterventionActionSchema = Type.Union([
  Type.Literal("defer_to_lookahead"),
  Type.Literal("activate_reserve"),
  Type.Literal("embed_light_probe"),
  Type.Literal("advance_remediation_round"),
  Type.Literal("close_misconception"),
  Type.Literal("escalate_to_parent"),
]);
export type InterventionAction = Static<typeof InterventionActionSchema>;

export const ThreeAxisDiagnosisSchema = Type.Object({
  errorNature: Text,
  weakSkillAspect: Text,
  knowledgeCause: Text,
}, Closed);
export type ThreeAxisDiagnosis = Static<typeof ThreeAxisDiagnosisSchema>;

export const StageInterventionRecordSchema = Type.Object({
  interventionId: Text,
  learnerId: Text,
  planId: Text,
  action: InterventionActionSchema,
  conceptId: Text,
  misconceptionId: Type.Optional(Text),
  targetAtomId: Type.Optional(Text),
  targetWorkId: Type.Optional(Text),
  activatedItemIds: Type.Optional(Ids),
  nextLessonNote: Type.Optional(Text),
  diagnosis: Type.Optional(ThreeAxisDiagnosisSchema),
  newApproach: Type.Optional(Text),
  rationale: Type.Optional(Text),
  status: Type.Union([Type.Literal("active"), Type.Literal("applied"), Type.Literal("dismissed")]),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
}, Closed);
export type StageInterventionRecord = Static<typeof StageInterventionRecordSchema>;

export const ParentDiagnosisCardSchema = Type.Object({
  cardId: Text,
  learnerId: Text,
  conceptId: Text,
  misconceptionId: Text,
  weakSkillAspect: Text,
  summary: Text,
  triedRounds: Type.Array(Type.Object({
    round: Type.Integer({ minimum: 1 }),
    approach: Text,
    outcome: Text,
  }, Closed)),
  suggestedParentActions: Type.Array(Text),
  status: Type.Union([Type.Literal("pending"), Type.Literal("acknowledged"), Type.Literal("resolved")]),
  createdAt: IsoDateTime,
  acknowledgedAt: Type.Optional(IsoDateTime),
}, Closed);
export type ParentDiagnosisCard = Static<typeof ParentDiagnosisCardSchema>;

export const WeeklyDeliveryBundleSchema = Type.Object({
  unitCoverage: Type.Optional(UnitCoverageLedgerSchema),
  stageFocus: Type.Optional(StageFocusSchema),
  plan: WeeklyPlanV2Schema,
  lessonBriefs: Type.Array(LessonBriefSchema),
  assessmentSet: AssessmentSetSchema,
  offlineTaskCards: Type.Array(OfflineTaskCardSchema),
}, Closed);
export type WeeklyDeliveryBundle = Static<typeof WeeklyDeliveryBundleSchema>;

export const MaterialLifecycleStatusSchema = Type.Union([
  Type.Literal("active"), Type.Literal("paused"), Type.Literal("available"),
]);
export type MaterialLifecycleStatus = Static<typeof MaterialLifecycleStatusSchema>;

export const MaterialPreferenceSchema = Type.Partial(Type.Object({
  autoPlayAudio: Type.Boolean(),
  showChineseGloss: Type.Boolean(),
  videoPlaybackMode: Type.Union([Type.Literal("continuous_manual_stop"), Type.Literal("episode_intensive")]),
  readerPlaybackMode: Type.Union([Type.Literal("auto_turn"), Type.Literal("repeat_page"), Type.Literal("manual")]),
  trackCoreObjectives: Type.Boolean(),
  trackFormalErrors: Type.Boolean(),
  trackExplicitStuckMarks: Type.Boolean(),
  trackListeningErrors: Type.Boolean(),
  trackOralCheckIssues: Type.Boolean(),
}), Closed);
export type MaterialPreference = Static<typeof MaterialPreferenceSchema>;

export const MaterialPlaylistItemSchema = Type.Object({
  workId: Text, atomId: Type.Optional(Text), order: Count,
  status: Type.Optional(Type.Union([
    Type.Literal("pending"), Type.Literal("not_started"), Type.Literal("in_progress"), Type.Literal("completed"),
    Type.Literal("external_completed"), Type.Literal("skipped"),
  ])),
  addedAt: Type.Optional(IsoDateTime),
}, Closed);
export type MaterialPlaylistItem = Static<typeof MaterialPlaylistItemSchema>;

export const NextPriorityNoteSchema = Type.Object({
  setAt: IsoDateTime, note: Type.Optional(Text), expiresAfterSingleSession: Type.Boolean(),
}, Closed);
export type NextPriorityNote = Static<typeof NextPriorityNoteSchema>;

const Priority = Type.Union([NextPriorityNoteSchema, Type.Null()]);
export const MaterialPlaylistSchema = Type.Object({
  learnerId: Text, subjectId: Text, seriesId: Text, status: MaterialLifecycleStatusSchema,
  items: Type.Array(MaterialPlaylistItemSchema),
  cursorWorkId: Type.Optional(Text), cursorAtomId: Type.Optional(Text),
  nextPriority: Type.Optional(Priority), preferences: MaterialPreferenceSchema,
  lastStudiedAt: Type.Optional(IsoDateTime), version: Count, updatedAt: IsoDateTime,
}, Closed);
export type MaterialPlaylist = Static<typeof MaterialPlaylistSchema>;

export const PlaylistExtensionSuggestionSchema = Type.Object({
  seriesId: Text, suggestedWorkIds: Ids, count: Count, reason: Text,
}, Closed);
export type PlaylistExtensionSuggestion = Static<typeof PlaylistExtensionSuggestionSchema>;

const ItemKey = { workId: Text, atomId: Type.Optional(Text) };
export const PlaylistChangeOpSchema = Type.Union([
  Type.Object({ op: Type.Literal("add"), item: MaterialPlaylistItemSchema }, Closed),
  Type.Object({ op: Type.Literal("remove"), ...ItemKey }, Closed),
  Type.Object({ op: Type.Literal("reorder"), ...ItemKey, order: Count }, Closed),
  Type.Object({ op: Type.Literal("status"), status: MaterialLifecycleStatusSchema }, Closed),
  Type.Object({ op: Type.Literal("priority"), nextPriority: Priority }, Closed),
  Type.Object({ op: Type.Literal("preference"), preferences: MaterialPreferenceSchema }, Closed),
]);
export type PlaylistChangeOp = Static<typeof PlaylistChangeOpSchema>;

export const PlaylistDiffPreviewSchema = Type.Object({
  seriesId: Text, baseVersion: Count, operations: Type.Array(PlaylistChangeOpSchema), reason: Text,
}, Closed);
export type PlaylistDiffPreview = Static<typeof PlaylistDiffPreviewSchema>;
