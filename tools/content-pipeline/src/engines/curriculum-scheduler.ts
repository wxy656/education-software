import type {
  CadenceConfig, CanonicalKnowledgeUnit, DimensionalMasteryState, MaterialCard, MisconceptionRecord,
  TrackStrategy, WeeklyPlan,
} from "@education-software/contracts";
import { rankForgettingQueue } from "@education-software/learner-engine";

import { textTokens } from "../text-matching.js";

type ActivityType = WeeklyPlan["scheduledItems"][number]["activityType"];
export type SchedulableMaterialCard = MaterialCard & { activityType?: ActivityType };

export interface ScheduleWeeklyPlanInput {
  planId: string;
  weekLabel: string;
  cadence: CadenceConfig;
  knowledgeUnits: readonly CanonicalKnowledgeUnit[];
  materialCards: readonly SchedulableMaterialCard[];
  currentBackboneUnitKeys: readonly string[];
  rollingReviewUnitKeys?: readonly string[];
  targetTopics?: readonly string[];
  targetDifficultyBand?: string;
  completedCardIds?: ReadonlySet<string> | readonly string[];
  masteryStates?: readonly DimensionalMasteryState[];
  misconceptions?: readonly MisconceptionRecord[];
  asOfIso?: string;
}

export interface ScoringDetail {
  cardId: string;
  trackId: string;
  score: number;
  breakdown: {
    currentBackboneHits: number;
    rollingReviewHits: number;
    topicRelevance: number;
    difficultyPenalty: number;
  };
  fallbackUsed: boolean;
}

const defaultActivities: Record<TrackStrategy, ActivityType> = {
  sequential_backbone: "watch_lesson",
  align_to_backbone: "listening_drill",
  sequential_with_filter: "reading_session",
};

const defaultReasons: Record<TrackStrategy, string> = {
  sequential_backbone: "按主线顺序推进",
  align_to_backbone: "按主线和复习目标选材",
  sequential_with_filter: "按筛选后的顺序推进",
};

function normalizedTag(tag: string): string {
  return textTokens(tag).join(" ");
}

