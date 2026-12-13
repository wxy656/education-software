import { randomUUID } from "node:crypto";
import {
  validateContract, type ErrorNature, type EvidenceProtocolClient, type GraphProtocolClient, type LearnerSnapshot,
  type NeutralAssessmentItem, type PlanSlot, type StageInterventionRecord, type WeeklyDeliveryBundle,
} from "@education-software/contracts";
import { isVerificationFormAllowed, MS_PER_DAY } from "@education-software/learner-engine";
import { buildAntiSpoilerContext, isGoldenClip, planningJson, type OpenAiSettings } from "./recall-and-briefs.js";
import { activityFor, isReady, prerequisitesFor } from "./plan-solver.js";
import { withinPlanningBudget } from "./policy.js";

type Task = Pick<PlanSlot, "taskTier" | "unlockAfterAtomIds" | "unlockAfterEvidence">;

function unlockCheck(snapshot: LearnerSnapshot, nowIso: string) {
  const { completedAtoms } = buildAntiSpoilerContext(snapshot);
  const now = Date.parse(nowIso);
  return ({ unlockAfterAtomIds = [], unlockAfterEvidence: gate }: Task) => {
    if (!unlockAfterAtomIds.every(id => completedAtoms.has(id))) return false;
    if (!gate) return true;
    const state = snapshot.mastery.find(m => m.conceptId === gate.conceptId && m.skillDimension === gate.skillDimension);
    const elapsed = (at?: string) => !!at && now - Date.parse(at) >= gate.minElapsedHours * 3600000;
    return elapsed(state?.firstIndependentSuccessAt) &&
      (!gate.requiredAspect || elapsed(state?.aspectStates?.[gate.requiredAspect]?.firstSuccessAt));
  };
}

export function evaluateStageUnlocks({ delivery, snapshot, nowIso }: {
  delivery: WeeklyDeliveryBundle; snapshot: LearnerSnapshot; nowIso: string;
}) {
  const ready = unlockCheck(snapshot, nowIso);
  const unlocked = (entry: Task) => entry.taskTier === "conditional" && ready(entry);
  return {
    unlockedSlotIds: delivery.plan.slots.filter(unlocked).map(s => s.slotId),
    unlockedAssessmentItemIds: delivery.assessmentSet.items.filter(unlocked).map(i => i.itemId),
    unlockedOfflineTaskIds: delivery.offlineTaskCards.filter(unlocked).map(t => t.taskId),
  };
}

interface Signal {
  isCorrect?: boolean;
  polarity?: string;
  independence?: string;
  struggle?: boolean;
  anomaly?: boolean;
  hasStruggle?: boolean;
  hasAnomaly?: boolean;
  attempts?: Signal[];
  evidence?: Signal[];
  observations?: Signal[];
  wrapUp?: Signal;
}

export function shouldTriggerMidStageDiagnosis(input: Signal | Signal[]): boolean {
  if (Array.isArray(input)) return input.some(shouldTriggerMidStageDiagnosis);
  return input.isCorrect === false || input.polarity === "confirmed_gap" || input.independence === "hinted" ||
    input.independence === "guided" || !!input.struggle || !!input.anomaly ||
    !!input.hasStruggle || !!input.hasAnomaly || !!input.attempts?.some(shouldTriggerMidStageDiagnosis) ||
    !!input.evidence?.some(shouldTriggerMidStageDiagnosis) || !!input.observations?.some(shouldTriggerMidStageDiagnosis) ||
    !!input.wrapUp && shouldTriggerMidStageDiagnosis(input.wrapUp);
}

export interface DiagnosisTrigger extends Signal {
  conceptId?: string;
  conceptIds?: string[];
  skillDimension?: string;
  misconceptionId?: string;
  questionId?: string;
  atomId?: string;
  quote?: string;
  response?: string;
  note?: string;
  prompt?: string;
  options?: NeutralAssessmentItem["options"];
  correctOptionIds?: string[];
}

