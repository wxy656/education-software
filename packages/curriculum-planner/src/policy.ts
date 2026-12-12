import type {
  ConceptAtomAppearance, CurriculumProfile, EffectivePlanningPolicy, MasteryTier,
  PolicyDiffEntry, StandingPolicy, WeeklyOverride,
} from "@education-software/contracts";

export const DEFAULT_PU1_CURRICULUM_PROFILE: CurriculumProfile = {
  curriculumId: "power_up_l1",
  mainSeriesId: "series:pu1",
  tierByPedagogicalRole: {
    systematic_teach: "tier1_productive",
    unit_assessment: "tier1_productive",
    deliberate_practice: "tier1_productive",
    clear_authentic_context: "tier2_receptive",
    incidental: "tier3_exposure",
  },
};

export function synthesizeEffectivePolicy(
  curriculumProfile: CurriculumProfile,
  standingPolicy: StandingPolicy,
  weeklyOverride?: WeeklyOverride,
  weekLabel = weeklyOverride?.weekLabel ?? "current",
): EffectivePlanningPolicy {
  const weekly = weeklyOverride?.weekLabel === weekLabel && weeklyOverride.curriculumId === curriculumProfile.curriculumId
    ? weeklyOverride : undefined;
  return {
    curriculumProfile: structuredClone(curriculumProfile),
    weekLabel,
    weekdayMinutes: weekly?.weekdayMinutes ?? standingPolicy.weekdayMinutes,
    weekendMinutes: weekly?.weekendMinutes ?? standingPolicy.weekendMinutes,
    skillWeights: { ...standingPolicy.skillWeights, ...weekly?.skillWeights },
    seriesTargets: { ...standingPolicy.seriesTargets, ...weekly?.seriesTargets },
    carryOverUnfinished: weekly?.carryOverUnfinished ?? standingPolicy.carryOverUnfinished,
    ...(weekly?.stageFocus && { stageFocus: weekly.stageFocus }),
    ...(weekly?.focusConceptIds && { focusConceptIds: [...weekly.focusConceptIds] }),
    ...(weekly?.focusThemeIds && { focusThemeIds: [...weekly.focusThemeIds] }),
    ...(weekly?.excludedWorkIds && { excludedWorkIds: [...weekly.excludedWorkIds] }),
    ...(weekly?.notes && { notes: weekly.notes }),
  };
}

const tierStrength: Record<MasteryTier, number> = {
  tier1_productive: 3, tier2_receptive: 2, tier3_exposure: 1,
};

export function deriveConceptTiers(
  curriculumProfile: CurriculumProfile,
  appearances: readonly Pick<ConceptAtomAppearance, "conceptId" | "pedagogicalRole">[],
): Map<string, MasteryTier> {
  const tiers = new Map<string, MasteryTier>();
  for (const { conceptId, pedagogicalRole } of appearances) {
    const tier = curriculumProfile.tierByPedagogicalRole[pedagogicalRole];
    const previous = tiers.get(conceptId);
    if (tier && (!previous || tierStrength[tier] > tierStrength[previous])) tiers.set(conceptId, tier);
  }
  for (const [conceptId, tier] of Object.entries(curriculumProfile.conceptTierOverrides ?? {})) tiers.set(conceptId, tier);
  return tiers;
}

export function computePolicyDiff(
  before: StandingPolicy | WeeklyOverride | undefined,
  after: StandingPolicy | WeeklyOverride,
): PolicyDiffEntry[] {
  const oldFields: Record<string, PolicyDiffEntry["before"]> = { ...before };
  const newFields: Record<string, PolicyDiffEntry["after"]> = { ...after };
  const diff: PolicyDiffEntry[] = [];
  const add = (path: string, before: PolicyDiffEntry["before"], after: PolicyDiffEntry["after"]) => {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      diff.push({ path, ...(before !== undefined && { before }), ...(after !== undefined && { after }) });
    }
  };
  for (const field of [...new Set([...Object.keys(oldFields), ...Object.keys(newFields)])].sort()) {
    const oldValue = oldFields[field];
    const newValue = newFields[field];
    if (field === "seriesTargets" || field === "skillWeights") {
      const oldMap = oldValue as Record<string, number> | undefined;
      const newMap = newValue as Record<string, number> | undefined;
      const keys = [...new Set([...Object.keys(oldMap ?? {}), ...Object.keys(newMap ?? {})])].sort();
      if (!keys.length) add(field, oldValue, newValue);
      for (const key of keys) add(`${field}.${key}`, oldMap?.[key], newMap?.[key]);
    } else {
      add(field, oldValue, newValue);
    }
  }
  return diff;
}

export async function withinPlanningBudget<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Planning exceeded the 10-minute budget");
      controller.abort(error);
      reject(error);
    }, 600_000);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
