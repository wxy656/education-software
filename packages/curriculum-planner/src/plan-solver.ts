import { randomUUID } from "node:crypto";
import type {
  AtomProgressRecord, EffectivePlanningPolicy, EvidenceProtocolClient, FindAtomsResponse, GraphProtocolClient,
  GraphWorkDetail, LearningAtom, LessonBrief, NeutralAssessmentItem, OfflineTaskCard, PlanSlot, SourceAnchor, WeeklyDeliveryBundle,
} from "@education-software/contracts";
import { MS_PER_DAY, rankForgettingQueue } from "@education-software/learner-engine";
import { deriveConceptTiers, withinPlanningBudget } from "./policy.js";

const MS_PER_MINUTE = 60_000;
const MAX_REVIEW_CLIPS = 4;
const CONCEPTS_PER_VERIFICATION_CARD = 6;
const MAX_ADDITIONAL_VERIFICATION_CONCEPTS = 24;
const supplementalGenres = new Set(["graded_reader", "chapter_book", "authentic_video"]);
const reviewForms = ["audio_scene_choice", "audio_picture_match"];
const readingTypes = ["reader_text", "chapter_reading", "read", "reading"];
const teachingTypes = ["lecture_segment", "episode_full", "teach", "textbook_pages"];
type Kind = NonNullable<PlanSlot["activityKind"]>;
type Candidate = FindAtomsResponse[number];

export interface SolveWeeklyPlanParams {
  learnerId: string;
  effectivePolicy: EffectivePlanningPolicy;
  graph: GraphProtocolClient;
  evidence: EvidenceProtocolClient;
  reviewDueBy?: string;
  generatedAt?: string;
  planId?: string;
}

export interface PlanSolver {
  solve(params: SolveWeeklyPlanParams): Promise<WeeklyDeliveryBundle>;
}

export interface DefaultPlanSolverOptions {
  splitLongVideos?: boolean;
  rerankCandidates?: (input: {
    candidateAtomIds: readonly string[];
    conceptIds: readonly string[];
    signal: AbortSignal;
  }) => Promise<readonly string[]>;
}

export function createOpenAiPlanReranker({ baseUrl, apiKey, model, fetchImpl = fetch }: {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}): NonNullable<DefaultPlanSolverOptions["rerankCandidates"]> {
  return async ({ signal, candidateAtomIds, conceptIds }) => {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST", signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        response_format: { type: "json_object" },
        messages: [{
          role: "system",
          content: "Rank the supplied review atoms for the focus concepts. Return JSON with an orderedAtomIds array using only candidate IDs.",
        }, { role: "user", content: JSON.stringify({ candidateAtomIds, conceptIds }) }],
      }),
    });
    if (!response.ok) throw new Error(`Plan reranker returned HTTP ${response.status}`);
    const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("Plan reranker returned no ranking");
    const { orderedAtomIds }: { orderedAtomIds?: string[] } = JSON.parse(content);
    if (!Array.isArray(orderedAtomIds) || !orderedAtomIds.every(id => typeof id === "string")) {
      throw new Error("Plan reranker returned an invalid ranking");
    }
    const candidates = new Set(candidateAtomIds);
    return unique(orderedAtomIds.filter(id => candidates.has(id)));
  };
}

export const isComplete = (status?: AtomProgressRecord["status"]) =>
  status === "completed" || status === "external_completed";

export const isReady = (atom: LearningAtom) =>
  !atom.conflictFlag && (atom.mediaStatus === undefined || atom.mediaStatus === "ready");

const isVideo = (atom: LearningAtom) => ["lecture_segment", "episode_full", "workbook_walkthrough"].includes(atom.atomType)
  || atom.interactionFormId === "video_lesson_watch";
const oralForms = new Set(["oral_retell", "reading_comprehension_qa", "oral_response", "speaking"]);
const paperForms = new Set(["picture_write_word", "fill_in_blank", "listen_tick_or_color", "sentence_writing"]);
const isReviewClip = (atom: LearningAtom) => ["golden_audio_clip", "review_clip"].includes(atom.atomType) ||
  (atom.origin === "ai_derived" && !atom.preparedAdaptationDraft && atom.atomType !== "controlled_adaptation" &&
    reviewForms.includes(atom.interactionFormId ?? "") && (atom.durationMs ?? Infinity) <= 8_000);
const unique = (values: Iterable<string>) => [...new Set(values)];