export interface MidStageDiagnosisDispatcher {
  enqueueIfNeeded(learnerId: string, signal: DiagnosisTrigger | DiagnosisTrigger[]): void;
  flush(): Promise<void>;
}

export function createMidStageDiagnosisDispatcher({ getGraph, getEvidence, getMode, getLlm, onError = console.error }: {
  getGraph: () => GraphProtocolClient | undefined;
  getEvidence: () => EvidenceProtocolClient;
  getMode: () => "rule" | "llm";
  getLlm?: () => DiagnosticianLlm;
  onError?: (error: unknown) => void;
}): MidStageDiagnosisDispatcher {
  const pending = new Map<string, DiagnosisTrigger>();
  const workers = new Map<string, Promise<void>>();
  async function drain(key: string, learnerId: string) {
    while (pending.has(key)) {
      const triggerEvent = pending.get(key)!;
      pending.delete(key);
      try {
        const graph = getGraph();
        if (!graph) continue;
        const evidence = getEvidence();
        const delivery = await evidence.getActiveWeeklyDelivery(learnerId);
        if (!delivery) continue;
        const context = { learnerId, triggerEvent, graph, evidence, delivery, planId: delivery.plan.planId };
        if (getMode() === "llm") {
          if (!getLlm) throw new Error("Missing diagnosis LLM");
          await runMidStageDiagnosis({ ...context, mode: "llm", llm: getLlm() });
        } else await runMidStageDiagnosis({ ...context, mode: "rule" });
      } catch (error) {
        onError(error);
      }
    }
    workers.delete(key);
  }
  return {
    enqueueIfNeeded(learnerId, signal) {
      for (const t of Array.isArray(signal) ? signal : [signal]) {
        if (!shouldTriggerMidStageDiagnosis(t)) continue;
        const conceptIds = t.conceptId ? [t.conceptId] : t.conceptIds ?? [];
        const fields = Object.fromEntries(Object.entries(t).filter(([, value]) => value !== undefined));
        for (const conceptId of conceptIds) {
          const key = JSON.stringify([learnerId, conceptId]);
          pending.set(key, { ...pending.get(key), ...fields, conceptId });
          if (!workers.has(key)) workers.set(key, Promise.resolve().then(() => drain(key, learnerId)));
        }
      }
    },
    async flush() {
      while (workers.size) await Promise.all(workers.values());
    },
  };
}

export type Prescription = Pick<StageInterventionRecord, "action" | "targetAtomId" | "targetWorkId" |
  "activatedItemIds" | "nextLessonNote" | "newApproach" | "rationale"> & {
    diagnosis: { errorNature: ErrorNature; weakSkillAspect: string; knowledgeCause: string };
  };

interface Resource { id: string; atomId?: string; workId?: string; skillDimension?: string; prompt: string }
interface DiagnosisContext {
  triggerEvent: DiagnosisTrigger;
  mastery: LearnerSnapshot["mastery"];
  misconception?: LearnerSnapshot["misconceptions"][number];
  resources: Resource[];
  lookahead: { workId: string; title: string; atomIds: string[] }[];
  bridges: Awaited<ReturnType<GraphProtocolClient["getCrossSubtypeLemmaLinks"]>>;
  neighbors: { id: string; relation: string; label: string }[];
  traps: string[];
}
export type DiagnosticianLlm = (context: DiagnosisContext, signal: AbortSignal) => Promise<Prescription>;

