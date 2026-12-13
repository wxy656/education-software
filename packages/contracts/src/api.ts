import { Type, type Static } from "@sinclair/typebox";

import { ActiveKnowledgeWindowSchema, CanonicalKnowledgeUnitSchema } from "./knowledge-graph.js";
import { AssessmentWeightSchema } from "./practice.js";
import { SourceAnchorSchema } from "./resource-index.js";
import {
  VerificationFields,
  DimensionalMasteryStateSchema,
  MisconceptionRecordSchema,
  TeachingObservationSchema,
} from "./learner-ssot.js";

const Text = Type.String({ minLength: 1 });
const DateLabel = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const IsoDateTime = Type.String({ format: "date-time" });

export const PracticeTodayQuerySchema = Type.Object({
  learnerId: Text,
  curriculumId: Text,
  date: Type.Optional(DateLabel),
});
export type PracticeTodayQuery = Static<typeof PracticeTodayQuerySchema>;

export const PracticeTodayResponseSchema = Type.Object({
  learnerId: Text,
  date: DateLabel,
  planId: Type.Optional(Text),
  activeKnowledgeWindow: Type.Optional(ActiveKnowledgeWindowSchema),
  dueReviewUnitKeys: Type.Optional(Type.Array(Text)),
  banks: Type.Array(Type.Object({
    bankId: Text,
    version: Text,
    dataPath: Text,
    zipPath: Type.Optional(Text),
    activeQuestionIds: Type.Optional(Type.Array(Text, { uniqueItems: true })),
    reserveQuestionIdsByConcept: Type.Optional(Type.Record(Text, Type.Array(Text, { uniqueItems: true }))),
    questionCount: Type.Integer({ minimum: 0 }),
  })),
});
export type PracticeTodayResponse = Static<typeof PracticeTodayResponseSchema>;

// Retrying an attempt with the same attemptId must not apply it again.
export const PracticeAttemptsSyncRequestSchema = Type.Object({
  learnerId: Text,
  attempts: Type.Array(Type.Object({
    attemptId: Text,
    bankId: Text,
    questionId: Text,
    revision: Type.Number(),
    submittedAt: IsoDateTime,
    selectedOptionIds: Type.Array(Text),
    isCorrect: Type.Boolean(),
    conceptIds: Type.Optional(Type.Array(Text)),
    atomId: Type.Optional(Text),
    trapIds: Type.Optional(Type.Array(Text)),
    skillDimension: Type.Optional(Text),
    unitKey: Type.Optional(Text),
    unitKeys: Type.Optional(Type.Array(Text)),
    trapId: Type.Optional(Text),
    patternSummary: Type.Optional(Text),
    ...VerificationFields,
    assessmentWeight: Type.Optional(AssessmentWeightSchema),
    sourceAnchor: Type.Optional(SourceAnchorSchema),
  })),
});
export type PracticeAttemptsSyncRequest = Static<typeof PracticeAttemptsSyncRequestSchema>;

export const PracticeAttemptsSyncResponseSchema = Type.Object({
  acceptedAttemptIds: Type.Array(Text, { uniqueItems: true }),
  duplicateAttemptIds: Type.Array(Text, { uniqueItems: true }),
});
export type PracticeAttemptsSyncResponse = Static<typeof PracticeAttemptsSyncResponseSchema>;

export const QuickLogObservationRequestSchema = Type.Omit(
  TeachingObservationSchema, ["observationId", "createdAt"],
);
export type QuickLogObservationRequest = Static<typeof QuickLogObservationRequestSchema>;

export const QuickLogObservationResponseSchema = Type.Object({
  observation: TeachingObservationSchema,
});
export type QuickLogObservationResponse = Static<typeof QuickLogObservationResponseSchema>;

export const LearnerLedgerQuerySchema = Type.Object({
  learnerId: Text,
  subjectId: Type.Optional(Text),
  curriculumId: Type.Optional(Text),
  unitId: Type.Optional(Text),
  unitKey: Type.Optional(Text),
  skillDimension: Type.Optional(Text),
});
export type LearnerLedgerQuery = Static<typeof LearnerLedgerQuerySchema>;

export const LearnerLedgerResponseSchema = Type.Object({
  learnerId: Text,
  knowledgeUnits: Type.Array(CanonicalKnowledgeUnitSchema),
  dimensionalMastery: Type.Array(DimensionalMasteryStateSchema),
  misconceptions: Type.Array(MisconceptionRecordSchema),
  observations: Type.Array(TeachingObservationSchema),
});
export type LearnerLedgerResponse = Static<typeof LearnerLedgerResponseSchema>;
