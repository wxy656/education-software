import type {
  ConceptDimensionTriState, DimensionalMasteryState, MasteryStatus, MasteryTier, SourceRoutingRule,
} from "@education-software/contracts";

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isReviewSuppressed(state: DimensionalMasteryState): boolean {
  return state.manualRemovedFromReview === true ||
    (state.humanOverride?.pauseReviewReminders === true && !state.humanOverride.revokedAt);
}

export interface ForgettingRiskScore {
  retrievability: number;
  forgettingRisk: number;
  overdueDays: number;
  priorityScore: number;
}

export interface ForgettingQueueItem extends ForgettingRiskScore {
  state: DimensionalMasteryState;
}

const statusWeight: Record<MasteryStatus, number> = {
  unstable: 0.45, review_due: 0.3, learning: 0.15, unknown: 0.1, mastered: 0, cross_day_extracted_stable: 0,
};

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function computeForgettingRisk(state: DimensionalMasteryState, asOfIso: string): ForgettingRiskScore {
  const { stabilityDays, lastReviewAt, nextReviewAt, lapseCount } = state.repetition;
  const asOf = Date.parse(asOfIso);
  const elapsedDays = lastReviewAt ? Math.max(0, (asOf - Date.parse(lastReviewAt)) / MS_PER_DAY) : 0;
  // The FSRS-4.5 curve reaches 90% retrievability at one stability interval.
  const retrievability = stabilityDays > 0 && lastReviewAt
    ? Math.pow(1 + (19 / 81) * (elapsedDays / stabilityDays), -0.5)
    : state.status === "unknown" ? 0 : 0.5;
  const forgettingRisk = Math.round((1 - retrievability) * 10_000) / 10_000;
  const overdueDays = nextReviewAt ? Math.max(0, (asOf - Date.parse(nextReviewAt)) / MS_PER_DAY) : 0;
  const priorityScore = forgettingRisk + statusWeight[state.status]
    + Math.min(0.25, lapseCount * 0.05) + Math.min(0.2, overdueDays * 0.02);
  return { retrievability, forgettingRisk, overdueDays, priorityScore };
}

export function rankForgettingQueue(
  states: readonly DimensionalMasteryState[],
  asOfIso: string,
): ForgettingQueueItem[] {
  return states.filter(state => state.status !== "cross_day_extracted_stable" && !isReviewSuppressed(state))
    .map(state => ({ state, ...computeForgettingRisk(state, asOfIso) }))
    .sort((a, b) => b.priorityScore - a.priorityScore || b.overdueDays - a.overdueDays
      || compareText(a.state.unitKey, b.state.unitKey) || compareText(a.state.skillDimension, b.state.skillDimension));
}

export type SourceSignal = "core_objective" | "formal_error" | "explicit_stuck" | "listening_error"
  | "oral_check_issue" | "method_modeling_error" | "exposure" | "quick_lookup" | "lookup_weak_signal";

export function shouldTrackSourceCandidate(rule: SourceRoutingRule, signal: SourceSignal): boolean {
  switch (signal) {
    case "core_objective": return rule.trackCoreObjectives;
    case "formal_error": return rule.trackFormalErrors;
    case "explicit_stuck": return rule.trackExplicitStuckMarks;
    case "listening_error": return rule.trackListeningErrors;
    case "oral_check_issue": return rule.trackOralCheckIssues;
    case "method_modeling_error": return rule.trackMethodModelingErrors === true;
    default: return false;
  }
}

interface Dimension {
  conceptId: string;
  sense?: string;
  skillDimension: string;
}

export interface SpotCheckCandidate extends Dimension {
  signalLevel?: "lookup_weak_signal";
  workId?: string;
  priorityScore?: number;
  estimatedSeconds?: number;
}

export interface ReviewBatchInput {
  states: readonly DimensionalMasteryState[];
  spotCheckCandidates?: readonly SpotCheckCandidate[];
  exposedWorkIds?: readonly string[];
  asOfIso: string;
  targetMinutes?: number;
  estimateSeconds?: (state: DimensionalMasteryState) => number;
}

function key(item: Dimension | DimensionalMasteryState) {
  const conceptId = "unitKey" in item ? item.unitKey : item.conceptId;
  return JSON.stringify([conceptId, item.sense ?? "", item.skillDimension]);
}

function due(state: DimensionalMasteryState, asOfIso: string) {
  const next = state.repetition.nextReviewAt;
  return state.status === "unstable" || state.status === "review_due"
    || (next ? Date.parse(next) <= Date.parse(asOfIso) : state.status !== "mastered");
}