const natures = ["slip", "not_acquired", "forgetting", "persistent_weakness", "context_dependent", "hint_dependent"];
export function createOpenAiDiagnosticianLlm(settings: OpenAiSettings): DiagnosticianLlm {
  const nullable = { type: ["string", "null"] };
  const properties = {
    action: { type: "string", enum: ["defer_to_lookahead", "activate_reserve", "embed_light_probe",
      "advance_remediation_round", "close_misconception", "escalate_to_parent"] },
    targetAtomId: nullable, targetWorkId: nullable, activatedItemIds: { type: "array", items: { type: "string" } },
    nextLessonNote: nullable, newApproach: nullable, rationale: nullable,
    diagnosis: { type: "object", additionalProperties: false, required: ["errorNature", "weakSkillAspect", "knowledgeCause"],
      properties: { errorNature: { type: "string", enum: natures }, weakSkillAspect: { type: "string" }, knowledgeCause: { type: "string" } } },
  };
  return async (context, signal) => {
    const result = await planningJson(settings,
      `Diagnose the trigger on three axes. Use the original skillDimension for weakSkillAspect. Prefer natural recurrence, then 1-2 available resources. Explain in concise Chinese.
For activate_reserve, set activatedItemIds to 1-2 IDs from resources[].id; for embed_light_probe, use 0-2 IDs from resources[].id; for all other actions use [].
For defer_to_lookahead, use only one lookahead entry's workId and atomIds for targetWorkId and targetAtomId respectively. For resource actions use only the chosen resource's workId and atomId. Set missing or inapplicable targets to null. Never use conceptId or resource.id for either target.
For advance_remediation_round, newApproach must be a non-null string distinct from every entry in misconception.triedApproaches. Otherwise use null.`,
      context, signal, { type: "json_schema", json_schema: { name: "prescription", strict: true,
        schema: { type: "object", additionalProperties: false, required: Object.keys(properties), properties } } });
    return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== null)) as Prescription;
  };
}

function rule(context: DiagnosisContext, skill: string, repaired: boolean, rounds: number): Prescription {
  const { triggerEvent, misconception, resources, lookahead } = context;
  const diagnosis = { weakSkillAspect: skill, knowledgeCause: misconception?.knowledgeCause ?? "需区分提取困难与理解偏差",
    errorNature: misconception?.errorNature ?? (triggerEvent.independence === "hinted" || triggerEvent.independence === "guided"
      ? "hint_dependent" : "not_acquired") as ErrorNature };
  if (misconception && repaired) return { diagnosis, action: "close_misconception" };
  if (rounds >= 2) return { diagnosis, action: "escalate_to_parent" };
  if (rounds === 1) return { diagnosis, action: "advance_remediation_round" };
  if (lookahead.length) return { diagnosis, action: "defer_to_lookahead", targetWorkId: lookahead[0].workId,
    nextLessonNote: "等孩子先独立尝试，再确认是否需要提示。" };
  const match = resources.find(r => r.skillDimension === skill);
  if (match) return { diagnosis, action: "activate_reserve", activatedItemIds: [match.id] };
  return { diagnosis, action: "embed_light_probe", nextLessonNote: "换一个熟悉的场景，请孩子独立说说自己的思路。" };
}

