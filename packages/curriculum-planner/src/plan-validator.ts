import {
  validateContract, type EffectivePlanningPolicy, type GraphProtocolClient, type GraphWorkDetail, type LearnerSnapshot,
  type PlanValidationIssue, type PlanValidationResult, type WeeklyDeliveryBundle,
} from "@education-software/contracts";
import {
  activityFor, availableMinutes, isComplete, isLongitudinalAtom, isReady, needsReading, playbackBounds, prerequisitesFor,
} from "./plan-solver.js";

export async function validateWeeklyDelivery({ delivery, effectivePolicy: policy, graph, snapshot }: {
  delivery: WeeklyDeliveryBundle;
  effectivePolicy: EffectivePlanningPolicy;
  graph: GraphProtocolClient;
  snapshot: LearnerSnapshot;
}): Promise<PlanValidationResult> {
  const structure = validateContract("weeklyDeliveryBundle", delivery);
  if (!structure.ok) return {
    valid: false,
    issues: structure.errors.map(message => ({ code: "INVALID_DELIVERY_CONTRACT", severity: "blocking_error", message })),
  };

  const { plan, lessonBriefs, assessmentSet, offlineTaskCards } = delivery;
  const issues: PlanValidationIssue[] = [];
  const diagnosis: string[] = [];
  const block = (code: string, message: string, slotId?: string) =>
    issues.push({ severity: "blocking_error", code, message, ...(slotId && { slotId }) });
  if (plan.curriculumId !== policy.curriculumProfile.curriculumId || plan.weekLabel !== policy.weekLabel) {
    block("POLICY_MISMATCH", "The delivery curriculum and week must match the effective policy.");
  }

  const custom = new Set(snapshot.customConcepts.map(concept => concept.conceptId));
  const conceptIds = new Set([
    ...policy.focusConceptIds ?? [],
    ...plan.slots.flatMap(slot => slot.focusConceptIds ?? []),
    ...lessonBriefs.flatMap(brief => [...brief.conceptIds, ...brief.crossSeriesHooks?.map(hook => hook.conceptId) ?? []]),
    ...assessmentSet.items.flatMap(item => item.conceptIds),
    ...offlineTaskCards.flatMap(task => task.conceptIds),
  ]);
  const workIds = new Set([
    ...plan.slots.map(slot => slot.workId),
    ...lessonBriefs.flatMap(brief => [brief.workId, brief.storyContinuity?.prevWorkId,
      ...brief.crossSeriesHooks?.map(hook => hook.workId) ?? []]),
    ...assessmentSet.items.map(item => item.workId),
  ].filter((id): id is string => id !== undefined));
  const [conceptEntries, workEntries] = await Promise.all([
    Promise.all([...conceptIds].map(async id => [id, custom.has(id) ? id : await graph.resolveConceptId(id)] as const)),
    Promise.all([...workIds].map(async id => [id, await graph.getWorkDetail(id)] as const)),
  ]);
  const concepts = new Map(conceptEntries);
  const works = new Map(workEntries);
  for (const [id, canonical] of concepts) if (!canonical) block("UNKNOWN_ID", `Unknown concept ID: ${id}`);
  for (const [id, detail] of works) if (!detail) block("UNKNOWN_ID", `Unknown work ID: ${id}`);

  const seriesIds = new Set((await graph.listSeries()).map(series => series.seriesId));
  const atoms = new Map([...works.values()].flatMap(detail => detail?.atoms.map(atom => [atom.atomId, atom] as const) ?? []));
  const slots = new Map(plan.slots.map(slot => [slot.slotId, slot]));
  if (slots.size !== plan.slots.length) block("DUPLICATE_SLOT_ID", "Each plan slot must have a unique ID.");

  // Protocol C permits assessment references without a work ID.
  if (assessmentSet.items.some(item => !item.workId && !atoms.has(item.atomId))) {
    for (const { atom } of await graph.findAtoms({ includeConflicts: true, includeUnreadyMedia: true })) {
      atoms.set(atom.atomId, atom);
    }
  }
  const lookupAtom = (atomId: string, workId?: string, seriesId?: string) => {
    const atom = atoms.get(atomId);
    if (!atom || (workId && atom.workId !== workId)) {
      block("UNKNOWN_ID", workId ? `Unknown atom ${atomId} in work ${workId}` : `Unknown atom ID: ${atomId}`);
      return undefined;
    }
    checkSeries(seriesId, works.get(atom.workId));
    return atom;
  };
  const checkSeries = (seriesId?: string, detail?: GraphWorkDetail | null) => {
    if (seriesId && (!seriesIds.has(seriesId) || (detail && detail.work.seriesId !== seriesId))) {
      block("UNKNOWN_ID", `Unknown or mismatched series ID: ${seriesId}`);
    }
  };
  const trapReferences = [...lessonBriefs, ...assessmentSet.items];
  const trapIds = new Set(trapReferences.flatMap(entry => entry.trapIds ?? []));
  if (trapIds.size) {
    const relatedConcepts = new Set([...concepts.values()].filter((id): id is string => id !== null && !id.startsWith("custom:")));
    for (const detail of works.values()) {
      for (const { conceptId } of detail?.appearances ?? []) {
        if (!conceptId.startsWith("custom:")) relatedConcepts.add(conceptId);
      }
    }
    for (const record of snapshot.misconceptions) {
      if (record.trapId && trapIds.has(record.trapId) && !record.conceptId.startsWith("custom:")) {
        relatedConcepts.add(record.conceptId);
      }
    }
    const neighborhoods = await Promise.all([...relatedConcepts].map(id => graph.getConceptNeighborhood(id)));
    for (const result of neighborhoods) for (const trap of result?.traps ?? []) trapIds.delete(trap.trapId);
    for (const id of trapIds) block("UNKNOWN_ID", `Unknown trap ID: ${id}`);
  }

  const exposed = new Set(snapshot.exposedWorks.map(record => record.workId));
  const progress = new Map(snapshot.atomProgress.map(record => [record.atomId, record]));
  const doneBeforeWeek = new Set(snapshot.atomProgress.filter(record => isComplete(record.status)).map(record => record.atomId));
  const completed = new Set(doneBeforeWeek);
  const offsets = new Map<string, number>();
  const reachedWorks = new Set<string>();
  const progression = new Map<string, number>();
  const longitudinal = new Map<string, Set<string>>();
  const minutes = Array<number>(7).fill(0);

  for (const slot of plan.slots.toSorted((a, b) => a.dayIndex - b.dayIndex)) {
    const { atomId, workId, slotId, seriesId, activityKind, estimatedMinutes, dayIndex, playback } = slot;
    const atom = lookupAtom(atomId, workId, seriesId);
    const detail = works.get(workId);
    const savedProgress = progress.get(atomId);
    const resume = savedProgress?.status === "in_progress" && slot.isCarryover ? savedProgress.positionMs ?? 0 : 0;
    const knownMs = playback ? playback.endMs - playback.startMs : Math.max(0, (atom?.durationMs ?? 0) - resume);
    minutes[dayIndex - 1] += Math.max(estimatedMinutes, knownMs / 60_000);
    if (doneBeforeWeek.has(atomId)) {
      block("EXTERNAL_COMPLETED_RESCHEDULED", `Completed atom ${atomId} was scheduled again.`, slotId);
    }
    if (activityKind === "review_clip" && !exposed.has(workId) && !reachedWorks.has(workId)) {
      block("LATERAL_UNEXPOSED_CLIP", `Review clip ${atomId} requires prior exposure to ${workId}.`, slotId);
    }
    if (!atom || !detail) continue;
    if (!isReady(atom)) {
      block("CONFLICT_OR_UNREADY_ITEM", `Slot ${slotId} references conflicted or unready atom ${atomId}.`, slotId);
    }
    const actualKind = activityFor(atom, detail);
    if (actualKind === "review_clip" && activityKind !== "review_clip" && !exposed.has(workId) && !reachedWorks.has(workId)) {
      block("LATERAL_UNEXPOSED_CLIP", `Review clip ${atomId} requires prior exposure to ${workId}.`, slotId);
    }
    if (actualKind !== "review_clip") {
      const series = detail.work.seriesId;
      if ((progression.get(series) ?? -1) > detail.work.order) {
        block("PROGRESSION_ORDER_VIOLATION", `Work ${workId} goes backwards in series ${series}.`, slotId);
      }
      progression.set(series, Math.max(detail.work.order, progression.get(series) ?? -1));
      let workSet = longitudinal.get(series);
      if (!workSet) longitudinal.set(series, workSet = new Set());
      workSet.add(workId);
      reachedWorks.add(workId);
    }
    const kinds = new Set([actualKind, activityKind ?? actualKind]);
    for (const kind of kinds) {
      const required = prerequisitesFor(atom, detail, kind);
      const pending = required.filter(prerequisite => !completed.has(prerequisite.atomId));
      if (pending.length || (needsReading(atom, kind) && !required.length)) {
        block("UNLOCK_ORDER_VIOLATION",
          `Schedule ${pending.map(a => a.atomId).join(", ") || "the corresponding reading"} before ${atomId}.`, slotId);
        break;
      }
    }
    if (playback) {
      const bounds = playbackBounds(atom);
      const expectedStart = offsets.get(atomId) ?? bounds.startMs + resume;
      if (playback.startMs !== expectedStart || playback.endMs > bounds.endMs || playback.endMs <= playback.startMs ||
        Math.abs((playback.endMs - playback.startMs) / 60_000 - estimatedMinutes) > 1e-8) {
        block("INVALID_PLAYBACK_RANGE", `Playback for ${atomId} must be contiguous, within the original video, and fit its slot.`, slotId);
      } else {
        offsets.set(atomId, playback.endMs);
        if (playback.endMs === bounds.endMs) completed.add(atomId);
      }
    } else {
      completed.add(atomId);
    }
  }

  for (const [i, used] of minutes.entries()) {
    const day = i + 1;
    const limit = availableMinutes(policy, day);
    if (used - limit <= 1e-8) continue;
    const excess = (used - limit).toFixed(2);
    block("DURATION_BUDGET_EXCEEDED", `Day ${day} has ${used.toFixed(2)} minutes scheduled against a ${limit}-minute limit.`);
    diagnosis.push(`Day ${day}: move or remove ${excess} minutes, or increase the ${day <= 5 ? "weekday" : "weekend"} budget.`);
  }

  for (const brief of lessonBriefs) {
    lookupAtom(brief.atomId, brief.workId);
    const slot = slots.get(brief.slotId);
    if (!slot || slot.atomId !== brief.atomId || slot.workId !== brief.workId) {
      block("UNKNOWN_ID", `Lesson brief does not match slot ${brief.slotId}.`, brief.slotId);
    }
    for (const hook of brief.crossSeriesHooks ?? []) checkSeries(hook.seriesId, works.get(hook.workId));
  }
  for (const card of offlineTaskCards) {
    if (card.slotId && !slots.has(card.slotId)) block("UNKNOWN_ID", `Offline task references unknown slot ${card.slotId}.`);
  }
  const objectiveCoverage = new Map<string, Set<string>>();
  for (const item of assessmentSet.items) {
    const atom = lookupAtom(item.atomId, item.workId, item.seriesId);
    if (!atom) continue;
    if (!isReady(atom) || item.conflictFlag) {
      block("CONFLICT_OR_UNREADY_ITEM", `Assessment item ${item.itemId} references conflicted or unready atom ${atom.atomId}.`);
    } else if ((item.correctOptionIds?.length || item.expectedResponse) && (item.scheduledAfterDay ?? 1) <= 7) {
      for (const id of item.conceptIds) {
        const canonicalId = concepts.get(id);
        if (!canonicalId) continue;
        let covered = objectiveCoverage.get(canonicalId);
        if (!covered) objectiveCoverage.set(canonicalId, covered = new Set());
        covered.add(item.atomId);
      }
    }
  }
  const focus = new Set((policy.focusConceptIds ?? []).map(id => concepts.get(id)).filter((id): id is string => Boolean(id)));
  for (const id of focus) {
    const count = objectiveCoverage.get(id)?.size ?? 0;
    if (count < 2) issues.push({
      severity: "coverage_warning", code: "LOW_OBJECTIVE_COVERAGE", conceptId: id,
      message: `${id} has ${count} distinct objective item(s) available this week. Add paper or oral verification.`,
    });
  }
  for (const [seriesId, target] of Object.entries(policy.seriesTargets).sort()) {
    if (target <= 0) continue;
    const fullyScheduled = [...longitudinal.get(seriesId) ?? []].filter(id =>
      works.get(id)?.atoms.every(atom => !isLongitudinalAtom(atom) || completed.has(atom.atomId))).length;
    if (fullyScheduled >= target) continue;
    issues.push({
      severity: "coverage_warning", code: "UNSCHEDULED_TARGET",
      message: `${seriesId}: fitted ${fullyScheduled} of ${target} targeted work(s) within the weekly schedule.`,
    });
    diagnosis.push(`${seriesId}: lower the target to ${fullyScheduled}, increase weekday or weekend minutes, or carry unfinished work into next week.`);
  }
  return {
    valid: issues.every(issue => issue.severity !== "blocking_error"),
    issues,
    ...(diagnosis.length && { conflictDiagnosis: diagnosis }),
  };
}