export function scheduleWeeklyPlan({
  planId, weekLabel, cadence, knowledgeUnits, materialCards, currentBackboneUnitKeys,
  rollingReviewUnitKeys, targetTopics, targetDifficultyBand, completedCardIds, masteryStates,
  misconceptions, asOfIso = new Date().toISOString(),
}: ScheduleWeeklyPlanInput): { plan: WeeklyPlan; scoringDetails: ScoringDetail[] } {
  const focus = new Set(currentBackboneUnitKeys);
  const review = new Set(rollingReviewUnitKeys);
  const asOf = Date.parse(asOfIso);
  for (const { state, retrievability } of rankForgettingQueue(masteryStates ?? [], asOfIso)) {
    const { nextReviewAt, lastReviewAt, stabilityDays } = state.repetition;
    if (state.status === "unstable" || state.status === "review_due" ||
        (nextReviewAt && Date.parse(nextReviewAt) <= asOf) ||
        (lastReviewAt && stabilityDays > 0 && retrievability < 0.9)) {
      review.add(state.unitKey);
    }
  }
  const activeMisconceptions = (misconceptions ?? []).filter(({ resolvedAt }) => !resolvedAt);
  for (const { unitKey } of activeMisconceptions) review.add(unitKey);

  const unitsByKey = new Map(knowledgeUnits.map((unit) => [unit.unitKey, unit]));
  const traps = new Set<string>();
  for (const key of new Set([...focus, ...review])) {
    for (const { trapId } of unitsByKey.get(key)?.knownTraps ?? []) traps.add(trapId);
  }
  for (const { trapId } of activeMisconceptions) {
    if (trapId) traps.add(trapId);
  }

  const completed = new Set(completedCardIds);
  const wantedTopics = new Set(targetTopics?.map(normalizedTag).filter(Boolean));
  const wantedBand = targetDifficultyBand && normalizedTag(targetDifficultyBand);
  const weights = cadence.scoringWeights;
  const capacity = cadence.weekDays.length * cadence.slotsPerDay;
  const candidatesByTrack = new Map<string, { card: SchedulableMaterialCard; detail: ScoringDetail }[]>();

  for (const card of materialCards) {
    if (!capacity || !Object.hasOwn(cadence.trackQuotas, card.trackId) ||
        !cadence.trackQuotas[card.trackId] || completed.has(card.cardId)) continue;
    const topics = new Set(card.topics.map(normalizedTag));
    if (card.trackStrategy === "sequential_with_filter" && topics.has("excluded")) continue;

    const counts = new Map<string, number>();
    for (const { unitKey, hitCount } of card.matchedUnitRefs) {
      if (hitCount > 0) counts.set(unitKey, Math.max(counts.get(unitKey) ?? 0, hitCount));
    }
    let currentBackboneTenths = 0;
    let rollingReviewHits = 0;
    for (const [key, count] of counts) {
      if (focus.has(key)) currentBackboneTenths += 10 + Math.min(count - 1, 2);
      if (review.has(key)) rollingReviewHits++;
    }
    const topicRelevance = [...topics].filter((topic) => wantedTopics.has(topic)).length;
    const difficultyPenalty = Number(Boolean(wantedBand && card.difficultyBand &&
      normalizedTag(card.difficultyBand) !== wantedBand));
    const currentBackboneHits = currentBackboneTenths / 10;
    const breakdown = { currentBackboneHits, rollingReviewHits, topicRelevance, difficultyPenalty };
    const score = weights.currentBackbone * currentBackboneHits + weights.rollingReview * rollingReviewHits +
      weights.topicRelevance * topicRelevance - weights.difficultyPenalty * difficultyPenalty;
    const detail = { cardId: card.cardId, trackId: card.trackId, score, breakdown, fallbackUsed: false };
    const track = candidatesByTrack.get(card.trackId) ?? [];
    track.push({ card, detail });
    candidatesByTrack.set(card.trackId, track);
  }

  const tracks = Object.entries(cadence.trackQuotas).flatMap(([trackId, quota]) => {
    const candidates = candidatesByTrack.get(trackId);
    if (!candidates?.length) return [];
    const count = Math.min(quota, capacity);
    if (candidates[0].card.trackStrategy !== "align_to_backbone") return [candidates.slice(0, count)];

    const aligned = candidates.filter(({ detail }) => detail.score >= cadence.fallbackMinScore)
      .sort((a, b) => b.detail.score - a.detail.score);
    const fallback = candidates.filter(({ detail }) => detail.score < cadence.fallbackMinScore)
      .slice(0, Math.max(0, count - aligned.length))
      .map(({ card, detail }) => ({ card, detail: { ...detail, fallbackUsed: true } }));
    return [[...aligned.slice(0, count), ...fallback]];
  });

  const selected: (typeof tracks)[number] = [];
  const rounds = Math.max(0, ...tracks.map((track) => track.length));
  for (let round = 0; round < rounds && selected.length < capacity; round++) {
    for (const track of tracks) {
      if (round < track.length) selected.push(track[round]);
      if (selected.length === capacity) break;
    }
  }

  const scheduledItems = selected.map(({ card, detail }, index) => {
    const { currentBackboneHits, rollingReviewHits, topicRelevance, difficultyPenalty } = detail.breakdown;
    const reason = detail.fallbackUsed ? "未强行凑关联，按默认顺序顺推" : defaultReasons[card.trackStrategy];
    return {
      slotId: `${planId}:${index + 1}`,
      dayIndex: cadence.weekDays[Math.floor(index * cadence.weekDays.length / selected.length)],
      trackId: card.trackId,
      cardId: card.cardId,
      activityType: card.activityType ?? defaultActivities[card.trackStrategy],
      rationale: `${reason}。得分 ${Number(detail.score.toFixed(4))}（主线 ${currentBackboneHits}×${weights.currentBackbone}，复习 ${rollingReviewHits}×${weights.rollingReview}，主题 ${topicRelevance}×${weights.topicRelevance}，难度扣分 ${difficultyPenalty}×${weights.difficultyPenalty}）。`,
    };
  });

  return {
    plan: {
      planId, weekLabel, curriculumId: cadence.curriculumId, status: "draft", scheduledItems,
      activeKnowledgeWindow: {
        tier1FocusKeys: [...focus],
        tier2FreshKeys: [...new Set(selected.flatMap(({ card }) => card.extractedTier2Units.map(({ unitKey }) => unitKey)))],
        rollingReviewKeys: [...review],
        referenceTrapIds: [...traps],
      },
      createdAt: asOfIso,
    },
    scoringDetails: selected.map(({ detail }) => detail),
  };
}