export async function runMidStageDiagnosis({
  learnerId, planId, triggerEvent, delivery, graph, evidence, mode, llm, nowIso = new Date().toISOString(),
}: {
  learnerId: string; planId: string; triggerEvent: DiagnosisTrigger; delivery: WeeklyDeliveryBundle;
  graph: GraphProtocolClient; evidence: EvidenceProtocolClient; nowIso?: string;
} & ({ mode: "rule"; llm?: never } | { mode: "llm"; llm: DiagnosticianLlm })): Promise<StageInterventionRecord> {
  const conceptId = triggerEvent.conceptId ?? triggerEvent.conceptIds?.[0];
  if (!conceptId || delivery.plan.planId !== planId) throw new Error("Missing concept or mismatched plan");
  const snapshot = await evidence.queryLearnerSnapshot({ learnerId });
  const mastery = snapshot.mastery.filter(m => m.conceptId === conceptId);
  const misconception = snapshot.misconceptions.find(m => m.conceptId === conceptId && !m.resolvedAt &&
    m.status !== "resolved" && m.status !== "escalated" && (!triggerEvent.misconceptionId || m.misconceptionId === triggerEvent.misconceptionId));
  const aspect = misconception?.weakSkillAspect;
  const known = aspect && (mastery.some(m => m.skillDimension === aspect) ||
    ["listening_comprehension", "decoding_reading", "oral_expression", "written_spelling"].includes(aspect));
  const skill = triggerEvent.skillDimension ?? (known ? aspect : mastery.find(m => m.status !== "mastered")?.skillDimension ?? aspect);
  if (!skill) throw new Error("A weak skill dimension is required");
  const state = mastery.find(m => m.skillDimension === skill);
  const repaired = !!(state?.status === "mastered" && state.firstIndependentSuccessAt && state.repetition.lastReviewAt &&
    Date.parse(state.repetition.lastReviewAt) - Date.parse(state.firstIndependentSuccessAt) >= MS_PER_DAY &&
    (state.distinctSuccessQuestionIds.length >= 2 || (state.distinctSuccessWorkIds?.length ?? 0) >= 2));
  const tried = misconception?.triedApproaches ?? [];
  const rounds = Math.max(misconception?.remediationRound ?? 0, new Set(tried).size);
  const ready = unlockCheck(snapshot, nowIso);
  const { exposedWorks, completedAtoms, isAtomSafelyExposed } = buildAntiSpoilerContext(snapshot);
  const past = await evidence.listStageInterventions?.(learnerId, { planId }) ?? [];
  const used = new Set([...past.flatMap(r => r.activatedItemIds ?? []), ...mastery.flatMap(m => m.distinctSuccessQuestionIds),
    triggerEvent.questionId, triggerEvent.atomId]);
  const resources: Resource[] = [];
  const available = new Set<string>();
  const slots = delivery.plan.slots;
  const pool = (entry: Task) => (entry.taskTier === "reserve" || entry.taskTier === "conditional") && ready(entry);
  const details = new Map<string, Awaited<ReturnType<GraphProtocolClient["getWorkDetail"]>>>();
  async function eligible(workId: string, atomId: string) {
    if (used.has(atomId) || completedAtoms.has(atomId)) return false;
    if (!details.has(workId)) details.set(workId, await graph.getWorkDetail(workId));
    const work = details.get(workId);
    const atom = work?.atoms.find(a => a.atomId === atomId);
    if (!work || !atom || !isReady(atom)) return false;
    if (activityFor(atom, work) === "review_clip") return isGoldenClip(atom) && exposedWorks.has(workId);
    const required = prerequisitesFor(atom, work);
    return required.length ? required.every(a => completedAtoms.has(a.atomId)) :
      isAtomSafelyExposed(workId, atomId, work.atoms);
  }
  for (const slot of slots) {
    if (pool(slot) && await eligible(slot.workId, slot.atomId)) available.add(slot.atomId);
  }
  for (const item of delivery.assessmentSet.items) {
    if (!pool(item) || item.conflictFlag || used.has(item.itemId) || used.has(item.atomId) || completedAtoms.has(item.atomId)) continue;
    const slot = slots.find(s => s.atomId === item.atomId);
    const workId = item.workId ?? slot?.workId;
    if (!workId || !isVerificationFormAllowed(item.skillDimension, item.interactionFormId, item.verificationAspect) ||
      !(slot ? available.has(item.atomId) && slot.workId === workId : await eligible(workId, item.atomId))) continue;
    resources.push({ id: item.itemId, atomId: item.atomId, workId, skillDimension: item.skillDimension, prompt: item.prompt });
  }
  for (const card of delivery.offlineTaskCards) {
    if (!pool(card) || used.has(card.taskId)) continue;
    const slot = slots.find(s => s.slotId === card.slotId);
    if (card.slotId && (!slot || !available.has(slot.atomId))) continue;
    resources.push({ id: card.taskId, atomId: slot?.atomId, workId: slot?.workId,
      skillDimension: card.skillDimension, prompt: card.instructions });
  }
  for (const slot of slots) {
    if (!available.has(slot.atomId) || delivery.assessmentSet.items.some(i => i.atomId === slot.atomId) ||
      delivery.offlineTaskCards.some(c => c.slotId === slot.slotId)) continue;
    resources.push({ id: slot.slotId, atomId: slot.atomId, workId: slot.workId, prompt: slot.rationale });
  }
  const lookahead: DiagnosisContext["lookahead"] = [];
  const future = delivery.lessonBriefs.flatMap(b => b.lookaheadFocus ?? []).filter(n => n.conceptId === conceptId);
  for (const id of [...new Set(future.map(n => n.upcomingWorkId))].slice(0, 5)) {
    const detail = await graph.getWorkDetail(id);
    if (!detail || detail.work.mediaStatus && detail.work.mediaStatus !== "ready") continue;
    const atomIds = detail.atoms.filter(a => isReady(a) && !completedAtoms.has(a.atomId) &&
      ["read", "teach"].includes(activityFor(a, detail))).map(a => a.atomId);
    if (atomIds.length) lookahead.push({ workId: id, title: detail.work.title, atomIds });
  }
  if (mode === "llm") {
    const series = await graph.listSeries();
    for (const { seriesId, genre } of series) {
      if (genre !== "graded_reader" || lookahead.length >= 5) continue;
      const last = slots.findLast(s => s.seriesId === seriesId && s.activityKind === "read");
      const cursor = snapshot.seriesCursors.find(c => c.seriesId === seriesId);
      const fromWorkId = last?.workId ?? cursor?.nextWorkId;
      if (!fromWorkId) continue;
      const upcoming = await graph.getProgression({ seriesId, fromWorkId, limit: 6 });
      for (const work of upcoming) {
        if (lookahead.length === 5) break;
        if (work.workId === last?.workId || lookahead.some(w => w.workId === work.workId) ||
          work.mediaStatus && work.mediaStatus !== "ready") continue;
        const detail = await graph.getWorkDetail(work.workId);
        const atomIds = detail?.atoms.filter(a => isReady(a) && !completedAtoms.has(a.atomId) &&
          activityFor(a, detail) === "read").map(a => a.atomId);
        if (atomIds?.length) lookahead.push({ workId: work.workId, title: work.title, atomIds });
      }
    }
  }
  const neighbors: DiagnosisContext["neighbors"] = [];
  const root = await graph.getConceptNeighborhood(conceptId);
  for (const edge of root?.edges ?? []) {
    if (edge.type === "requires" && edge.toId !== conceptId) continue;
    const id = edge.fromId === conceptId ? edge.toId : edge.fromId;
    const node = await graph.getConceptNeighborhood(id);
    if (!node) continue;
    neighbors.push({ id, relation: edge.type, label: node.concept.displayText ?? node.concept.prototype });
    if (edge.type === "requires") for (const next of node.edges.filter(e => e.type === "requires" && e.toId === id)) {
      const deeper = await graph.getConceptNeighborhood(next.fromId);
      if (deeper) neighbors.push({ id: next.fromId, relation: "requires", label: deeper.concept.prototype });
    }
  }
  const question = delivery.assessmentSet.items.find(i => i.itemId === triggerEvent.questionId || i.atomId === triggerEvent.atomId);
  const context: DiagnosisContext = { triggerEvent: { prompt: question?.prompt, quote: question?.sourceAnchor.quote,
    options: question?.options, correctOptionIds: question?.correctOptionIds, ...triggerEvent },
    mastery, misconception, resources, lookahead, neighbors, traps: root?.traps.map(t => t.description) ?? [],
    bridges: await graph.getCrossSubtypeLemmaLinks({ conceptIds: [conceptId] }) };
  const result = mode === "llm" ? await withinPlanningBudget(signal => llm(structuredClone(context), signal)) :
    rule(context, skill, repaired, rounds);
  const { targetAtomId, targetWorkId, activatedItemIds = [], diagnosis } = result;
  let { action, newApproach } = result;
  const targetAllowed = action === "defer_to_lookahead"
    ? lookahead.some(w => w.workId === targetWorkId && (!targetAtomId || w.atomIds.includes(targetAtomId)))
    : !targetWorkId && !targetAtomId || resources.some(r =>
      (!targetWorkId || r.workId === targetWorkId) && (!targetAtomId || r.atomId === targetAtomId));
  if (!targetAllowed || !natures.includes(diagnosis.errorNature) || activatedItemIds.length > 2 ||
    activatedItemIds.some(id => !resources.some(r => r.id === id))) {
    throw new Error("Invalid diagnosis or unavailable resource");
  }
  if (action === "activate_reserve" && !activatedItemIds.length ||
    activatedItemIds.length > 0 && action !== "activate_reserve" && action !== "embed_light_probe" ||
    ["advance_remediation_round", "close_misconception", "escalate_to_parent"].includes(action) && !misconception) {
    throw new Error("Prescription lacks a valid target");
  }
  if (action === "close_misconception" && !repaired) throw new Error("Insufficient independent evidence for closure");
  if (action === "escalate_to_parent" && rounds < 2) action = "advance_remediation_round";
  if (action === "advance_remediation_round" && (!newApproach || tried.includes(newApproach))) {
    newApproach = ["用熟悉实例做最小对比", "先示范再逐步撤去提示", "换情境让孩子反向讲解"].find(a => !tried.includes(a));
    if (!newApproach) throw new Error("A different remediation approach is required");
  }
  const record: StageInterventionRecord = { ...result, action, newApproach, diagnosis: { ...diagnosis, weakSkillAspect: skill },
    interventionId: randomUUID(), learnerId,
    planId, conceptId, misconceptionId: misconception?.misconceptionId,
    status: action === "close_misconception" ? "applied" : "active", createdAt: nowIso, updatedAt: nowIso };
  if (!validateContract("stageInterventionRecord", record).ok) throw new Error("Invalid intervention");
  if (!evidence.saveStageIntervention || misconception && !evidence.updateMisconceptionRemediation ||
    action === "escalate_to_parent" && !evidence.saveParentDiagnosisCard) throw new Error("Intervention storage unavailable");
  if (action === "close_misconception") {
    for (const r of past) if (r.conceptId === conceptId && r.status === "active") {
      await evidence.saveStageIntervention({ ...r, status: "applied", updatedAt: nowIso });
    }
  }
  await evidence.saveStageIntervention(record);
  if (misconception) {
    await evidence.updateMisconceptionRemediation!(learnerId, misconception.misconceptionId, {
      ...diagnosis, weakSkillAspect: skill,
      ...(action === "advance_remediation_round" && { triedApproach: newApproach, remediationRound: rounds ? 2 : 1 }),
      ...(action === "close_misconception" && { status: "resolved", resolvedAt: nowIso }),
      ...(action === "escalate_to_parent" && { status: "escalated" }),
      ...(action === "embed_light_probe" && { status: "probe_pending" }),
    });
    if (action === "escalate_to_parent") await evidence.saveParentDiagnosisCard!({
      cardId: randomUUID(), learnerId, conceptId, misconceptionId: misconception.misconceptionId, weakSkillAspect: skill,
      summary: result.rationale ?? misconception.patternSummary, status: "pending", createdAt: nowIso,
      triedRounds: Array.from({ length: rounds }, (_, i) => ({ round: i + 1, approach: tried[i] ?? "未记录具体方法",
        outcome: misconception.patternSummary })),
      suggestedParentActions: ["请和老师一起查看孩子的原始作答，换一个熟悉的例子让孩子独立演示。"],
    });
  }
  return record;
}
