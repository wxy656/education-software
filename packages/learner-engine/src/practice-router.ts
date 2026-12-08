import type {
  ActiveKnowledgeWindow, BankData, BankDataMeta, DimensionalMasteryState, MisconceptionRecord, Question,
} from "@education-software/contracts";

import { rankForgettingQueue } from "./mastery-engine.js";

export interface DailyPracticeRouteInput {
  bankId: string;
  version: string;
  title?: string;
  meta?: BankDataMeta;
  candidateQuestions: readonly Question[];
  activeKnowledgeWindow?: ActiveKnowledgeWindow;
  masteryStates?: readonly DimensionalMasteryState[];
  activeMisconceptions?: readonly MisconceptionRecord[];
  activeWrongQuestionIds?: readonly string[];
  recentlyAnsweredQuestionIds?: readonly string[];
  maxQuestions?: number;
  now: string;
}

const bucketScores = {
  active_wrong: 400,
  misconception: 300,
  forgetting_queue: 200,
  active_window: 100,
  pool_fallback: 0,
};
const recentAnswerPenalty = 500;

export interface RoutedQuestionDecision {
  questionId: string;
  bucket: keyof typeof bucketScores;
  score: number;
  matchedUnitKeys: string[];
}

export interface DailyPracticeRouteResult {
  bank: BankData;
  selections: RoutedQuestionDecision[];
}

export function routeDailyPracticeBank(input: DailyPracticeRouteInput): DailyPracticeRouteResult {
  const { bankId, version, title, meta, activeKnowledgeWindow: window, now } = input;
  const wrongIds = new Set(input.activeWrongQuestionIds);
  const recentIds = new Set(input.recentlyAnsweredQuestionIds);
  const misconceptionKeys = new Set(
    (input.activeMisconceptions ?? []).filter(({ resolvedAt }) => !resolvedAt).map(({ unitKey }) => unitKey),
  );
  const windowScores = new Map<string, number>();
  for (const key of window?.tier2FreshKeys ?? []) windowScores.set(key, 1);
  for (const key of window?.rollingReviewKeys ?? []) windowScores.set(key, 2);
  for (const key of window?.tier1FocusKeys ?? []) windowScores.set(key, 3);

  const asOf = Date.parse(now);
  const dueScores = new Map<string, number>();
  const queue = rankForgettingQueue(input.masteryStates ?? [], now);
  for (const [index, { state }] of queue.entries()) {
    const { unitKey, status, repetition: { nextReviewAt } } = state;
    const due = nextReviewAt !== undefined && Date.parse(nextReviewAt) <= asOf;
    if ((due || status === "unstable" || status === "review_due") && !dueScores.has(unitKey)) {
      // Keep the highest-ranked eligible dimension per unit within one score point.
      dueScores.set(unitKey, 1 - index / queue.length);
    }
  }

  const seen = new Set<string>();
  const ranked: { question: Question; decision: RoutedQuestionDecision }[] = [];
  for (const question of input.candidateQuestions) {
    if (seen.has(question.id)) continue;
    seen.add(question.id);

    const unitKeys = [...new Set(question.canonicalUnitKeys)];
    const misconceptionMatches = unitKeys.filter((key) => misconceptionKeys.has(key));
    const dueMatches = unitKeys.filter((key) => dueScores.has(key));
    const windowMatches = unitKeys.filter((key) => windowScores.has(key));
    let bucket: RoutedQuestionDecision["bucket"] = "pool_fallback";
    let matchedUnitKeys: string[] = [];
    let bonus = 0;
    if (wrongIds.has(question.id)) {
      bucket = "active_wrong";
      matchedUnitKeys = unitKeys;
    } else if (misconceptionMatches.length) {
      bucket = "misconception";
      matchedUnitKeys = misconceptionMatches;
    } else if (dueMatches.length) {
      bucket = "forgetting_queue";
      matchedUnitKeys = dueMatches;
      bonus = Math.max(...dueMatches.map((key) => dueScores.get(key)!));
    } else if (windowMatches.length) {
      bucket = "active_window";
      matchedUnitKeys = windowMatches;
      bonus = Math.max(...windowMatches.map((key) => windowScores.get(key)!));
    }

    // Fresh questions fill the session first while repeats retain their bucket order.
    const score = bucketScores[bucket] + bonus - (recentIds.has(question.id) ? recentAnswerPenalty : 0);
    ranked.push({ question, decision: { questionId: question.id, bucket, score, matchedUnitKeys } });
  }

  ranked.sort((a, b) => b.decision.score - a.decision.score
    || (a.question.id < b.question.id ? -1 : a.question.id > b.question.id ? 1 : 0));
  const limit = Math.max(0, input.maxQuestions ?? meta?.recommendedSessionSize ?? 8);
  const selected = ranked.slice(0, limit);
  return {
    bank: {
      bankId, version, title, meta,
      questions: selected.map(({ question }, index) => ({ ...question, displayNumber: String(index + 1) })),
    },
    selections: selected.map(({ decision }) => decision),
  };
}
