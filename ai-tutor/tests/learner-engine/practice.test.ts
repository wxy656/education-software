import assert from "node:assert/strict";
import test from "node:test";

import { validateContract } from "@education-software/contracts";
import type { Attempt, Question } from "@education-software/contracts/practice";
import { practiceAttemptToLearningEvidence } from "@education-software/learner-engine";
import { gradeQuestion } from "@education-software/learner-engine/grading";

const question: Question = {
  id: "question-1",
  revision: 2,
  displayNumber: "1",
  type: "multiple",
  stem: "Which numbers are even?",
  options: [
    { id: "a", label: "A", text: "2" },
    { id: "b", label: "B", text: "3" },
    { id: "c", label: "C", text: "4" },
  ],
  correctOptionIds: ["a", "c"],
};

test("gradeQuestion compares sets and preserves the first selection order", () => {
  const selected = ["c", "a", "c"];
  assert.deepEqual(gradeQuestion(question, selected), {
    selectedOptionIds: ["c", "a"],
    correctOptionIds: ["a", "c"],
    isCorrect: true,
  });
  assert.deepEqual(selected, ["c", "a", "c"]);
});

test("gradeQuestion requires an exact answer for single and multiple choice", () => {
  const single: Question = { ...question, type: "single", correctOptionIds: ["b"] };
  assert.equal(gradeQuestion(single, ["b"]).isCorrect, true);
  assert.equal(gradeQuestion(single, ["b", "a"]).isCorrect, false);
  assert.equal(gradeQuestion(question, []).isCorrect, false);
  assert.equal(gradeQuestion(question, ["a"]).isCorrect, false);
  assert.equal(gradeQuestion(question, ["a", "unknown"]).isCorrect, false);
});

const attempt: Attempt = {
  bankId: "sample",
  questionId: question.id,
  revision: question.revision,
  selectedOptionIds: ["c", "a"],
  isCorrect: true,
  submittedAt: "2026-12-01T00:00:00.000Z",
};

const metadata = {
  evidenceId: "evidence_00000000-0000-4000-8000-000000000001",
  eventId: "event_00000000-0000-4000-8000-000000000002",
  learnerId: "learner_00000000-0000-4000-8000-000000000003",
  sessionId: "session_00000000-0000-4000-8000-000000000004",
  conceptId: "concept_00000000-0000-4000-8000-000000000005",
};

test("practice evidence preserves source IDs, time, and observed independence", () => {
  const context = { ...metadata, independence: "independent" as const };
  const evidence = practiceAttemptToLearningEvidence(attempt, context);
  assert.deepEqual(evidence, practiceAttemptToLearningEvidence(attempt, context));
  assert.deepEqual(validateContract("learningEvidence", evidence), { ok: true, errors: [] });
  assert.equal(evidence.evidenceId, metadata.evidenceId);
  assert.deepEqual(evidence.eventIds, [metadata.eventId]);
  assert.equal(evidence.learnerId, metadata.learnerId);
  assert.equal(evidence.sessionId, metadata.sessionId);
  assert.equal(evidence.conceptId, metadata.conceptId);
  assert.equal(evidence.createdAt, attempt.submittedAt);
  assert.equal(evidence.evidenceType, "practice_response");
  assert.equal(evidence.judgment, "supports_mastery");
  assert.equal(evidence.independence, "independent");
  assert.equal(evidence.proposedBy, "deterministic_rule");
  assert.equal(evidence.status, "candidate");
  assert.equal(evidence.resolution, undefined);
});

test("an incorrect practice attempt is inconclusive when only the grade is known", () => {
  const evidence = practiceAttemptToLearningEvidence({
    ...attempt, selectedOptionIds: ["b"], isCorrect: false,
  }, metadata);
  assert.deepEqual(validateContract("learningEvidence", evidence), { ok: true, errors: [] });
  assert.equal(evidence.judgment, "inconclusive");
  assert.equal(evidence.independence, "not_observable");
  assert.equal(evidence.confidence, 0);
});