export function activityFor(atom: LearningAtom, detail: GraphWorkDetail): Kind {
  const type = atom.atomType;
  if (readingTypes.includes(type)) return "read";
  if (teachingTypes.includes(type)) return "teach";
  if (["reader_quiz_item", "reader_quiz", "raz_quiz", "reader_extended_response"].includes(type)) return "quiz";
  if (/^(?:unit_)?(?:test|assessment)(?:_|$)/.test(type) ||
    detail.appearances.some(a => a.atomId === atom.atomId && a.pedagogicalRole === "unit_assessment")) return "assessment";
  if (type === "quiz" || type === "quiz_item") {
    return detail.atoms.some(a => teachingTypes.includes(a.atomType)) &&
      !detail.atoms.some(a => readingTypes.includes(a.atomType)) ? "assessment" : "quiz";
  }
  if (isReviewClip(atom)) return "review_clip";
  if (oralForms.has(atom.interactionFormId ?? "") || paperForms.has(atom.interactionFormId ?? "") ||
    ["chapter_qa", "retell_scaffold", "paper_oral", "paper_task", "oral_task", "paper_or_oral_item", "worksheet"].includes(type)) {
    return "offline_task";
  }
  return "practice";
}

export function prerequisitesFor(atom: LearningAtom, detail: GraphWorkDetail, kind = activityFor(atom, detail)): LearningAtom[] {
  if (["chapter_qa", "retell_scaffold"].includes(atom.atomType)) {
    const chapters = detail.atoms.filter(a => a.atomType === "chapter_reading");
    const page = atom.sourceAnchor.pdfPage;
    const chapter = chapters.find(a => page !== undefined && a.sourceAnchor.pdfPage !== undefined &&
      page >= a.sourceAnchor.pdfPage && page <= (a.sourceAnchor.endPdfPage ?? a.sourceAnchor.pdfPage)) ??
      chapters.findLast(a => a.order < atom.order) ?? (chapters.length === 1 ? chapters[0] : undefined);
    return chapter ? [chapter] : [];
  }
  if (kind === "quiz") return detail.atoms.filter(a => ["reader_text", "read", "reading"].includes(a.atomType));
  if (kind === "assessment" || kind === "practice" || kind === "offline_task") {
    const teaching = detail.atoms.filter(a => activityFor(a, detail) === "teach");
    if (kind === "assessment") return teaching;
    const prior = teaching.filter(a => a.order < atom.order);
    return prior.length ? prior : teaching.slice(0, 1);
  }
  return [];
}

export function needsReading(atom: LearningAtom, kind: Kind): boolean {
  return kind === "quiz" || ["chapter_qa", "retell_scaffold"].includes(atom.atomType);
}

export const isLongitudinalAtom = (atom: LearningAtom) => atom.atomType !== "source_reference" && !isReviewClip(atom) && isReady(atom);
export const availableMinutes = (policy: EffectivePlanningPolicy, day: number) =>
  day <= 5 ? policy.weekdayMinutes : policy.weekendMinutes;
export const playbackBounds = (atom: LearningAtom) => {
  const startMs = atom.sourceAnchor.startMs ?? 0;
  return { startMs, endMs: atom.sourceAnchor.endMs ?? startMs + (atom.durationMs ?? 0) };
};

interface WorkQueue { detail: GraphWorkDetail; pending: LearningAtom[] }

export class DefaultPlanSolver implements PlanSolver {
  constructor(private readonly options: DefaultPlanSolverOptions = {}) {}

