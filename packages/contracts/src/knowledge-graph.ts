import { Type, type Static } from "@sinclair/typebox";

import { SourceAnchorSchema, VerificationStatusSchema } from "./resource-index.js";

const Text = Type.String({ minLength: 1 });
const DayIndex = Type.Integer({ minimum: 1, maximum: 7 });
const Count = Type.Integer({ minimum: 0 });
const IsoDateTime = Type.String({ format: "date-time" });

export const MasteryTierSchema = Type.Union([
  Type.Literal("tier1_productive"),
  Type.Literal("tier2_receptive"),
  Type.Literal("tier3_exposure"),
]);
export type MasteryTier = Static<typeof MasteryTierSchema>;

export const TrackStrategySchema = Type.Union([
  Type.Literal("sequential_backbone"),
  Type.Literal("align_to_backbone"),
  Type.Literal("sequential_with_filter"),
]);
export type TrackStrategy = Static<typeof TrackStrategySchema>;

export const KnownTrapSchema = Type.Object({
  trapId: Text,
  description: Text,
  exampleWrong: Type.Optional(Text),
  exampleRight: Type.Optional(Text),
  remediationGuidance: Type.Optional(Text),
  evidenceAnchors: Type.Optional(Type.Array(SourceAnchorSchema)),
});
export type KnownTrap = Static<typeof KnownTrapSchema>;

export const CanonicalKnowledgeUnitSchema = Type.Object({
  unitKey: Text,
  subjectId: Text,
  curriculumId: Type.Optional(Text),
  unitId: Type.Optional(Text),
  unitType: Text,
  displayText: Text,
  meaningBrief: Type.Optional(Text),
  tier: MasteryTierSchema,
  expectedSkills: Type.Array(Text),
  knownTraps: Type.Array(KnownTrapSchema),
  canonicalExamples: Type.Optional(Type.Array(Text)),
  sourceAnchors: Type.Optional(Type.Array(SourceAnchorSchema)),
  trustStatus: Type.Optional(VerificationStatusSchema),
});
export type CanonicalKnowledgeUnit = Static<typeof CanonicalKnowledgeUnitSchema>;

export const MaterialCardSchema = Type.Object({
  cardId: Text,
  assetId: Text,
  trackId: Text,
  trackStrategy: TrackStrategySchema,
  title: Text,
  difficultyBand: Type.Optional(Text),
  estimatedMinutes: Type.Number({ minimum: 0 }),
  topics: Type.Array(Text),
  matchedUnitRefs: Type.Array(Type.Object({
    unitKey: Text,
    hitCount: Count,
    sampleAnchors: Type.Array(SourceAnchorSchema),
  })),
  extractedTier2Units: Type.Array(Type.Object({
    unitKey: Text,
    displayText: Text,
    anchor: SourceAnchorSchema,
  })),
  trustStatus: Type.Optional(VerificationStatusSchema),
});
export type MaterialCard = Static<typeof MaterialCardSchema>;

export const CadenceConfigSchema = Type.Object({
  cadenceId: Text,
  curriculumId: Text,
  weekDays: Type.Array(DayIndex, { uniqueItems: true }),
  slotsPerDay: Count,
  trackQuotas: Type.Record(Text, Count),
  scoringWeights: Type.Object({
    currentBackbone: Type.Number({ minimum: 0 }),
    rollingReview: Type.Number({ minimum: 0 }),
    topicRelevance: Type.Number({ minimum: 0 }),
    difficultyPenalty: Type.Number({ minimum: 0 }),
  }),
  fallbackMinScore: Type.Number(),
});
export type CadenceConfig = Static<typeof CadenceConfigSchema>;

export const ActiveKnowledgeWindowSchema = Type.Object({
  tier1FocusKeys: Type.Array(Text),
  tier2FreshKeys: Type.Array(Text),
  rollingReviewKeys: Type.Array(Text),
  referenceTrapIds: Type.Array(Text),
});
export type ActiveKnowledgeWindow = Static<typeof ActiveKnowledgeWindowSchema>;

export const WeeklyPlanSchema = Type.Object({
  planId: Text,
  curriculumId: Text,
  weekLabel: Text,
  status: Type.Union([
    Type.Literal("draft"),
    Type.Literal("approved"),
    Type.Literal("active"),
    Type.Literal("completed"),
  ]),
  scheduledItems: Type.Array(Type.Object({
    slotId: Text,
    dayIndex: DayIndex,
    trackId: Text,
    cardId: Text,
    activityType: Type.Union([
      Type.Literal("watch_lesson"),
      Type.Literal("listening_drill"),
      Type.Literal("reading_session"),
      Type.Literal("planned_practice"),
      Type.Literal("unit_assessment"),
    ]),
    rationale: Text,
  })),
  activeKnowledgeWindow: ActiveKnowledgeWindowSchema,
  createdAt: Type.Optional(IsoDateTime),
  approvedAt: Type.Optional(IsoDateTime),
});
export type WeeklyPlan = Static<typeof WeeklyPlanSchema>;
