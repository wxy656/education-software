import { Type, type Static } from "@sinclair/typebox";

import {
  PedagogicalRoleSchema,
  PreparedAdaptationDraftSchema,
  PreparedMediaSliceSchema,
} from "./graph-protocol.js";
import { MasteryTierSchema } from "./knowledge-graph.js";
import { AssessmentWeightSchema } from "./practice.js";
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
  weekdayMinutes: Minutes,
  weekendMinutes: Minutes,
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

const WeeklySettings = {
  focusConceptIds: Type.Optional(Ids),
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

export const PlanSlotSchema = Type.Object({
  slotId: Text,
  dayIndex: Type.Integer({ minimum: 1, maximum: 7 }),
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
  crossSeriesHooks: Type.Optional(Type.Array(Type.Object({
    conceptId: Text,
    seriesId: Text,
    workId: Text,
    title: Text,
  }, Closed))),
  hasTimedAsr: Type.Optional(Type.Boolean()),
  guideMode: Type.Optional(Type.Union([
    Type.Literal("timed_asr"),
    Type.Literal("page_or_chapter_manual"),
  ])),
}, Closed);
export type LessonBrief = Static<typeof LessonBriefSchema>;

const Draft = PreparedAdaptationDraftSchema.properties;

export const NeutralAssessmentItemSchema = Type.Object({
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
  taskId: Text,
  kind: Type.Union([Type.Literal("paper"), Type.Literal("oral")]),
  slotId: Type.Optional(Text),
  conceptIds: Ids,
  instructions: Text,
  sourceAnchors: Type.Array(Anchor),
}, Closed);
export type OfflineTaskCard = Static<typeof OfflineTaskCardSchema>;

export const WeeklyDeliveryBundleSchema = Type.Object({
  plan: WeeklyPlanV2Schema,
  lessonBriefs: Type.Array(LessonBriefSchema),
  assessmentSet: AssessmentSetSchema,
  offlineTaskCards: Type.Array(OfflineTaskCardSchema),
}, Closed);
export type WeeklyDeliveryBundle = Static<typeof WeeklyDeliveryBundleSchema>;