  async solve({
    learnerId, effectivePolicy: policy, graph, evidence,
    generatedAt = new Date().toISOString(), reviewDueBy = new Date(Date.parse(generatedAt) + 6 * MS_PER_DAY).toISOString(),
    planId = randomUUID(),
  }: SolveWeeklyPlanParams): Promise<WeeklyDeliveryBundle> {
    const [snapshot, series] = await Promise.all([
      evidence.queryLearnerSnapshot({ learnerId, reviewDueBy }), graph.listSeries(),
    ]);
    const seriesById = new Map(series.map(entry => [entry.seriesId, entry]));
    const details = new Map<string, Promise<GraphWorkDetail | null>>();
    const workDetail = (workId: string) => {
      let detail = details.get(workId);
      if (!detail) details.set(workId, detail = graph.getWorkDetail(workId));
      return detail;
    };
    const progress = new Map(snapshot.atomProgress.map(record => [record.atomId, record]));
    const exposures = new Set(snapshot.exposedWorks.map(({ workId }) => workId));
    const exclusions = new Set(policy.excludedWorkIds);
    const completed = new Set(snapshot.atomProgress.filter(record => isComplete(record.status)).map(record => record.atomId));
    const carryovers = policy.carryOverUnfinished ? snapshot.atomProgress.filter(record => record.status === "in_progress") : [];
    const carryIds = new Set(carryovers.map(record => record.atomId));
    const carryWorks = new Set(carryovers.map(record => record.workId));
    const activeSeries = Object.entries(policy.seriesTargets)
      .filter(([seriesId, target]) => target > 0 && seriesById.has(seriesId))
      .sort(([a], [b]) => Number(b === policy.curriculumProfile.mainSeriesId) - Number(a === policy.curriculumProfile.mainSeriesId)
        || a.localeCompare(b));
    const queues = await Promise.all(activeSeries.map(async ([seriesId, target]) => {
      const works = (await graph.getProgression({ seriesId })).toSorted((a, b) => a.order - b.order);
      const cursor = snapshot.seriesCursors.find(record => record.seriesId === seriesId);
      const cursorIndex = Math.max(0, works.findIndex(work => work.workId === cursor?.nextWorkId));
      const queue: WorkQueue[] = [];
      for (const [index, work] of works.entries()) {
        if (exclusions.has(work.workId)) continue;
        if (index < cursorIndex && !carryWorks.has(undefined) && !carryWorks.has(work.workId)) continue;
        const detail = await workDetail(work.workId);
        if (!detail) continue;
        if (index < cursorIndex && !detail.atoms.some(atom => carryIds.has(atom.atomId))) continue;
        const pending = detail.atoms.filter(atom => isLongitudinalAtom(atom) && !completed.has(atom.atomId))
          .toSorted((a, b) => a.order - b.order);
        if (pending.length) queue.push({ detail, pending });
        if (queue.length >= target) break;
      }
      return queue;
    }));

    const days = Array.from({ length: 7 }, (_, i) => i + 1);
    const remainingMs = days.map(day => Math.floor(availableMinutes(policy, day) * MS_PER_MINUTE));
    const studyDays = days.filter(day => remainingMs[day - 1] > 0);
    const unitIntervals = new Map<string, number>();
    for (const queue of queues) {
      const work = queue[0]?.detail.work;
      if (!work) continue;
      const genre = seriesById.get(work.seriesId)?.genre;
      if (!genre || !supplementalGenres.has(genre)) continue;
      const units = genre === "chapter_book" ? queue.reduce((count, { pending }) =>
        count + pending.filter(atom => atom.atomType === "chapter_reading").length, 0) : queue.length;
      unitIntervals.set(work.seriesId, units > 1 ? Math.max(1, Math.floor(studyDays.length / units)) : 1);
    }
    const lastUnit = new Map<string, { id: string; dayPosition: number }>();
    const slots: PlanSlot[] = [];
    const finalDays = new Map<string, number>();
    const offsets = new Map<string, number>();
    const scheduledDetails = new Map<string, GraphWorkDetail>();
    const admission = new Map<string, number>();
    const position = (atom: LearningAtom) => carryIds.has(atom.atomId) ? progress.get(atom.atomId)?.positionMs ?? 0 : 0;
    const startAt = (atom: LearningAtom, bounds = playbackBounds(atom)) =>
      offsets.get(atom.atomId) ?? Math.min(bounds.endMs, bounds.startMs + position(atom));
    const remainingDuration = (atom: LearningAtom, kind: Kind) => {
      const bounds = playbackBounds(atom);
      if (isVideo(atom) && bounds.endMs > bounds.startMs) return bounds.endMs - startAt(atom, bounds);
      const estimate = atom.durationMs ?? (atom.wordCount ? Math.max(MS_PER_MINUTE, atom.wordCount * 750) :
        kind === "teach" || kind === "read" ? 3 * MS_PER_MINUTE : MS_PER_MINUTE);
      return Math.max(1, estimate - (atom.durationMs === undefined ? 0 : position(atom)));
    };
    const atomConcepts = (detail: GraphWorkDetail, atomId: string) =>
      unique(detail.appearances.filter(a => a.atomId === atomId).map(a => a.conceptId));
    const addSlot = (day: number, detail: GraphWorkDetail, atom: LearningAtom, kind: Kind, durationMs: number,
      playback?: PlanSlot["playback"]) => {
      const isCarryover = carryIds.has(atom.atomId) && kind !== "review_clip";
      remainingMs[day - 1] -= durationMs;
      slots.push({
        slotId: `${planId}:slot:${slots.length + 1}`, dayIndex: day, workId: atom.workId, atomId: atom.atomId,
        seriesId: detail.work.seriesId, activityKind: kind, focusConceptIds: atomConcepts(detail, atom.atomId),
        ...(isCarryover && { isCarryover }), ...(playback && { playback }), estimatedMinutes: durationMs / MS_PER_MINUTE,
        rationale: isCarryover ? "Resume unfinished activity" :
          kind === "review_clip" ? "Reinforce a focus concept with familiar audio" : "Advance series in curriculum order",
      });
      scheduledDetails.set(atom.workId, detail);
      if (kind !== "review_clip" && !admission.has(atom.workId)) admission.set(atom.workId, day);
    };

    // Allocate the backbone first so review never displaces work or changes series order.
    for (const [dayPosition, day] of studyDays.entries()) {
      const dailyBudget = remainingMs[day - 1];
      const laterBudgets = studyDays.slice(dayPosition + 1).map(day => remainingMs[day - 1]);
      const laterCapacity = laterBudgets.reduce((sum, budget) => sum + budget, 0);
      const usableDays = 1 + laterBudgets.length;
      const pendingDurations = queues.flatMap(queue => queue.flatMap(({ detail, pending }) =>
        pending.map(atom => remainingDuration(atom, activityFor(atom, detail)))));
      let pendingMs = pendingDurations.reduce((sum, duration) => sum + duration, 0);
      // Balance both time and slot count, since short items can otherwise pile up around long videos.
      const timeGoal = Math.max(pendingMs / usableDays, pendingMs - laterCapacity);
      const slotGoal = Math.ceil(pendingDurations.length / usableDays);
      const seriesSlots = new Map<string, number>();
      const seriesUnits = new Map<string, string>();
      const dayStart = slots.length;
      while (remainingMs[day - 1] > 0) {
        const heads = queues.flatMap(queue => queue[0] ? [{ queue, work: queue[0] }] : []);
        heads.sort((a, b) =>
          Number(b.work.pending.some(atom => carryIds.has(atom.atomId))) - Number(a.work.pending.some(atom => carryIds.has(atom.atomId))) ||
          (seriesSlots.get(a.work.detail.work.seriesId) ?? 0) - (seriesSlots.get(b.work.detail.work.seriesId) ?? 0));
        let placed = false;
        for (const { queue, work: { detail, pending } } of heads) {
          const unlocked = (atom: LearningAtom) => {
            const kind = activityFor(atom, detail);
            const requirements = prerequisitesFor(atom, detail, kind);
            return (!needsReading(atom, kind) || requirements.length > 0) &&
              requirements.every(required => completed.has(required.atomId));
          };
          const ordered = pending.toSorted((a, b) => Number(carryIds.has(b.atomId)) - Number(carryIds.has(a.atomId)));
          const atom = pending.find(atom => offsets.has(atom.atomId)) ?? ordered.find(unlocked);
          if (!atom) continue;
          const kind = activityFor(atom, detail);
          const video = isVideo(atom);
          const bounds = playbackBounds(atom);
          const startMs = startAt(atom, bounds);
          const durationMs = remainingDuration(atom, kind);
          const today = remainingMs[day - 1];
          const futureFits = !offsets.has(atom.atomId) && laterBudgets.some(budget => budget >= durationMs);
          const canSplit = video && bounds.endMs > startMs && this.options.splitLongVideos !== false;
          const split = canSplit && !futureFits;
          if (durationMs > today && !split) continue;

          const { seriesId, workId } = detail.work;
          const genre = seriesById.get(seriesId)?.genre;
          const reading = needsReading(atom, kind) ? prerequisitesFor(atom, detail, kind) : [];
          const unit = genre === "chapter_book" ? reading[0]?.atomId ?? atom.atomId : workId;
          const priorUnit = seriesUnits.get(seriesId);
          const interval = unitIntervals.get(seriesId);
          const previous = lastUnit.get(seriesId);
          const followUp = reading.some(a => (finalDays.get(a.atomId) ?? -1) >= day - 1);
          const followUpDue = reading.some(a => (finalDays.get(a.atomId) ?? day) < day);
          const canWait = futureFits || (canSplit && !offsets.has(atom.atomId) && laterCapacity >= durationMs);
          if (canWait && !carryIds.has(atom.atomId)) {
            if (interval && !followUp) {
              if (priorUnit && priorUnit !== unit) continue;
              if (previous && previous.id !== unit) {
                const delay = previous.dayPosition + interval - dayPosition;
                if (delay > 0 && laterBudgets.slice(delay - 1).some(budget => budget >= durationMs)) continue;
              }
            }
            const reachedGoal = slots.length - dayStart >= slotGoal || dailyBudget - today >= timeGoal;
            if (reachedGoal && !followUpDue && pendingMs <= laterCapacity) continue;
          }
          const allotted = Math.min(durationMs, today);
          const endMs = startMs + allotted;
          const playback = video && bounds.endMs > startMs && (startMs > bounds.startMs || endMs < bounds.endMs)
            ? { startMs, endMs } : undefined;
          addSlot(day, detail, atom, kind, allotted, playback);
          pendingMs -= allotted;
          seriesSlots.set(seriesId, (seriesSlots.get(seriesId) ?? 0) + 1);
          seriesUnits.set(seriesId, unit);
          if (interval && previous?.id !== unit) lastUnit.set(seriesId, { id: unit, dayPosition });
          if (allotted === durationMs) {
            completed.add(atom.atomId);
            finalDays.set(atom.atomId, day);
            pending.splice(pending.indexOf(atom), 1);
            if (!pending.length) queue.shift();
          } else {
            offsets.set(atom.atomId, endMs);
          }
          placed = true;
          break;
        }
        if (!placed) break;
      }
    }

    const longitudinal = [...scheduledDetails.values()];
    const appearances = longitudinal.flatMap(detail => detail.appearances);
    const tiers = deriveConceptTiers(policy.curriculumProfile, appearances);
    const custom = new Map(snapshot.customConcepts.map(concept => [concept.conceptId, concept]));
    const canonicalIds = new Map<string, Promise<string | null>>();
    const canonical = (id: string) => {
      let value = canonicalIds.get(id);
      if (!value) canonicalIds.set(id, value = custom.has(id) ? Promise.resolve(id) : graph.resolveConceptId(id));
      return value;
    };
    const resolveConcepts = async (ids: string[]) => unique((await Promise.all(ids.map(canonical))).flatMap(id => id ? [id] : []));
    const explicitFocus = await resolveConcepts(policy.focusConceptIds ?? []);
    const themes = policy.focusThemeIds ?? [];
    const themed = themes.length ? await graph.findAtoms({ themeIds: themes }) : [];
    const themedFocus = await resolveConcepts(themed.flatMap(candidate => candidate.appearances.map(a => a.conceptId)));
    const priority = new Map<string, number>();
    const ranked = rankForgettingQueue(snapshot.mastery.map(({ conceptId, ...state }) => ({ ...state, unitKey: conceptId })), reviewDueBy);
    const riskIds = await Promise.all(ranked.map(({ state }) => canonical(state.unitKey)));
    for (const [index, id] of riskIds.entries()) {
      if (id && !priority.has(id)) priority.set(id, ranked[index].priorityScore);
    }
    const misconceptions = await resolveConcepts(snapshot.misconceptions.toSorted((a, b) =>
      b.occurrenceCount - a.occurrenceCount || b.lastOccurredAt.localeCompare(a.lastOccurredAt))
      .map(record => record.conceptId));
    const appearingConcepts = new Set(appearances.map(appearance => appearance.conceptId));
    const verification = new Set([
      ...explicitFocus, ...misconceptions, ...priority.keys(),
      ...[...tiers].filter(([id, tier]) => tier === "tier1_productive" && appearingConcepts.has(id)).map(([id]) => id),
      ...themedFocus,
    ]);
    const query = { conceptIds: [...verification], includeConflicts: false, includeUnreadyMedia: false };
    const [reinforcement, reviewPool, matches] = await Promise.all([
      verification.size ? graph.findAtoms({
        ...query, origins: ["ai_derived"], interactionFormIds: reviewForms, maxDurationMs: 8_000,
      }) : [],
      verification.size ? graph.findAtoms(query) : [],
      Promise.all(longitudinal.map(async detail => [detail.work.workId,
        await graph.getCrossSeriesMatches({ workId: detail.work.workId })] as const)),
    ]);
    const lateral = new Map(matches);
    const score = (candidate: Candidate) => Math.max(0, ...candidate.appearances.map(a =>
      (verification.has(a.conceptId) ? 1 : 0) + (priority.get(a.conceptId) ?? 0)));
    const eligible = reinforcement.filter(({ atom }) => exposures.has(atom.workId) && !exclusions.has(atom.workId) &&
      !isComplete(progress.get(atom.atomId)?.status) &&
      isReady(atom) && isReviewClip(atom) && atom.origin === "ai_derived" && reviewForms.includes(atom.interactionFormId ?? "") &&
        atom.durationMs !== undefined && atom.durationMs > 0 && atom.durationMs <= 8_000)
      .sort((a, b) => score(b) - score(a) || a.atom.atomId.localeCompare(b.atom.atomId));
    const eligibleById = new Map(eligible.map(candidate => [candidate.atom.atomId, candidate]));
    const rerank = this.options.rerankCandidates;
    const preferred = rerank && eligible.length ? await withinPlanningBudget(signal => rerank({
      candidateAtomIds: [...eligibleById.keys()], conceptIds: query.conceptIds, signal,
    })) : [];
    const summoned = new Map<string, Candidate>();
    const reviewCounts = days.map(() => 0);
    for (const id of unique([...preferred, ...eligibleById.keys()])) {
      const candidate = eligibleById.get(id);
      if (!candidate || summoned.size >= MAX_REVIEW_CLIPS) continue;
      const { atom } = candidate;
      const durationMs = atom.durationMs ?? 0;
      const [day] = days.filter(day => remainingMs[day - 1] >= durationMs).sort((a, b) =>
        reviewCounts[a - 1] - reviewCounts[b - 1] || remainingMs[b - 1] - remainingMs[a - 1]);
      if (!day) continue;
      const detail = await workDetail(atom.workId);
      if (!detail) continue;
      summoned.set(id, candidate);
      reviewCounts[day - 1]++;
      addSlot(day, detail, atom, "review_clip", durationMs);
    }
    slots.sort((a, b) => a.dayIndex - b.dayIndex);

    const candidates = new Map<string, Candidate>();
    for (const detail of longitudinal) {
      for (const atom of detail.atoms) {
        if (isLongitudinalAtom(atom)) {
          candidates.set(atom.atomId, { atom, appearances: detail.appearances.filter(a => a.atomId === atom.atomId) });
        }
      }
    }
    for (const candidate of reviewPool) {
      if (isLongitudinalAtom(candidate.atom) && !candidates.has(candidate.atom.atomId)) candidates.set(candidate.atom.atomId, candidate);
    }
    for (const [id, candidate] of summoned) candidates.set(id, candidate);

    const pendingItems: Array<{ item: NeutralAssessmentItem; earliest: number; priority: number }> = [];
    for (const candidate of candidates.values()) {
      const { atom } = candidate;
      const draft = atom.preparedAdaptationDraft;
      const choices = draft?.options ?? atom.options;
      const keys = draft?.correctOptionIds ?? atom.correctOptionIds;
      const clip = summoned.has(atom.atomId);
      const objective = keys?.length && keys.every(key => choices?.some(option => option.optionId === key));
      if (!isReady(atom) || exclusions.has(atom.workId) || (!objective && !clip)) continue;
      const detail = await workDetail(atom.workId);
      if (!detail) continue;
      const kind = activityFor(atom, detail);
      const scheduled = admission.has(atom.workId);
      const exposed = exposures.has(atom.workId);
      if (seriesById.get(detail.work.seriesId)?.genre === "graded_reader" && !scheduled && !exposed) continue;
      const required = prerequisitesFor(atom, detail, kind);
      if (needsReading(atom, kind) && !required.length) continue;
      if (required.some(a => !completed.has(a.atomId)) && !(kind === "quiz" && exposed && !scheduled)) continue;
      const earliest = Math.max(admission.get(atom.workId) ?? 1,
        ...required.map(a => finalDays.get(a.atomId) ?? 1), slots.find(slot => clip && slot.atomId === atom.atomId)?.dayIndex ?? 1);
      const skills = atom.skillDimensionIds?.length ? atom.skillDimensionIds : detail.work.skillDimensionIds;
      const skillDimension = [...skills].sort((a, b) => (policy.skillWeights[b] ?? 0) - (policy.skillWeights[a] ?? 0))[0]
        ?? (clip ? "listening_comprehension" : "general");
      const item: NeutralAssessmentItem = {
        itemId: atom.atomId, atomId: atom.atomId, workId: atom.workId, seriesId: detail.work.seriesId,
        conceptIds: unique(candidate.appearances.map(a => a.conceptId)),
        skillDimension, interactionFormId: draft?.interactionFormId ?? atom.interactionFormId ?? "single_choice",
        prompt: draft?.prompt ?? atom.prompt ?? atom.title ?? (clip ? "Listen to the original audio and identify the scene." : detail.work.title),
        ...(draft?.passage || atom.passage ? { passage: draft?.passage ?? atom.passage } : {}),
        sourceAnchor: draft?.sourceAnchor ?? atom.sourceAnchor,
        ...(draft?.audioRelPath && { audioRelPath: draft.audioRelPath }),
        ...(draft?.imageRelPath && { imageRelPath: draft.imageRelPath }),
        ...(objective && { options: choices, correctOptionIds: keys }),
        ...(atom.preparedMediaSlices?.length && { preparedMediaSlices: atom.preparedMediaSlices }),
        ...(kind === "assessment" && { assessmentWeight: "unit_test" }),
      };
      pendingItems.push({ item, earliest, priority: score(candidate) + (policy.skillWeights[skillDimension] ?? 0) });
    }

    pendingItems.sort((a, b) => b.priority - a.priority || a.earliest - b.earliest || a.item.itemId.localeCompare(b.item.itemId));
    const neighborhoodIds = unique([
      ...verification, ...slots.flatMap(slot => slot.focusConceptIds ?? []), ...pendingItems.flatMap(({ item }) => item.conceptIds),
    ]).filter(id => !id.startsWith("custom:"));
    const neighborhoods = new Map(await Promise.all(neighborhoodIds.map(async id =>
      [id, await graph.getConceptNeighborhood(id)] as const)));
    const conceptLabel = (id: string) => {
      const concept = neighborhoods.get(id)?.concept;
      return concept?.displayText ?? concept?.prototype ?? custom.get(id)?.displayText;
    };
    const trapsFor = (ids: string[], detail?: GraphWorkDetail) => {
      const traps = ids.flatMap(id => neighborhoods.get(id)?.traps ?? []);
      if (!detail) return unique(traps.map(trap => trap.trapId));
      const assets = new Set(detail.atoms.map(atom => atom.sourceAnchor.assetId));
      for (const { sourceAnchor } of detail.appearances) assets.add(sourceAnchor.assetId);
      const matchesWork = (anchor: SourceAnchor) => anchor.unitOrBookId === detail.work.workId ||
        (anchor.unitOrBookId === undefined && assets.has(anchor.assetId));
      return unique(traps.toSorted((a, b) => Number(b.evidenceAnchors.some(matchesWork)) - Number(a.evidenceAnchors.some(matchesWork)))
        .map(trap => trap.trapId));
    };
    const firstVerification = new Map<string, number>();
    const inWeekCoverage = new Map<string, number>();
    for (const { item, earliest } of pendingItems.toSorted((a, b) => a.earliest - b.earliest)) {
      const trapIds = trapsFor(item.conceptIds);
      if (trapIds.length) item.trapIds = trapIds;
      const concepts = item.correctOptionIds?.length ? unique(item.conceptIds.map(id => neighborhoods.get(id)?.concept.conceptId ?? id))
        .filter(id => verification.has(id)) : [];
      const day = Math.max(earliest, ...concepts.map(id => (firstVerification.get(id) ?? 0) + 1));
      if (day <= 7) {
        for (const id of concepts) {
          if (!firstVerification.has(id)) firstVerification.set(id, day);
          inWeekCoverage.set(id, (inWeekCoverage.get(id) ?? 0) + 1);
        }
      }
      if (day > 1) item.scheduledAfterDay = day;
    }
    const items = pendingItems.map(({ item }) => item);

    const briefWorkData = await Promise.all([...scheduledDetails.values()].map(async detail => {
      const { work, appearances, storyContinuations } = detail;
      const cross = lateral.get(work.workId);
      const concepts = new Set(appearances.map(a => a.conceptId));
      const hooks = new Map<string, NonNullable<LessonBrief["crossSeriesHooks"]>[number]>();
      for (const match of cross?.conceptMatches ?? []) {
        for (const { conceptId } of match.appearances) {
          if (concepts.has(conceptId) && match.work.seriesId !== work.seriesId && !exclusions.has(match.work.workId)) {
            hooks.set(JSON.stringify([conceptId, match.work.workId]), {
              conceptId, workId: match.work.workId, seriesId: match.work.seriesId, title: match.work.title,
            });
          }
        }
      }
      const previous = storyContinuations.find(edge => edge.type === "continues_story" && edge.toId === work.workId);
      const previousWork = previous ? (await workDetail(previous.fromId))?.work : undefined;
      const hasTimedAsr = seriesById.get(work.seriesId)?.genre === "authentic_video" && appearances.some(({ sourceAnchor }) =>
        sourceAnchor.quote && sourceAnchor.startMs !== undefined && sourceAnchor.endMs !== undefined &&
        sourceAnchor.endMs > sourceAnchor.startMs);
      return [work.workId, {
        hasTimedAsr, hooks: [...hooks.values()],
        storyContinuity: previous && { prevWorkId: previous.fromId, ...(previousWork && { prevTitle: previousWork.title }),
          ...(previous.note && { recapCue: previous.note }) },
      }] as const;
    }));
    const briefData = new Map(briefWorkData);
    const offlineTaskCards: OfflineTaskCard[] = [];
    const verificationSources = new Map<string, { workId: string; anchor: SourceAnchor; surfaceForm?: string }>();
    const scheduledAtoms = new Set(slots.map(slot => slot.atomId));
    for (const { work, appearances } of scheduledDetails.values()) {
      for (const { conceptId, sourceAnchor, surfaceForm } of appearances.toSorted((a, b) =>
        Number(scheduledAtoms.has(b.atomId)) - Number(scheduledAtoms.has(a.atomId)))) {
        if (!verificationSources.has(conceptId)) {
          verificationSources.set(conceptId, { workId: work.workId, anchor: sourceAnchor, surfaceForm });
        }
      }
    }
    const lessonBriefs: LessonBrief[] = slots.map(slot => {
      const detail = scheduledDetails.get(slot.workId)!;
      const atom = detail.atoms.find(atom => atom.atomId === slot.atomId)!;
      const data = briefData.get(slot.workId)!;
      const conceptIds = slot.focusConceptIds ?? [];
      const trapIds = trapsFor(conceptIds, detail);
      const title = atom.title ?? detail.work.title;
      const sourceAnchor = slot.playback ? { ...atom.sourceAnchor, ...slot.playback } : atom.sourceAnchor;
      const isOral = oralForms.has(atom.interactionFormId ?? "") ||
        ["chapter_qa", "retell_scaffold", "oral_task"].includes(atom.atomType);
      if (slot.activityKind === "offline_task" || isOral || paperForms.has(atom.interactionFormId ?? "")) {
        offlineTaskCards.push({
          taskId: `${slot.slotId}:offline`, slotId: slot.slotId,
          kind: isOral ? "oral" : "paper",
          conceptIds, instructions: atom.prompt ?? title, sourceAnchors: [sourceAnchor],
        });
      }
      const objectives = conceptIds.flatMap(id => {
        const label = conceptLabel(id) ?? verificationSources.get(id)?.surfaceForm;
        if (!label) return [];
        const tier = tiers.get(id);
        if (tier === "tier1_productive") return [`Use “${label}” independently`];
        return [`${tier === "tier2_receptive" ? "Recognize" : "Encounter"} “${label}” in context`];
      });
      return {
        slotId: slot.slotId, workId: slot.workId, atomId: slot.atomId, title, conceptIds,
        objectives: objectives.length ? objectives : [title],
        ...(trapIds.length && { trapIds }),
        sourceAnchors: [sourceAnchor],
        ...(data.hooks.length && { crossSeriesHooks: [...data.hooks] }),
        ...(data.storyContinuity && { storyContinuity: data.storyContinuity }),
        hasTimedAsr: data.hasTimedAsr, guideMode: data.hasTimedAsr ? "timed_asr" : "page_or_chapter_manual",
      };
    });
    const focusIds = new Set(explicitFocus);
    const groups = new Map<string, { kind: OfflineTaskCard["kind"]; entries: { id: string; label: string; anchor?: SourceAnchor }[] }>();
    let additionalConcepts = 0;
    let verificationCards = 0;
    for (const id of verification) {
      if ((inWeekCoverage.get(id) ?? 0) >= 2) continue;
      const source = verificationSources.get(id);
      const label = conceptLabel(id) ?? source?.surfaceForm;
      if (!label) continue;
      if (!focusIds.has(id) && ++additionalConcepts > MAX_ADDITIONAL_VERIFICATION_CONCEPTS) break;
      const kind = tiers.get(id) === "tier1_productive" ? "paper" : "oral";
      const anchor = source?.anchor ?? custom.get(id)?.sourceAnchor ?? neighborhoods.get(id)?.appearances[0]?.sourceAnchor;
      const key = JSON.stringify([source?.workId ?? anchor?.unitOrBookId, kind]);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { kind, entries: [] });
      group.entries.push({ id, label, anchor });
    }
    for (const { kind, entries } of groups.values()) {
      for (let i = 0; i < entries.length; i += CONCEPTS_PER_VERIFICATION_CARD) {
        const chunk = entries.slice(i, i + CONCEPTS_PER_VERIFICATION_CARD);
        const anchors = chunk.flatMap(({ anchor }) => anchor ? [[JSON.stringify(anchor), anchor] as const] : []);
        offlineTaskCards.push({
          taskId: `${planId}:verify:${++verificationCards}`, kind,
          conceptIds: chunk.map(({ id }) => id),
          instructions: `Review ${chunk.map(({ label }) => label).join(", ")}. Ask the learner to explain each term and ` +
            `${kind === "paper" ? "write" : "say"} a new example for it. Check again on a later day.`,
          sourceAnchors: [...new Map(anchors).values()],
        });
      }
    }
    return {
      plan: { planId, weekLabel: policy.weekLabel, curriculumId: policy.curriculumProfile.curriculumId,
        status: "draft", slots, generatedAt },
      lessonBriefs,
      assessmentSet: { assessmentSetId: `${planId}:assessment`, items },
      offlineTaskCards,
    };
  }
}
