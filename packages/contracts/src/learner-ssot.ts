import { Type, type Static } from "@sinclair/typebox";

import { MasteryTierSchema } from "./knowledge-graph.js";
import { MaterialCategorySchema } from "./subject-adapter.js";
import { SourceAnchorSchema } from "./resource-index.js";

const Text = Type.String({ minLength: 1 });
const IsoDateTime = Type.String({ format: "date-time" });
const Count = Type.Integer({ minimum: 0 });

const Ids = Type.Array(Text, { uniqueItems: true });

export const IndependenceSchema = Type.Union([
  Type.Literal("independent"), Type.Literal("hinted"), Type.Literal("guided"),
]);
export type Independence = Static<typeof IndependenceSchema>;

export const ReviewEvidenceSourceSchema = Type.Union([
  Type.Literal("ai_oral_evaluated"), Type.Literal("offline_photo_graded"),
  Type.Literal("self_rating"), Type.Literal("unprompted_recall"), Type.Literal("human_verified"),
  Type.Literal("validated_quiz"), Type.Literal("assisted_correct"), Type.Literal("tutor_followup"),
  Type.Literal("parent_offline_graded"),
]);
export type ReviewEvidenceSource = Static<typeof ReviewEvidenceSourceSchema>;

export const ErrorKindSchema = Type.Union([Type.Literal("concept_or_modeling"), Type.Literal("careless_calculation")]);
export type ErrorKind = Static<typeof ErrorKindSchema>;

export const VerificationFields = {
  evidenceSource: Type.Optional(ReviewEvidenceSourceSchema),
  sense: Type.Optional(Text),
  materialCategory: Type.Optional(MaterialCategorySchema),
  errorKind: Type.Optional(ErrorKindSchema),
  interactionFormId: Type.Optional(Text),
  independence: Type.Optional(IndependenceSchema),
  verificationAspect: Type.Optional(Text),
};

export const ErrorNatureSchema = Type.Union([
  Type.Literal("slip"), Type.Literal("not_acquired"), Type.Literal("forgetting"),
  Type.Literal("persistent_weakness"), Type.Literal("context_dependent"), Type.Literal("hint_dependent"),
]);
export type ErrorNature = Static<typeof ErrorNatureSchema>;

export const MisconceptionStatusSchema = Type.Union([
  Type.Literal("active"), Type.Literal("probe_pending"), Type.Literal("resolved"), Type.Literal("escalated"),
]);
export type MisconceptionStatus = Static<typeof MisconceptionStatusSchema>;

export const MasteryStatusSchema = Type.Union([
  Type.Literal("unknown"),
  Type.Literal("learning"),
  Type.Literal("unstable"),
  Type.Literal("mastered"),
  Type.Literal("review_due"),
  Type.Literal("cross_day_extracted_stable"),
]);
export type MasteryStatus = Static<typeof MasteryStatusSchema>;

export const RepetitionStateSchema = Type.Object({
  stabilityDays: Type.Number({ minimum: 0 }),
  reviewCount: Count,
  lapseCount: Count,
  lastReviewAt: Type.Optional(IsoDateTime),
  nextReviewAt: Type.Optional(IsoDateTime),
});
export type RepetitionState = Static<typeof RepetitionStateSchema>;

export const AspectMasteryStateSchema = Type.Object({
  status: MasteryStatusSchema,
  passedCount: Count,
  distinctQuestionIds: Ids,
  distinctWorkIds: Ids,
  firstSuccessAt: Type.Optional(IsoDateTime),
  lastSuccessAt: Type.Optional(IsoDateTime),
});
export type AspectMasteryState = Static<typeof AspectMasteryStateSchema>;

export const HumanOverrideRecordSchema = Type.Object({
  confirmedAt: IsoDateTime, confirmedBy: Type.Optional(Text), note: Type.Optional(Text),
  pauseReviewReminders: Type.Boolean(), revokedAt: Type.Optional(IsoDateTime),
});
export type HumanOverrideRecord = Static<typeof HumanOverrideRecordSchema>;

export const ReviewPoolKindSchema = Type.Union([
  Type.Literal("exposed_material_pool"), Type.Literal("pending_spot_check"), Type.Literal("review_queue"),
  Type.Literal("graduated"), Type.Literal("paused_by_human"),
]);
export type ReviewPoolKind = Static<typeof ReviewPoolKindSchema>;

