import { Type, type Static } from "@sinclair/typebox";

import {
  VerificationFields,
  ErrorKindSchema,
  DimensionalMasteryStateSchema,
  type MisconceptionRecord,
  MisconceptionRecordSchema,
  ObservationChannelSchema,
  ObservationPolaritySchema,
} from "./learner-ssot.js";
import type {
  ParentDiagnosisCard, StageInterventionRecord, StandingPolicy, WeeklyDeliveryBundle, WeeklyOverride,
} from "./planning-protocol.js";
import { AssessmentWeightSchema } from "./practice.js";
import { SourceAnchorSchema } from "./resource-index.js";

const Text = Type.String({ minLength: 1 });
const Ids = Type.Array(Text, { uniqueItems: true });
const IsoDateTime = Type.String({ format: "date-time" });
const Closed = { additionalProperties: false } as const;
const Anchor = Type.Object(SourceAnchorSchema.properties, Closed);

export const AtomProgressStatusSchema = Type.Union([
  Type.Literal("not_started"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("external_completed"),
]);
export type AtomProgressStatus = Static<typeof AtomProgressStatusSchema>;

export const AtomProgressRecordSchema = Type.Object({
  learnerId: Text,
  atomId: Text,
  workId: Type.Optional(Text),
  seriesId: Type.Optional(Text),
  status: AtomProgressStatusSchema,
  positionMs: Type.Optional(Type.Integer({ minimum: 0 })),
  page: Type.Optional(Text),
  note: Type.Optional(Text),
  updatedAt: IsoDateTime,
}, Closed);
export type AtomProgressRecord = Static<typeof AtomProgressRecordSchema>;

export const ExposedWorkRecordSchema = Type.Object({
  learnerId: Text,
  workId: Text,
  seriesId: Type.Optional(Text),
  source: Type.Optional(Type.Union([
    Type.Literal("planned_session"),
    Type.Literal("adhoc_companion"),
    Type.Literal("living_room_watch"),
    Type.Literal("offline_checkin"),
    Type.Literal("practice_app"),
  ])),
  exposedAt: IsoDateTime,
}, Closed);
export type ExposedWorkRecord = Static<typeof ExposedWorkRecordSchema>;

export const SeriesCursorRecordSchema = Type.Object({
  learnerId: Text,
  seriesId: Text,
  nextWorkId: Text,
  nextAtomId: Type.Optional(Text),
  updatedAt: IsoDateTime,
}, Closed);
export type SeriesCursorRecord = Static<typeof SeriesCursorRecordSchema>;

export const LearnerCustomConceptSchema = Type.Object({
  conceptId: Type.String({ pattern: "^custom:[a-z0-9][a-z0-9_:-]*$" }),
  learnerId: Text,
  displayText: Text,
  meaningBrief: Type.Optional(Text),
  subjectId: Type.Optional(Text),
  mappedCanonicalId: Type.Optional(Text),
  note: Type.Optional(Text),
  sourceAnchor: Type.Optional(Anchor),
  createdAt: IsoDateTime,
}, Closed);
export type LearnerCustomConcept = Static<typeof LearnerCustomConceptSchema>;

export const EvidenceReportSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("practice_attempt"),
    attemptId: Text,
    bankId: Text,
    questionId: Text,
    conceptIds: Type.Array(Text, { minItems: 1, uniqueItems: true }),
    atomId: Type.Optional(Text),
    trapIds: Type.Optional(Ids),
    skillDimension: Text,
    isCorrect: Type.Boolean(),
    submittedAt: IsoDateTime,
    ...VerificationFields,
    assessmentWeight: Type.Optional(AssessmentWeightSchema),
    sourceAnchor: Type.Optional(Anchor),
  }, Closed),
  Type.Object({
    kind: Type.Literal("observation"),
    ...VerificationFields,
    conceptId: Text,
    channel: ObservationChannelSchema,
    polarity: ObservationPolaritySchema,
    note: Text,
    skillDimension: Type.Optional(Text),
    trapId: Type.Optional(Text),
    atomId: Type.Optional(Text),
    sessionId: Type.Optional(Text),
    anchor: Type.Optional(Anchor),
    createdAt: Type.Optional(IsoDateTime),
  }, Closed),
]);
export type EvidenceReport = Static<typeof EvidenceReportSchema>;

export const LearnerSnapshotQuerySchema = Type.Object({
  learnerId: Text,
  conceptIds: Type.Optional(Ids),
  seriesIds: Type.Optional(Ids),
  skillDimensions: Type.Optional(Ids),
  reviewDueBy: Type.Optional(IsoDateTime),
}, Closed);
export type LearnerSnapshotQuery = Static<typeof LearnerSnapshotQuerySchema>;

const ConceptMastery = Type.Object({
  ...Type.Omit(DimensionalMasteryStateSchema, ["unitKey"]).properties,
  conceptId: Text,
}, Closed);

const ConceptMisconception = Type.Object({
  ...Type.Omit(MisconceptionRecordSchema, ["unitKey", "sourceAnchors"]).properties,
  conceptId: Text,
  sourceAnchors: Type.Array(Anchor),
}, Closed);

