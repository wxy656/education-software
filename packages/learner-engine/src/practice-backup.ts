import type { PracticeBackupSnapshot, QuestionRecord } from "@education-software/contracts/practice";

function mergeRecords<T>(
  local: T[],
  incoming: T[],
  key: (record: T) => string,
  timestamp?: (record: T) => string,
): T[] {
  const records = new Map<string, T>();
  for (const record of [...local, ...incoming]) {
    const id = key(record);
    const previous = records.get(id);
    if (!previous || (timestamp && Date.parse(timestamp(record)) > Date.parse(timestamp(previous)))) {
      records.set(id, record);
    }
  }
  return [...records.values()];
}

const questionKey = ({ bankId, questionId }: QuestionRecord) => JSON.stringify([bankId, questionId]);

export function mergePracticeBackups(
  local: PracticeBackupSnapshot,
  incoming: PracticeBackupSnapshot,
): PracticeBackupSnapshot {
  return {
    ...local,
    attempts: mergeRecords(local.attempts, incoming.attempts, (item) => item.attemptId),
    progress: mergeRecords(local.progress, incoming.progress, (item) => item.bankId),
    questionStates: mergeRecords(local.questionStates, incoming.questionStates, questionKey, (item) => item.submittedAt),
    wrongBook: mergeRecords(local.wrongBook, incoming.wrongBook, questionKey, (item) => item.updatedAt),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isId = (value: unknown) => typeof value === "string" && value.length > 0;
const isTimestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isQuestionRecord = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && isId(value.bankId) && isId(value.questionId) && Number.isInteger(value.revision);
const isQuestionState = (value: unknown): value is Record<string, unknown> =>
  isQuestionRecord(value) && typeof value.isCorrect === "boolean" && isTimestamp(value.submittedAt);

export function isPracticeBackupSnapshot(value: unknown): value is PracticeBackupSnapshot {
  return isRecord(value) && value.schemaVersion === 2 &&
    Array.isArray(value.settings) && Array.isArray(value.bankCatalog) &&
    Array.isArray(value.questionStates) && value.questionStates.every(isQuestionState) &&
    Array.isArray(value.attempts) && value.attempts.every((item: unknown) =>
      isQuestionState(item) && isId(item.attemptId) &&
      Array.isArray(item.selectedOptionIds) && item.selectedOptionIds.every(isId)) &&
    Array.isArray(value.progress) && value.progress.every((item: unknown) =>
      isRecord(item) && isId(item.bankId) && (item.questionId === null || isId(item.questionId))) &&
    Array.isArray(value.wrongBook) && value.wrongBook.every((item: unknown) =>
      isQuestionRecord(item) && typeof item.active === "boolean" && isTimestamp(item.updatedAt));
}
