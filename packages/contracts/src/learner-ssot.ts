import { Type, type Static } from "@sinclair/typebox";

import { SourceAnchorSchema } from "./resource-index.js";

const Text = Type.String({ minLength: 1 });
const IsoDateTime = Type.String({ format: "date-time" });
const Count = Type.Integer({ minimum: 0 });

export const MasteryStatusSchema = Type.Union([
  Type.Literal("unknown"),
  Type.Literal("learning"),
  Type.Literal("unstable"),
  Type.Literal("mastered"),
  Type.Literal("review_due"),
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

export const DimensionalMasteryStateSchema = Type.Object({
  learnerId: Text,
  unitKey: Text,
  skillDimension: Text,
  status: MasteryStatusSchema,
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  repetition: RepetitionStateSchema,
  distinctSuccessQuestionIds: Type.Array(Text, { uniqueItems: true }),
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
