import type { CoursePackage, LearnerModel, LearningEvidence } from "@education-software/contracts";
import type { Attempt, BankData, PracticeBackupSnapshot, WrongItem } from "@education-software/contracts/practice";
import { CONTRACT_SCHEMA_VERSION } from "@education-software/contracts/primitives";
import { mergePracticeBackups } from "./practice-backup.js";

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

export interface PracticeBankSummary {
  bankId: string;
  answeredCount: number;
  correctCount: number;
  activeWrongCount: number;
  activeWrongItems: WrongItem[];
  latestSubmittedAt: string | null;
}

export function summarizePracticeSnapshot(snapshot: PracticeBackupSnapshot): { banks: PracticeBankSummary[] } {
  const banks = new Map<string, PracticeBankSummary>();
  function bankSummary(bankId: string) {
    let bank = banks.get(bankId);
    if (!bank) {
      bank = { bankId, answeredCount: 0, correctCount: 0, activeWrongCount: 0, activeWrongItems: [], latestSubmittedAt: null };
      banks.set(bankId, bank);
    }
    return bank;
  }
  for (const { bankId } of snapshot.progress) bankSummary(bankId);
  const { questionStates } = mergePracticeBackups(snapshot, { ...snapshot, questionStates: snapshot.attempts });
  for (const state of questionStates) {
    const bank = bankSummary(state.bankId);
    bank.answeredCount += 1;
    bank.correctCount += Number(state.isCorrect);
    if (bank.latestSubmittedAt === null || Date.parse(state.submittedAt) > Date.parse(bank.latestSubmittedAt)) {
      bank.latestSubmittedAt = state.submittedAt;
    }
  }
  for (const item of snapshot.wrongBook) {
    const bank = bankSummary(item.bankId);
    if (item.active) {
      bank.activeWrongItems.push(item);
      bank.activeWrongCount += 1;
    }
  }
  return { banks: [...banks.values()].sort((left, right) => left.bankId.localeCompare(right.bankId)) };
}

export interface PracticeConceptBinding {
  bankId: string;
  questionId?: string;
  conceptId: string;
}

type BackupAttempt = PracticeBackupSnapshot["attempts"][number];

function courseBankId(coursePackage: CoursePackage): string {
  return `practice-${coursePackage.course.courseId.replaceAll("_", "-")}`;
}

export function extractPracticeEvidenceFromSnapshot(input: {
  snapshot: PracticeBackupSnapshot;
  coursePackage: CoursePackage;
  bindings?: readonly PracticeConceptBinding[];
  metadata: (attempt: BackupAttempt, conceptId: string) => Omit<PracticeEvidenceMetadata, "conceptId">;
}): { attempt: BackupAttempt; evidence: LearningEvidence }[] {
  const { snapshot, coursePackage, bindings = [], metadata } = input;
  const conceptIds = new Set(coursePackage.concepts.map((concept) => concept.conceptId));
  const questionBindings = new Map<string, string>();
  const bankBindings = new Map<string, string>();
  for (const { bankId, questionId, conceptId } of bindings) {
    if (questionId) questionBindings.set(JSON.stringify([bankId, questionId]), conceptId);
    else bankBindings.set(bankId, conceptId);
  }
  return snapshot.attempts.flatMap((attempt) => {
    const { bankId, questionId } = attempt;
    const conceptId = questionBindings.get(JSON.stringify([bankId, questionId])) ??
      bankBindings.get(bankId) ?? questionId;
    if (!conceptIds.has(conceptId)) return [];
    return [{ attempt, evidence: practiceAttemptToLearningEvidence(attempt, { ...metadata(attempt, conceptId), conceptId }) }];
  });
}

const REVIEW_PRIORITY = { unstable: 0, learning: 1, review_due: 2, unknown: 3, mastered: 4 };
const OPTION_LABELS = ["A", "B", "C", "D"];

export function exportWeakConceptsPracticeBank(input: {
  coursePackage: CoursePackage;
  learnerModel: LearnerModel;
  bankId?: string;
  version?: string;
  title?: string;
  now?: string;
}): BankData {
  const { coursePackage, learnerModel, now = learnerModel.updatedAt } = input;
  const states = new Map(learnerModel.conceptStates.map((state) => [state.conceptId, state]));
  const concepts = coursePackage.concepts.map((concept, index) => {
    const state = states.get(concept.conceptId);
    const status = state?.status === "mastered" && state.reviewDueAt &&
      Date.parse(state.reviewDueAt) <= Date.parse(now) ? "review_due" : state?.status ?? "unknown";
    return { concept, index, priority: REVIEW_PRIORITY[status], confidence: state?.confidence ?? 0 };
  }).sort((left, right) => left.priority - right.priority || left.confidence - right.confidence);
  const weak = concepts.filter(({ priority }) => priority < REVIEW_PRIORITY.mastered);
  const chinese = coursePackage.course.profile.primaryLanguage.toLowerCase().startsWith("zh");
  const revision = Math.max(1, Date.parse(coursePackage.generatedAt));
  const objectives = [...new Set(coursePackage.concepts.flatMap((concept) => concept.learningObjectives))];
  const fallbackOptions = chinese
    ? ["记住这节课在课程中的顺序", "识别本课使用的学习材料", "记录本课视频的播放时长"]
    : ["Recall where the lesson appears in the course", "Identify which materials the lesson uses", "Record how long the lesson video runs"];

  return {
    bankId: input.bankId ?? courseBankId(coursePackage),
    version: input.version ?? String(revision),
    title: input.title ?? (chinese ? `${coursePackage.course.title} · 复习` : `${coursePackage.course.title} review`),
    questions: (weak.length ? weak : concepts).map(({ concept, index }, position) => {
      const answer = concept.learningObjectives[0]!;
      const distractors = objectives.filter((objective) => !concept.learningObjectives.includes(objective)).slice(0, 3);
      for (let i = 0; distractors.length < 3; i += 1) {
        const fallback = i < fallbackOptions.length ? fallbackOptions[i]!
          : chinese ? `记录第 ${i + 1} 个课程文件的名称` : `Record the name of course file ${i + 1}`;
        if (!objectives.includes(fallback)) distractors.push(fallback);
      }
      const correctPosition = index % OPTION_LABELS.length;
      distractors.splice(correctPosition, 0, answer);
      return {
        id: concept.conceptId,
        revision,
        displayNumber: String(position + 1),
        type: "single",
        stem: chinese ? `「${concept.title}」对应的学习目标是什么？` : `Which learning objective goes with “${concept.title}”?`,
        options: OPTION_LABELS.map((label, i) => ({ id: label, label, text: distractors[i]! })),
        correctOptionIds: [OPTION_LABELS[correctPosition]!],
        explanation: concept.description ? `${answer}\n${concept.description}` : answer,
      };
    }),
  };
}
