import {
  validateContract, type EffectivePlanningPolicy, type GraphProtocolClient, type GraphWorkDetail, type LearnerSnapshot,
  type PlanValidationIssue, type PlanValidationResult, type WeeklyDeliveryBundle,
} from "@education-software/contracts";
import {
  activityFor, isVideo, isReady, needsReading, playbackBounds, prerequisitesFor,
} from "./plan-solver.js";
import { isChoiceInteractionForm } from "./tv-bank-adapter.js";

import { isVerificationFormAllowed } from "@education-software/learner-engine";
import { buildAntiSpoilerContext, isGoldenClip } from "./recall-and-briefs.js";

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
  if (plan.curriculumId !== policy.curriculumProfile.curriculumId || plan.weekLabel !== policy.weekLabel ||
    (delivery.stageFocus ?? "regular") !== (policy.stageFocus ?? "regular")) {
    block("POLICY_MISMATCH", "The delivery curriculum and week must match the effective policy.");
  }

  const custom = new Set(snapshot.customConcepts.map(concept => concept.conceptId));
  const conceptIds = new Set([
    ...delivery.unitCoverage?.cells.map(c => c.conceptId) ?? [],
    ...[...plan.slots, ...assessmentSet.items, ...offlineTaskCards].flatMap(e => e.unlockAfterEvidence?.conceptId ?? []),
    ...lessonBriefs.flatMap(b => [...b.topologyNotes?.flatMap(n => [n.fromConceptId, n.toConceptId]) ?? [],
      ...b.lookaheadFocus?.map(n => n.conceptId) ?? []]),
    ...policy.focusConceptIds ?? [],
    ...plan.slots.flatMap(slot => slot.focusConceptIds ?? []),
    ...lessonBriefs.flatMap(brief => [...brief.conceptIds, ...brief.crossSeriesHooks?.map(hook => hook.conceptId) ?? []]),
    ...assessmentSet.items.flatMap(item => item.conceptIds),
    ...offlineTaskCards.flatMap(task => task.conceptIds),
  ]);
  const workIds = new Set([
    delivery.unitCoverage?.workId,
    ...lessonBriefs.flatMap(b => b.lookaheadFocus?.map(n => n.upcomingWorkId) ?? []),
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

  const genres = new Map((await graph.listSeries()).map(series => [series.seriesId, series.genre]));
  const atoms = new Map([...works.values()].flatMap(detail => detail?.atoms.map(atom => [atom.atomId, atom] as const) ?? []));
  const slots = new Map(plan.slots.map(slot => [slot.slotId, slot]));
  if (slots.size !== plan.slots.length) block("DUPLICATE_SLOT_ID", "Each plan slot must have a unique ID.");

  // Protocol C permits assessment references without a work ID.
  if (assessmentSet.items.some(item => !item.workId && !atoms.has(item.atomId))) {
    for (const { atom } of await graph.findAtoms({ includeConflicts: true, includeUnreadyMedia: true })) {
      atoms.set(atom.atomId, atom);
    }
  }
  for (const item of assessmentSet.items) {
    const workId = atoms.get(item.atomId)?.workId;
    if (workId && !works.has(workId)) works.set(workId, await graph.getWorkDetail(workId));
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
    if (seriesId && (!genres.has(seriesId) || (detail && detail.work.seriesId !== seriesId))) {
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

  const { exposedWorks, completedAtoms, isAtomSafelyExposed } = buildAntiSpoilerContext(snapshot);
  const progress = new Map(snapshot.atomProgress.map(p => [p.atomId, p]));
  const progression = new Map<string, number>();
  const withinWork = new Map<string, number>();
  const longitudinal = new Map<string, Set<string>>();
  const ordered = plan.slots.toSorted((a, b) => (a.sequenceOrder ?? 0) - (b.sequenceOrder ?? 0));
  const byAtom = new Map(ordered.map(slot => [slot.atomId, slot]));
  const order = new Map(ordered.map((s, index) => [s.atomId, s.sequenceOrder ?? index + 1]));
  const reserve = new Set([...plan.slots, ...assessmentSet.items].filter(e => e.taskTier === "reserve").map(e => e.atomId));
  const dependencies = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let lastTier = 0;
  let lastPrimary = 0;
  const tierOrder = { primary: 0, conditional: 1, reserve: 2 };
  function checkDependencies(id: string | undefined, ids: string[], tier = "primary", slotId?: string) {
    const position = id ? order.get(id) : undefined;
    for (const required of ids) {
      if (id) {
        if (!dependencies.has(id)) dependencies.set(id, new Set());
        dependencies.get(id)!.add(required);
      }
      if (tier === "primary" && reserve.has(required)) block("RESERVE_TIER_MIXED", "主任务不能依赖备用资源。", slotId);
      if (completedAtoms.has(required)) continue;
      const before = byAtom.get(required);
      if (!atoms.has(required)) block("UNKNOWN_ID", "Unknown prerequisite " + required, slotId);
      if (!before || tier === "primary" && before.taskTier && before.taskTier !== "primary" ||
        position !== undefined && order.get(required)! >= position) {
        block("UNLOCK_ORDER_VIOLATION", "请先安排对应的教学或阅读任务。", slotId);
      }
    }
  }
  for (const slot of ordered) {
    const { atomId, slotId, seriesId, workId, playback, taskTier = "primary" } = slot;
    if (seen.has(atomId)) block("SPLIT_CONTENT_VIOLATION", "完整内容不能重复分段安排。", slotId);
    seen.add(atomId);
    if (completedAtoms.has(atomId)) block("EXTERNAL_COMPLETED_RESCHEDULED", "已完成的任务被重复安排。", slotId);
    if (tierOrder[taskTier] < lastTier || taskTier === "primary" && reserve.has(atomId)) {
      block("RESERVE_TIER_MIXED", "请按主任务、条件任务和备用资源的顺序分层。", slotId);
    }
    lastTier = tierOrder[taskTier];
    if (taskTier === "primary") lastPrimary = order.get(atomId)!;
    if (taskTier === "reserve" && order.get(atomId)! <= lastPrimary) block("RESERVE_TIER_MIXED", "备用资源须排在主任务之后。", slotId);
    const atom = lookupAtom(atomId, workId, seriesId);
    const detail = works.get(workId);
    if (!atom || !detail) continue;
    const kind = activityFor(atom, detail);
    const clip = kind === "review_clip" || slot.activityKind === "review_clip";
    if (!isReady(atom) || clip && !isGoldenClip(atom)) {
      block("CONFLICT_OR_UNREADY_ITEM", "内容有冲突或媒体未就绪。", slotId);
    }
    if (clip && !exposedWorks.has(workId)) block("LATERAL_UNEXPOSED_CLIP", "听辨切片来自未看过的作品。", slotId);
    if (playback) {
      const saved = progress.get(atomId);
      const bounds = playbackBounds(atom);
      if (!isVideo(atom) || saved?.status !== "in_progress" || playback.startMs !== saved.positionMs ||
        playback.startMs < bounds.startMs || playback.startMs >= playback.endMs || playback.endMs !== bounds.endMs) {
        block("SPLIT_CONTENT_VIOLATION", "只能从已保存的进度续播到结尾。", slotId);
      }
    }
    if (!clip && taskTier === "primary") {
      const series = detail.work.seriesId;
      const head = kind === "read" || kind === "teach";
      if ((progression.get(series) ?? -1) > detail.work.order || head && (withinWork.get(workId) ?? -1) > atom.order) {
        block("PROGRESSION_ORDER_VIOLATION", "请保持教材与章节顺序。", slotId);
      }
      progression.set(series, detail.work.order);
      if (head) withinWork.set(workId, atom.order);
      if (!longitudinal.has(series)) longitudinal.set(series, new Set());
      if (genres.get(series) !== "chapter_book") longitudinal.get(series)!.add(workId);
      else if (atom.atomType === "chapter_reading") longitudinal.get(series)!.add(atomId);
    }
    const required = prerequisitesFor(atom, detail);
    if (needsReading(atom, kind) && !required.length) block("UNLOCK_ORDER_VIOLATION", "找不到配套阅读内容。", slotId);
    checkDependencies(atomId, [...new Set([...required.map(a => a.atomId), ...slot.unlockAfterAtomIds ?? []])], taskTier, slotId);
  }

  const itemsById = new Map(assessmentSet.items.map(i => [i.itemId, i]));
  const seenPostVideoChecks = new Set<string>();
  for (const brief of lessonBriefs) {
    for (const id of brief.postVideoCheckItemIds ?? []) {
      const item = itemsById.get(id);
      if (!item) {
        block("UNKNOWN_ID", `Unknown post-video check item ID: ${id}`, brief.slotId);
      } else if ((item.taskTier ?? "primary") !== "primary" || !isChoiceInteractionForm(item.interactionFormId)
        || !item.correctOptionIds?.length || seenPostVideoChecks.has(id)) {
        block("POST_VIDEO_CHECK_POOL_VIOLATION", `Invalid or repeated post-video check item ID: ${id}`, brief.slotId);
      } else {
        seenPostVideoChecks.add(id);
      }
    }
    lookupAtom(brief.atomId, brief.workId);
    const slot = slots.get(brief.slotId);
    if (!slot || slot.atomId !== brief.atomId || slot.workId !== brief.workId) {
      block("UNKNOWN_ID", `Lesson brief does not match slot ${brief.slotId}.`, brief.slotId);
    }
    for (const hook of brief.crossSeriesHooks ?? []) {
      const target = works.get(hook.workId);
      checkSeries(hook.seriesId, target);
      if (!target) continue;
      if (hook.atomId) lookupAtom(hook.atomId, hook.workId);
      const conditions = hook.conditionAtomIds ?? [];
      const references = hook.atomId ? [hook.atomId] :
        target.appearances.filter(a => a.conceptId === hook.conceptId).map(a => a.atomId);
      for (const id of conditions) lookupAtom(id, hook.workId);
      const safe = conditions.length ? conditions.every(id => byAtom.get(id)?.workId === hook.workId && id !== brief.atomId &&
        (byAtom.get(id)?.taskTier ?? "primary") === "primary") &&
        (!hook.atomId || conditions.includes(hook.atomId)) :
        hook.relationType !== "sameStageSynergy" && exposedWorks.has(hook.workId) &&
          (references.length ? references : target.atoms.map(a => a.atomId)).every(id =>
            isAtomSafelyExposed(hook.workId, id, target.atoms));
      if (!safe) block("SPOILER_HOOK_VIOLATION", "关联提示涉及尚未完成的内容。", brief.slotId);
    }
  }
  for (const card of offlineTaskCards) {
    checkDependencies(card.slotId ? slots.get(card.slotId)?.atomId : undefined, card.unlockAfterAtomIds ?? [], card.taskTier, card.slotId);
    if (card.slotId && !slots.has(card.slotId)) block("UNKNOWN_ID", `Offline task references unknown slot ${card.slotId}.`);
  }
  const objectiveCoverage = new Map<string, Set<string>>();
  for (const item of assessmentSet.items) {
    checkDependencies(item.atomId, item.unlockAfterAtomIds ?? [], item.taskTier);
    if (!isVerificationFormAllowed(item.skillDimension, item.interactionFormId, item.verificationAspect)) {
      block("INAUTHENTIC_VERIFICATION_FORM", "题型无法验证指定能力。");
    }
    const atom = lookupAtom(item.atomId, item.workId, item.seriesId);
    if (!atom) continue;
    const detail = works.get(atom.workId);
    if (detail) {
      const required = prerequisitesFor(atom, detail);
      checkDependencies(item.atomId, required.map(a => a.atomId), item.taskTier);
      if (needsReading(atom, activityFor(atom, detail)) && !required.length) block("UNLOCK_ORDER_VIOLATION", "缺少配套阅读内容。");
    }
    const clip = detail && activityFor(atom, detail) === "review_clip";
    if (clip && !exposedWorks.has(atom.workId)) block("LATERAL_UNEXPOSED_CLIP", "听辨切片来自未看过的作品。");
    if (!isReady(atom) || item.conflictFlag || clip && !isGoldenClip(atom)) {
      block("CONFLICT_OR_UNREADY_ITEM", `Assessment item ${item.itemId} references conflicted or unready atom ${atom.atomId}.`);
    } else if ((item.correctOptionIds?.length || item.expectedResponse) && item.taskTier !== "reserve") {
      for (const id of item.conceptIds) {
        const canonicalId = concepts.get(id);
        if (!canonicalId) continue;
        let covered = objectiveCoverage.get(canonicalId);
        if (!covered) objectiveCoverage.set(canonicalId, covered = new Set());
        covered.add(item.atomId);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) { block("UNLOCK_CYCLE", "解锁条件存在循环依赖。"); return; }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const prerequisite of dependencies.get(id) ?? []) visit(prerequisite);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of dependencies.keys()) visit(id);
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
    const fullyScheduled = longitudinal.get(seriesId)?.size ?? 0;
    if (fullyScheduled >= target) continue;
    issues.push({
      severity: "coverage_warning", code: "UNSCHEDULED_TARGET",
      message: `${seriesId}: fitted ${fullyScheduled} of ${target} targeted work(s) in this stage.`,
    });
    diagnosis.push(`${seriesId}: lower the target to ${fullyScheduled}, or carry unfinished work into the next stage.`);
  }
  return {
    valid: issues.every(issue => issue.severity !== "blocking_error"),
    issues,
    ...(diagnosis.length && { conflictDiagnosis: diagnosis }),
  };
}