export const LearnerSnapshotSchema = Type.Object({
  learnerId: Text,
  mastery: Type.Array(ConceptMastery),
  misconceptions: Type.Array(ConceptMisconception),
  atomProgress: Type.Array(AtomProgressRecordSchema),
  exposedWorks: Type.Array(ExposedWorkRecordSchema),
  seriesCursors: Type.Array(SeriesCursorRecordSchema),
  customConcepts: Type.Array(LearnerCustomConceptSchema),
}, Closed);
export type LearnerSnapshot = Static<typeof LearnerSnapshotSchema>;

type PlanningPolicy = StandingPolicy | WeeklyOverride;

export interface MisconceptionRemediationPatch {
  errorNature?: MisconceptionRecord["errorNature"];
  weakSkillAspect?: string;
  knowledgeCause?: string;
  remediationRound?: 0 | 1 | 2;
  triedApproach?: string;
  status?: MisconceptionRecord["status"];
  resolvedAt?: string;
}

export interface EvidenceProtocolClient {
  // Retrying a practice attempt with the same attemptId must not reapply its evidence.
  recordEvidence(learnerId: string, report: EvidenceReport): Promise<void>;
  updateProgress(record: AtomProgressRecord): Promise<void>;
  markExposedWork(record: ExposedWorkRecord): Promise<void>;
  updateSeriesCursor(record: SeriesCursorRecord): Promise<void>;
  logCustomConcept(concept: LearnerCustomConcept): Promise<void>;
  queryLearnerSnapshot(query: LearnerSnapshotQuery): Promise<LearnerSnapshot>;
  savePolicy(learnerId: string, policy: PlanningPolicy): Promise<void>;
  getPolicy(learnerId: string, policyId: string): Promise<PlanningPolicy | null>;
  listPolicies(learnerId: string): Promise<PlanningPolicy[]>;
  saveWeeklyDelivery(learnerId: string, delivery: WeeklyDeliveryBundle): Promise<void>;
  // Apply both writes in one transaction for publications with an approved policy.
  savePlanningPublication?(learnerId: string, policy: PlanningPolicy, delivery: WeeklyDeliveryBundle): Promise<void>;
  getWeeklyDelivery(learnerId: string, planId: string): Promise<WeeklyDeliveryBundle | null>;
  getActiveWeeklyDelivery(learnerId: string): Promise<WeeklyDeliveryBundle | null>;
  listWeeklyDeliveries(learnerId: string): Promise<WeeklyDeliveryBundle[]>;
  saveStageIntervention?(record: StageInterventionRecord): Promise<void>;
  listStageInterventions?(learnerId: string, filters?: {
    planId?: string; status?: StageInterventionRecord["status"];
  }): Promise<StageInterventionRecord[]>;
  saveParentDiagnosisCard?(card: ParentDiagnosisCard): Promise<void>;
  listParentDiagnosisCards?(learnerId: string, filters?: {
    status?: ParentDiagnosisCard["status"];
  }): Promise<ParentDiagnosisCard[]>;
  acknowledgeParentDiagnosisCard?(
    learnerId: string, cardId: string, status: "acknowledged" | "resolved", acknowledgedAt?: string,
  ): Promise<ParentDiagnosisCard | null>;
  updateMisconceptionRemediation?(
    learnerId: string, misconceptionId: string, patch: MisconceptionRemediationPatch,
  ): Promise<void>;
}

export const LookupSignalLevelSchema = Type.Union([
  Type.Literal("quick_lookup"), Type.Literal("lookup_weak_signal"), Type.Literal("explicit_stuck"),
]);
export type LookupSignalLevel = Static<typeof LookupSignalLevelSchema>;

export const WordLookupEventSchema = Type.Object({
  lookupId: Text, learnerId: Text, workId: Text,
  pageNumber: Type.Optional(Type.Integer({ minimum: 0 })), tokenIndex: Type.Optional(Type.Integer({ minimum: 0 })),
  surfaceText: Text, conceptId: Type.Optional(Text), signalLevel: LookupSignalLevelSchema,
  lookupCount: Type.Optional(Type.Integer({ minimum: 1 })), createdAt: IsoDateTime,
}, Closed);
export type WordLookupEvent = Static<typeof WordLookupEventSchema>;

export const WorksheetGradingStatusSchema = Type.Union([
  Type.Literal("completed_ungraded"), Type.Literal("graded_with_errors"), Type.Literal("human_graded_all_correct"),
]);
export type WorksheetGradingStatus = Static<typeof WorksheetGradingStatusSchema>;

export const WorksheetGradingRecordSchema = Type.Object({
  gradingId: Text, learnerId: Text, worksheetId: Text, workId: Text, seriesId: Type.Optional(Text),
  status: WorksheetGradingStatusSchema, wrongItemKeys: Type.Optional(Ids), wrongConceptIds: Type.Optional(Ids),
  errorKind: Type.Optional(ErrorKindSchema), note: Type.Optional(Text), photoRef: Type.Optional(Text),
  gradedAt: IsoDateTime, updatedAt: IsoDateTime,
}, Closed);
export type WorksheetGradingRecord = Static<typeof WorksheetGradingRecordSchema>;