// A newly activated, unverified target carries no evidence against a prior graduation.
function byRecency(a: DimensionalMasteryState, b: DimensionalMasteryState) {
  return Number(a.status === "unknown") - Number(b.status === "unknown")
    || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

function mergedEvidence(preferred: DimensionalMasteryState, other: DimensionalMasteryState) {
  return {
    ...preferred,
    evidenceIds: [...new Set([...preferred.evidenceIds, ...other.evidenceIds])],
    evidenceSources: [...new Set([...(preferred.evidenceSources ?? []), ...(other.evidenceSources ?? [])])],
    distinctSuccessQuestionIds: [...new Set([...preferred.distinctSuccessQuestionIds, ...other.distinctSuccessQuestionIds])],
    distinctSuccessWorkIds: [...new Set([...(preferred.distinctSuccessWorkIds ?? []), ...(other.distinctSuccessWorkIds ?? [])])],
  };
}

function defaultSeconds({ skillDimension }: DimensionalMasteryState) {
  switch (skillDimension) {
    case "modeling": case "reasoning": return 120;
    case "calculation": case "written_spelling": return 60;
    default: return 30;
  }
}

export function buildReviewBatch({
  states, spotCheckCandidates = [], exposedWorkIds = [], asOfIso, targetMinutes = 10, estimateSeconds = defaultSeconds,
}: ReviewBatchInput) {
  const budgetSeconds = targetMinutes * 60;
  const groups = new Map<string, DimensionalMasteryState[]>();
  for (const state of states) {
    const id = key(state);
    const group = groups.get(id);
    if (group) group.push(state);
    else groups.set(id, [state]);
  }

  // Only due rows compete for priority, but retain evidence from every material.
  const eligible: DimensionalMasteryState[] = [];
  for (const group of groups.values()) {
    if (group.some(isReviewSuppressed)) continue;
    const latest = group.sort(byRecency)[0];
    if (latest.status === "cross_day_extracted_stable" || (latest.status === "mastered" && !due(latest, asOfIso))) continue;
    eligible.push(...group.filter(state => due(state, asOfIso)));
  }
  const known = new Set(groups.keys());
  const reviewQueue = rankForgettingQueue(eligible, asOfIso).flatMap(({ state, ...risk }) => {
    const id = key(state);
    const group = groups.get(id);
    if (!group) return [];
    groups.delete(id);
    const merged = group.reduce((row, other) => other === state ? row : mergedEvidence(row, other), state);
    return [{
      pool: "review_queue" as const, conceptId: state.unitKey, sense: state.sense, skillDimension: state.skillDimension,
      state: merged, ...risk, estimatedSeconds: estimateSeconds(merged),
    }];
  });

  const pendingSpotChecks = [...spotCheckCandidates]
    .sort((a, b) => (b.priorityScore ?? 0) - (a.priorityScore ?? 0))
    .filter(candidate => {
      const id = key(candidate);
      if (known.has(id)) return false;
      known.add(id);
      return true;
    }).map(candidate => ({
      ...candidate, pool: "pending_spot_check" as const, estimatedSeconds: candidate.estimatedSeconds ?? 30,
    }));

  const candidates = [...reviewQueue, ...pendingSpotChecks];
  let estimatedSeconds = 0;
  const batch = candidates.filter(item => {
    if (estimatedSeconds + item.estimatedSeconds > budgetSeconds) return false;
    estimatedSeconds += item.estimatedSeconds;
    return true;
  });
  return {
    exposedMaterialPool: [...new Set(exposedWorkIds)], pendingSpotChecks, reviewQueue, batch,
    estimatedSeconds, budgetSeconds, totalTrackedCount: candidates.length, deferredCount: candidates.length - batch.length,
  };
}

export interface DimensionRequirement {
  seriesId: string;
  skillDimension: string;
  tier?: MasteryTier;
}

export interface CrossMaterialInput {
  conceptId: string;
  sense?: string;
  masteryStates: readonly (DimensionalMasteryState & { seriesId?: string })[];
  requirements: readonly DimensionRequirement[];
  asOfIso: string;
}

export function evaluateCrossMaterialTriStates({
  conceptId, sense, masteryStates, requirements, asOfIso,
}: CrossMaterialInput): ConceptDimensionTriState[] {
  const matching = masteryStates.filter(s => s.unitKey === conceptId && (s.sense ?? "") === (sense ?? ""));
  const dimensions = new Set([...requirements, ...matching].map(s => s.skillDimension));
  return [...dimensions].map(skillDimension => {
    const targets = requirements.filter(t => t.skillDimension === skillDimension);
    const requiredBySeriesIds = [...new Set(targets.map(t => t.seriesId))];
    const rows = matching.filter(s => s.skillDimension === skillDimension)
      .sort(byRecency);
    // A later failure can reopen an earlier graduation. Keep provenance from every contributing series.
    const state = rows.length ? rows.reduce(mergedEvidence) : undefined;
    const status = state?.status ?? "unknown";
    const formalVerified = status === "mastered";
    const crossDayExtractedStable = status === "cross_day_extracted_stable";
    const inherited = rows.flatMap(row => row.seriesId && !requiredBySeriesIds.includes(row.seriesId)
      && (row.status === "mastered" || row.status === "cross_day_extracted_stable") ? [row.seriesId] : []);
    const paused = state && isReviewSuppressed(state);
    const graduated = crossDayExtractedStable || (formalVerified && state && !due(state, asOfIso));
    return {
      conceptId, sense, skillDimension,
      teachingObjective: { required: targets.length > 0, requiredBySeriesIds, tier: targets[0]?.tier },
      masteryEvidence: {
        status, formalVerified, crossDayExtractedStable, humanOverride: state?.humanOverride,
        sources: state?.evidenceSources ?? [], confidence: state?.confidence ?? 0,
        distinctWorks: state?.distinctSuccessWorkIds ?? [],
        inheritedFromSeriesIds: [...new Set(inherited)],
      },
      reviewState: {
        pool: paused ? "paused_by_human" : graduated ? "graduated" : "review_queue",
        suppressedByHumanOverride: !!state?.humanOverride?.pauseReviewReminders && !state.humanOverride.revokedAt,
        dueAt: paused || graduated ? undefined : state?.repetition.nextReviewAt,
        priorityScore: state ? computeForgettingRisk(state, asOfIso).priorityScore : undefined,
      },
    };
  });
}