export const ConceptDimensionTriStateSchema = Type.Object({
  conceptId: Text, sense: Type.Optional(Text), skillDimension: Text,
  teachingObjective: Type.Object({
    required: Type.Boolean(), requiredBySeriesIds: Ids, tier: Type.Optional(MasteryTierSchema),
  }),
  masteryEvidence: Type.Object({
    status: MasteryStatusSchema, formalVerified: Type.Boolean(), crossDayExtractedStable: Type.Boolean(),
    humanOverride: Type.Optional(HumanOverrideRecordSchema), sources: Type.Array(ReviewEvidenceSourceSchema),
    confidence: Type.Number({ minimum: 0, maximum: 1 }), distinctWorks: Ids,
    inheritedFromSeriesIds: Type.Optional(Ids),
  }),
  reviewState: Type.Object({
    pool: ReviewPoolKindSchema, dueAt: Type.Optional(IsoDateTime), priorityScore: Type.Optional(Type.Number()),
    estimatedSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), suppressedByHumanOverride: Type.Boolean(),
  }),
});
export type ConceptDimensionTriState = Static<typeof ConceptDimensionTriStateSchema>;

export const DimensionalMasteryStateSchema = Type.Object({
  sense: Type.Optional(Text),
  unpromptedStreakCount: Type.Optional(Count),
  lastUnpromptedSuccessAt: Type.Optional(IsoDateTime),
  unpromptedSuccessTimestamps: Type.Optional(Type.Array(IsoDateTime)),
  evidenceSources: Type.Optional(Type.Array(ReviewEvidenceSourceSchema)),
  humanOverride: Type.Optional(HumanOverrideRecordSchema),
  manualRemovedFromReview: Type.Optional(Type.Boolean()),
  graduatedAt: Type.Optional(IsoDateTime),
  learnerId: Text,
  unitKey: Text,
  skillDimension: Text,
  status: MasteryStatusSchema,
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  repetition: RepetitionStateSchema,
  distinctSuccessQuestionIds: Ids,
  firstIndependentSuccessAt: Type.Optional(IsoDateTime),
  distinctSuccessWorkIds: Type.Optional(Ids),
  aspectStates: Type.Optional(Type.Record(Text, AspectMasteryStateSchema)),
  evidenceIds: Type.Array(Text),
  updatedAt: IsoDateTime,
});
export type DimensionalMasteryState = Static<typeof DimensionalMasteryStateSchema>;

export const MisconceptionRecordSchema = Type.Object({
  misconceptionId: Text,
  learnerId: Text,
  unitKey: Text,
  trapId: Type.Optional(Text),
  patternSummary: Text,
  occurrenceCount: Type.Integer({ minimum: 1 }),
  sourceAnchors: Type.Array(SourceAnchorSchema),
  effectiveRemediationNote: Type.Optional(Text),
  lastOccurredAt: IsoDateTime,
  errorNature: Type.Optional(ErrorNatureSchema),
  weakSkillAspect: Type.Optional(Text),
  knowledgeCause: Type.Optional(Text),
  remediationRound: Type.Optional(Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2)])),
  triedApproaches: Type.Optional(Ids),
  status: Type.Optional(MisconceptionStatusSchema),
  resolvedAt: Type.Optional(IsoDateTime),
});
export type MisconceptionRecord = Static<typeof MisconceptionRecordSchema>;

export const ObservationChannelSchema = Type.Union([
  Type.Literal("companion_voice"),
  Type.Literal("paper_homework"),
  Type.Literal("external_app_log"),
]);
export type ObservationChannel = Static<typeof ObservationChannelSchema>;

export const ObservationPolaritySchema = Type.Union([
  Type.Literal("positive_signal"),
  Type.Literal("hesitation_or_hint"),
  Type.Literal("confirmed_gap"),
]);
export type ObservationPolarity = Static<typeof ObservationPolaritySchema>;

export const TeachingObservationSchema = Type.Object({
  ...VerificationFields,
  observationId: Text,
  learnerId: Text,
  sessionId: Type.Optional(Text),
  channel: ObservationChannelSchema,
  unitKey: Text,
  skillDimension: Type.Optional(Text),
  polarity: ObservationPolaritySchema,
  note: Text,
  anchor: Type.Optional(SourceAnchorSchema),
  createdAt: IsoDateTime,
});
export type TeachingObservation = Static<typeof TeachingObservationSchema>;
