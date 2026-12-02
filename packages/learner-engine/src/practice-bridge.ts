import type { LearningEvidence } from "@education-software/contracts";
import type { Attempt } from "@education-software/contracts/practice";
import { CONTRACT_SCHEMA_VERSION } from "@education-software/contracts/primitives";

export interface PracticeEvidenceMetadata {
  evidenceId: LearningEvidence["evidenceId"];
  eventId: LearningEvidence["eventIds"][number];
  learnerId: LearningEvidence["learnerId"];
  sessionId: LearningEvidence["sessionId"];
  conceptId: LearningEvidence["conceptId"];
  independence?: LearningEvidence["independence"];
}

/** Creates a candidate linked to the event that records this attempt. */
export function practiceAttemptToLearningEvidence(
  attempt: Attempt,
  metadata: PracticeEvidenceMetadata,
): LearningEvidence {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    evidenceId: metadata.evidenceId,
    eventIds: [metadata.eventId],
    learnerId: metadata.learnerId,
    sessionId: metadata.sessionId,
    conceptId: metadata.conceptId,
    createdAt: attempt.submittedAt,
    evidenceType: "practice_response",
    judgment: attempt.isCorrect ? "supports_mastery" : "inconclusive",
    independence: metadata.independence ?? "not_observable",
    confidence: attempt.isCorrect ? 1 : 0,
    rationale: `Practice question ${attempt.bankId}/${attempt.questionId} (revision ${attempt.revision}) was answered ${attempt.isCorrect ? "correctly" : "incorrectly"}.`,
    proposedBy: "deterministic_rule",
    status: "candidate",
  };
}
