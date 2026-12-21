import { isChoiceInteractionForm } from "./tv-bank-adapter.js";
import { randomUUID } from "node:crypto";
import type {
  AtomProgressRecord, EffectivePlanningPolicy, EvidenceProtocolClient, TaskTier, GraphProtocolClient,
  GraphWorkDetail, LearningAtom, LessonBrief, NeutralAssessmentItem, OfflineTaskCard, PlanSlot, WeeklyDeliveryBundle,
} from "@education-software/contracts";
import { MS_PER_DAY, isVerificationFormAllowed } from "@education-software/learner-engine";
import { computeUnitCoverageLedger } from "./stage-coverage.js";
import { hasMasteryGap, recallStageEnrichment, refineStage, type StageLlmClient } from "./recall-and-briefs.js";

const MS_PER_MINUTE = 60_000;
const MAX_REVIEW_CLIPS = 4;
const reviewForms = ["audio_scene_choice", "audio_picture_match"];
const readingTypes = ["reader_text", "chapter_reading", "read", "reading"];
const teachingTypes = ["lecture_segment", "workbook_walkthrough", "episode_full", "teach"];
type Kind = NonNullable<PlanSlot["activityKind"]>;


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
  stageLlm?: StageLlmClient;
}

export const isComplete = (status?: AtomProgressRecord["status"]) =>
  status === "completed" || status === "external_completed";

export const isReady = (atom: LearningAtom) =>
  !atom.conflictFlag && (atom.mediaStatus === undefined || atom.mediaStatus === "ready");

export const isVideo = (atom: LearningAtom) => ["lecture_segment", "episode_full", "workbook_walkthrough"].includes(atom.atomType)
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
  if (teachingTypes.includes(type) || type === "textbook_pages" && !detail.atoms.some(a => a.atomType === "lecture_segment")) return "teach";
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
    const concepts = new Set(detail.appearances.filter(a => a.atomId === atom.atomId).map(a => a.conceptId));
    const paired = teaching.filter(t => detail.appearances.some(a => a.atomId === t.atomId && concepts.has(a.conceptId)));
    if (paired.length === 1) return paired;
    const prior = teaching.filter(a => a.order < atom.order);
    if (teaching.length > 1 && prior.length === teaching.length) {
      const lastOrder = teaching[teaching.length - 1].order;
      const exercises = detail.atoms.filter(a =>
        isLongitudinalAtom(a) && ["practice", "offline_task"].includes(activityFor(a, detail)));
      if (!exercises.some(a => a.order < lastOrder)) {
        const groups = [...new Set(exercises.filter(a => a.order > lastOrder)
          .sort((a, b) => a.order - b.order).map(a => a.sourceAnchor.assetId))];
        const g = groups.indexOf(atom.sourceAnchor.assetId);
        if (groups.length >= 2 && g >= 0) return [teaching[Math.floor(g * teaching.length / groups.length)]];
      }
    }
    return prior.length ? prior.slice(-1) : teaching.slice(0, 1);
  }
  return [];
}

export function needsReading(atom: LearningAtom, kind: Kind): boolean {
  return kind === "quiz" || ["chapter_qa", "retell_scaffold"].includes(atom.atomType);
}

export const isLongitudinalAtom = (atom: LearningAtom) =>
  !["source_reference", "guide", "feedback", "home_booklet"].includes(atom.atomType) && !isReviewClip(atom) && isReady(atom);
export const playbackBounds = (atom: LearningAtom) => {
  const startMs = atom.sourceAnchor.startMs ?? 0;
  return { startMs, endMs: atom.sourceAnchor.endMs ?? startMs + (atom.durationMs ?? 0) };
};

interface Entry {
  atom: LearningAtom;
  detail: GraphWorkDetail;
  tier: TaskTier;
  gate?: PlanSlot["unlockAfterEvidence"];
}

function objective(atom: LearningAtom) {
  const source = atom.preparedAdaptationDraft ?? atom;
  return source.correctOptionIds?.length && source.correctOptionIds.every(id => source.options?.some(o => o.optionId === id));
}

function assessment({ atom, detail }: Entry, slot: Pick<PlanSlot, "activityKind" | "focusConceptIds" | "taskTier" | "unlockAfterAtomIds" | "unlockAfterEvidence">, policy: EffectivePlanningPolicy): NeutralAssessmentItem | undefined {
  const draft = atom.preparedAdaptationDraft;
  const clip = slot.activityKind === "review_clip";
  if (!objective(atom) && !clip) return;
  const interactionFormId = draft?.interactionFormId ?? atom.interactionFormId ?? (clip ? "audio_scene_choice" : "single_choice");
  const skills = atom.skillDimensionIds?.length ? atom.skillDimensionIds : detail.work.skillDimensionIds;
  const preferred = skills.toSorted((a, b) => (policy.skillWeights[b] ?? 0) - (policy.skillWeights[a] ?? 0));
  const skillDimension = [...(clip ? ["listening_comprehension"] : preferred), "decoding_reading", "listening_comprehension"]
    .find(skill => isVerificationFormAllowed(skill, interactionFormId));
  if (!skillDimension) return;
  const verificationAspect = skillDimension === "decoding_reading"
    ? (slot.activityKind === "quiz"
        ? "comprehension"
        : isVerificationFormAllowed(skillDimension, interactionFormId, "meaning")
          ? "meaning"
          : isVerificationFormAllowed(skillDimension, interactionFormId, "decoding")
            ? "decoding"
            : undefined)
    : undefined;
  return {
    itemId: atom.atomId, atomId: atom.atomId, workId: atom.workId, seriesId: detail.work.seriesId,
    taskTier: slot.taskTier, unlockAfterAtomIds: slot.unlockAfterAtomIds, unlockAfterEvidence: slot.unlockAfterEvidence,
    conceptIds: slot.focusConceptIds!, skillDimension, interactionFormId,
    ...(verificationAspect && { verificationAspect }),
    prompt: draft?.prompt ?? atom.prompt ?? atom.title ?? detail.work.title,
    passage: draft?.passage ?? atom.passage, sourceAnchor: draft?.sourceAnchor ?? atom.sourceAnchor,
    audioRelPath: draft?.audioRelPath, imageRelPath: draft?.imageRelPath,
    options: draft?.options ?? atom.options, correctOptionIds: draft?.correctOptionIds ?? atom.correctOptionIds,
    preparedMediaSlices: atom.preparedMediaSlices,
    ...(slot.activityKind === "assessment" && { assessmentWeight: "unit_test" }),
  };
}

export class DefaultPlanSolver implements PlanSolver {
  constructor(private readonly options: DefaultPlanSolverOptions = {}) {}

  async solve({
    learnerId, effectivePolicy: policy, graph, evidence,
    generatedAt = new Date().toISOString(), reviewDueBy = new Date(Date.parse(generatedAt) + 6 * MS_PER_DAY).toISOString(),
    planId = randomUUID(),
  }: SolveWeeklyPlanParams): Promise<WeeklyDeliveryBundle> {
    const [snapshot, series] = await Promise.all([evidence.queryLearnerSnapshot({ learnerId }), graph.listSeries()]);
    const stageFocus = policy.stageFocus ?? "regular";
    const remediation = stageFocus === "remediation_focus";
    const sprint = stageFocus === "unit_assessment_sprint";
    const progress = new Map(snapshot.atomProgress.map(p => [p.atomId, p]));
    const done = (a: LearningAtom) => isComplete(progress.get(a.atomId)?.status);
    const gaps = snapshot.misconceptions.filter(m => !m.resolvedAt && (!m.status || m.status === "active" || m.status === "probe_pending"));
    const weak = new Set([...gaps.map(m => m.conceptId), ...snapshot.mastery.filter(m => hasMasteryGap(m) ||
      (m.repetition.nextReviewAt && Date.parse(m.repetition.nextReviewAt) <= Date.parse(reviewDueBy))).map(m => m.conceptId)]);
    const details = new Map<string, Promise<GraphWorkDetail | null>>();
    function getDetail(id: string) {
      if (!details.has(id)) details.set(id, graph.getWorkDetail(id));
      return details.get(id)!;
    }
    const primary: Entry[] = [];
    const works: GraphWorkDetail[] = [];
    const lookahead = new Map<string, NonNullable<LessonBrief["lookaheadFocus"]>>();
    let unit: GraphWorkDetail | undefined;
    let stageProgressLabel: string | undefined;
    const preferred = policy.curriculumProfile.mainSeriesId;
    const main = series.some(s => s.seriesId === preferred && policy.seriesTargets[preferred]) ? preferred
      : series.find(s => s.genre === "structured_textbook" && policy.seriesTargets[s.seriesId])?.seriesId;
    for (const { seriesId, genre } of series.toSorted((a, b) => Number(b.seriesId === main) - Number(a.seriesId === main))) {
      const target = policy.seriesTargets[seriesId] ?? 0;
      if (!target) continue;
      const cursor = snapshot.seriesCursors.find(c => c.seriesId === seriesId);
      const progression = (await graph.getProgression({ seriesId })).toSorted((a, b) => a.order - b.order);
      const start = Math.max(0, progression.findIndex(w => w.workId === cursor?.nextWorkId));
      let count = 0;
      let scanned = 0;
      let last: GraphWorkDetail | undefined;
      for (const [index, work] of progression.entries()) {
        if (policy.excludedWorkIds?.includes(work.workId)) continue;
        if (index < start && !policy.carryOverUnfinished) continue;
        const detail = await getDetail(work.workId);
        if (!detail) continue;
        const textbook = genre === "structured_textbook";
        const hasLectures = textbook && detail.atoms.some(a => a.atomType === "lecture_segment");
        const pending = detail.atoms.filter(atom => {
          if (hasLectures && atom.atomType === "textbook_pages") return false;
          if (textbook && atom.atomType === "paper_or_oral_item" && !detail.appearances.some(a => a.atomId === atom.atomId)) return false;
          return isLongitudinalAtom(atom) && !done(atom);
        }).sort((a, b) => a.order - b.order);
        if (!pending.length || index < start && !pending.some(a => progress.get(a.atomId)?.status === "in_progress")) continue;
        const chapters = genre === "chapter_book";
        const heads = pending.filter(a => ["teach", "read"].includes(activityFor(a, detail)));
        let limit = chapters ? target : heads.length;
        if (textbook && !sprint && heads.length > 3) {
          const second = new Set(detail.appearances.filter(a => a.atomId === heads[1].atomId).map(a => a.conceptId));
          const sameTopic = detail.appearances.some(a => a.atomId === heads[2].atomId && second.has(a.conceptId));
          const dense = pending.filter(a => a.order < heads[2].order && !heads.includes(a)).length >= 4;
          limit = heads.length > 4 && sameTopic && !dense ? 3 : 2;
        }
        const selected = heads.slice(0, limit);
        const admitted = new Set(selected.map(a => a.atomId));
        const content = pending.filter(a => {
          if (heads.includes(a)) return admitted.has(a.atomId);
          const required = prerequisitesFor(a, detail);
          return (!needsReading(a, activityFor(a, detail)) || required.length) &&
            required.every(r => done(r) || admitted.has(r.atomId));
        });
        if (!content.length) continue;
        if (count >= target) {
          if (genre !== "graded_reader") break;
          const notes = lookahead.get(last!.work.workId)!;
          for (const conceptId of unique(detail.appearances.map(a => a.conceptId)).filter(id => weak.has(id))) {
            notes.push({ conceptId, upcomingWorkId: work.workId, upcomingTitle: work.title,
              note: "读到《" + work.title + "》时，观察孩子能否在新语境中独立理解。" });
          }
          if (++scanned === 5) break;
          continue;
        }
        if (textbook) {
          unit = detail;
          const finished = detail.atoms.filter(a => activityFor(a, detail) === "teach" && progress.get(a.atomId)?.status === "completed").length;
          const stage = Math.floor(finished / 2) + 1;
          const remaining = 1 + Math.floor((heads.length - selected.length) / 2);
          stageProgressLabel = "第 " + stage + "/" + (stage + remaining - 1) + " 阶段包";
        }
        const position = (a: LearningAtom) => {
          if (activityFor(a, detail) === "assessment") return Infinity;
          return Math.max(a.order, ...prerequisitesFor(a, detail).map(r => r.order + 0.5));
        };
        for (const atom of content.sort((a, b) => position(a) - position(b))) primary.push({ atom, detail, tier: "primary" });
        works.push(detail);
        last = detail;
        lookahead.set(work.workId, []);
        count++;
        if (textbook || chapters || genre === "authentic_video" && count >= target) break;
      }
    }

    const scheduledAtomIds = new Set(primary.map(e => e.atom.atomId));
    const explicit = await Promise.all((policy.focusConceptIds ?? []).map(id => id.startsWith("custom:") ? id : graph.resolveConceptId(id)));
    const themed = policy.focusThemeIds?.length ? await graph.findAtoms({ themeIds: policy.focusThemeIds }) : [];
    const focusConceptIds = unique([...explicit.flatMap(id => id ?? []), ...themed.flatMap(h => h.appearances.map(a => a.conceptId))]);
    const recall = await recallStageEnrichment({ graph, snapshot, works, scheduledAtomIds, focusConceptIds,
      excludedWorkIds: policy.excludedWorkIds, reviewDueBy, getDetail });
    const { labels, nodes, candidates, notes, clips, discrimination } = recall;
    const natural = new Set([...lookahead.values()].flatMap(list => list.map(n => n.conceptId)));
    const priority = (ids: string[]) => Math.max(0, ...ids.map(id =>
      discrimination.has(id) ? 5 : gaps.some(m => m.conceptId === id) ? 4 : weak.has(id) ? 3 : focusConceptIds.includes(id) ? 2 : 1));
    const score = (hit: typeof clips[number]) => priority(hit.appearances.map(a => a.conceptId));
    const clipIds = clips.filter(c => sprint || remediation || !c.appearances.every(a => natural.has(a.conceptId))).sort((a, b) => score(b) - score(a)).map(c => c.atom.atomId);
    const entries = [...primary];
    for (const id of clipIds.slice(0, MAX_REVIEW_CLIPS)) {
      const hit = clips.find(c => c.atom.atomId === id)!;
      const detail = await getDetail(hit.atom.workId);
      if (detail) entries.push({ atom: hit.atom, detail, tier: score(hit) >= 3 ? "conditional" : "reserve" });
    }
    const conceptsFor = ({ atom, detail }: Entry) =>
      unique(detail.appearances.filter(a => a.atomId === atom.atomId).map(a => a.conceptId));
    const seen = new Map<string, string[]>();
    for (const entry of primary) {
      const { atom, detail } = entry;
      if (!objective(atom) || detail !== unit || activityFor(atom, detail) !== "practice") continue;
      const ids = conceptsFor(entry);
      const conceptId = ids.find(id => weak.has(id)) ?? ids[0];
      if (!conceptId) continue;
      const item = assessment(entry, { focusConceptIds: ids }, policy);
      if (!item) continue;
      const { skillDimension } = item;
      const key = JSON.stringify([conceptId, skillDimension]);
      const forms = seen.get(key) ?? [];
      const n = forms.length;
      const state = snapshot.mastery.find(m => m.conceptId === conceptId && m.skillDimension === skillDimension);
      if (state?.distinctSuccessQuestionIds.includes(atom.atomId)) continue;
      if (atom.atomType === "controlled_adaptation") {
        entry.tier = "reserve";
        continue;
      }
      if (n === 1 || n === 0 && state?.firstIndependentSuccessAt && state.status !== "mastered") {
        entry.tier = "conditional";
        entry.gate = { conceptId, skillDimension, minElapsedHours: 24 };
        if (!n) forms.push(item.interactionFormId);
      } else if (n >= 2 && n < 6 && (remediation || n < 4 || !forms.includes(item.interactionFormId))) {
        entry.tier = "reserve";
      }
      forms.push(item.interactionFormId);
      seen.set(key, forms);
    }
    const primaryIds = new Set(entries.filter(e => e.tier === "primary").map(e => e.atom.atomId));
    const tierOrder = { primary: 0, conditional: 1, reserve: 2 };
    entries.sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier] ||
      (a.tier === "primary" ? 0 : sprint ? Number(!!b.gate) - Number(!!a.gate) :
        priority(conceptsFor(b)) - priority(conceptsFor(a))));
    const slots: PlanSlot[] = [];
    const lessonBriefs: LessonBrief[] = [];
    const offlineTaskCards: OfflineTaskCard[] = [];
    const items: NeutralAssessmentItem[] = [];
    for (const entry of entries) {
      const { atom, detail, tier, gate } = entry;
      const { work, appearances } = detail;
      const { workId, seriesId } = work;
      const { atomId } = atom;
      const kind = activityFor(atom, detail);
      const conceptIds = conceptsFor(entry);
      const saved = progress.get(atomId);
      const carry = saved?.status === "in_progress";
      const bounds = playbackBounds(atom);
      const playback = carry && isVideo(atom) && saved.positionMs !== undefined && saved.positionMs >= bounds.startMs &&
        saved.positionMs < bounds.endMs ? { startMs: saved.positionMs, endMs: bounds.endMs } : undefined;
      const duration = playback ? playback.endMs - playback.startMs : atom.durationMs ??
        (bounds.endMs - bounds.startMs || (kind === "read" || kind === "teach" ? 180000 : 60000));
      const unlockAfterAtomIds = prerequisitesFor(atom, detail).map(r => r.atomId);
      const sequenceOrder = slots.length + 1;
      const slotId = planId + ":slot:" + sequenceOrder;
      const settings = { taskTier: tier, unlockAfterAtomIds, unlockAfterEvidence: gate };
      const slot: PlanSlot = { slotId, atomId, workId, seriesId, activityKind: kind, focusConceptIds: conceptIds,
        sequenceOrder, dayIndex: 1 + Math.floor(slots.length * 7 / entries.length), ...settings,
        ...(carry && { isCarryover: true }), ...(playback && { playback }), estimatedMinutes: duration / MS_PER_MINUTE,
        rationale: gate ? "间隔一天后换题复测" : tier === "reserve" ? "需要时补充练习" : "按教材顺序学习与巩固" };
      slots.push(slot);
      const title = atom.title ?? work.title;
      const trapIds = unique(conceptIds.flatMap(id => nodes.get(id)?.traps.map(t => t.trapId) ?? []));
      const item = assessment(entry, slot, policy);
      if (item) items.push({ ...item, trapIds });
      const oral = oralForms.has(atom.interactionFormId ?? "") || ["chapter_qa", "retell_scaffold", "oral_task"].includes(atom.atomType);
      if (kind === "offline_task" || oral || paperForms.has(atom.interactionFormId ?? "")) {
        const skillDimension = oral ? "oral_expression" : "written_spelling";
        const form = atom.interactionFormId;
        offlineTaskCards.push({ taskId: slotId + ":offline", slotId, ...settings, kind: oral ? "oral" : "paper",
          skillDimension, interactionFormId: form && isVerificationFormAllowed(skillDimension, form) ? form :
            oral ? "oral_retell" : "sentence_writing", conceptIds, instructions: atom.prompt ?? title, sourceAnchors: [atom.sourceAnchor] });
      }
      const previous = detail.storyContinuations.find(e => e.type === "continues_story" && e.toId === workId);
      const previousChapter = atom.atomType === "chapter_reading" && detail.atoms.findLast(a =>
        a.atomType === "chapter_reading" && a.order < atom.order);
      const last = previousChapter && progress.get(previousChapter.atomId);
      const recap = last && Date.parse(generatedAt) - Date.parse(last.updatedAt) >= 3 * MS_PER_DAY;
      const hasTimedAsr = series.some(s => s.seriesId === seriesId && s.genre === "authentic_video") &&
        appearances.some(({ sourceAnchor: a }) => a.quote && a.startMs !== undefined && a.endMs !== undefined && a.endMs > a.startMs);
      const objectives = conceptIds.flatMap(id => labels.has(id) ? ["在语境中理解并使用“" + labels.get(id) + "”"] : []);
      const brief: LessonBrief = { slotId, atomId, workId, title, conceptIds, trapIds, objectives: objectives.length ? objectives : [title],
        sourceAnchors: [playback ? { ...atom.sourceAnchor, ...playback } : atom.sourceAnchor],
        hasTimedAsr, guideMode: hasTimedAsr ? "timed_asr" : "page_or_chapter_manual",
        topologyNotes: notes.get(workId)?.filter(n => conceptIds.includes(n.fromConceptId)),
        lookaheadFocus: kind === "read" ? lookahead.get(workId) : undefined };
      if (previous) brief.storyContinuity = { prevWorkId: previous.fromId, prevTitle: (await getDetail(previous.fromId))?.work.title, recapCue: previous.note };
      if (recap) brief.storyContinuity = { ...brief.storyContinuity, recapCue: "还记得上一章最后发生了什么吗？用一句话接上故事。" };
      lessonBriefs.push(brief);
    }
    const usedCheckIds = new Set<string>();
    for (const [i, slot] of slots.entries()) {
      if (slot.activityKind !== "teach" || !series.some(s => s.seriesId === slot.seriesId && s.genre === "structured_textbook")) continue;
      const brief = lessonBriefs[i];
      const checks = items.filter(item =>
        item.workId === slot.workId
        && (item.taskTier ?? "primary") === "primary"
        && !usedCheckIds.has(item.itemId)
        && isChoiceInteractionForm(item.interactionFormId)
        && item.correctOptionIds?.length
        && (item.unlockAfterAtomIds?.includes(slot.atomId) || item.conceptIds.some(id => brief.conceptIds.includes(id)))
      ).slice(0, 4);
      if (checks.length) {
        for (const item of checks) usedCheckIds.add(item.itemId);
        brief.postVideoCheckItemIds = checks.map(item => item.itemId);
      }
    }
    const addCard = (id: string, skill: string, tier: TaskTier, gate?: OfflineTaskCard["unlockAfterEvidence"]) => {
      const label = labels.get(id);
      if (!label || offlineTaskCards.some(c => c.conceptIds.includes(id) && c.skillDimension === skill && c.taskTier === tier)) return;
      const paper = skill === "written_spelling";
      const reading = skill === "decoding_reading";
      const listening = skill === "listening_comprehension";
      const source = unit?.appearances.find(a => a.conceptId === id);
      const unlockAfterAtomIds = primary.filter(e => e.detail === unit && activityFor(e.atom, e.detail) === "teach" &&
        conceptsFor(e).includes(id)).map(e => e.atom.atomId);
      offlineTaskCards.push({ unlockAfterAtomIds, taskId: planId + ":check:" + (offlineTaskCards.length + 1), taskTier: tier,
        ...(gate && { unlockAfterEvidence: gate }),
        kind: paper ? "paper" : "oral", conceptIds: [id], skillDimension: skill,
        interactionFormId: paper ? "sentence_writing" : reading ? "story_read_aloud" : "oral_retell",
        instructions: paper ? "用“" + label + "”独立写一句话。" :
          reading ? "请独立朗读含有“" + label + "”的句子。" :
          listening ? "听老师读含有“" + label + "”的句子，再复述意思。" : "用“" + label + "”复述一个熟悉的场景。",
        sourceAnchors: source ? [source.sourceAnchor] : [] });
    };
    const readerWords = new Set<string>();
    for (const { workId } of snapshot.exposedWorks) {
      const detail = await getDetail(workId);
      if (detail && series.some(s => s.seriesId === detail.work.seriesId && s.genre === "graded_reader")) {
        for (const a of detail.appearances) readerWords.add(a.conceptId);
      }
    }
    for (const state of snapshot.mastery) {
      const { conceptId, skillDimension } = state;
      if (skillDimension !== "decoding_reading" || !hasMasteryGap(state) || !readerWords.has(conceptId) || natural.has(conceptId)) continue;
      addCard(conceptId, skillDimension, "conditional", state.firstIndependentSuccessAt ?
        { conceptId, skillDimension, minElapsedHours: 24 } : undefined);
    }
    for (const gap of gaps) {
      const skill = gap.weakSkillAspect ?? snapshot.mastery.find(m => m.conceptId === gap.conceptId && m.status !== "mastered")?.skillDimension;
      if (remediation || sprint || !natural.has(gap.conceptId)) addCard(gap.conceptId, skill ?? "oral_expression", "conditional");
    }
    for (const id of focusConceptIds) if (!items.some(i => i.conceptIds.includes(id))) addCard(id, "oral_expression", "primary");
    for (const id of recall.scaffolds) addCard(id, "decoding_reading", "reserve");
    if (unit) for (const a of unit.appearances.filter(a => a.pedagogicalRole === "systematic_teach" &&
      (scheduledAtomIds.has(a.atomId) || isComplete(progress.get(a.atomId)?.status)))) {
      for (const skill of ["written_spelling", "oral_expression"]) {
        if (!unit.work.skillDimensionIds.length || unit.work.skillDimensionIds.includes(skill)) addCard(a.conceptId, skill, "primary");
      }
    }
    const tierSort = (a: OfflineTaskCard, b: OfflineTaskCard) =>
      tierOrder[a.taskTier!] - tierOrder[b.taskTier!] || (remediation ? priority(b.conceptIds) - priority(a.conceptIds) : 0);
    offlineTaskCards.sort(tierSort);
    await refineStage({
      activeMisconceptions: gaps.map(({ conceptId, weakSkillAspect, patternSummary }) => ({ conceptId, weakSkillAspect, patternSummary })),
      candidates: candidates.filter(c => !c.conditionAtomIds || c.conditionAtomIds.every(id => primaryIds.has(id))),
      works: works.map(({ work: { workId, title, discourseProfile } }) => ({ workId, title, discourseProfile })),
      briefs: lessonBriefs.filter((_, i) => slots[i].taskTier === "primary"),
    }, this.options.stageLlm);
    const unitCoverage = unit && computeUnitCoverageLedger({ workDetail: unit, snapshot, assessmentItems: items,
      offlineTaskCards, stageProgressLabel, labels, bridges: recall.bridges });
    return { plan: { planId, weekLabel: policy.weekLabel, curriculumId: policy.curriculumProfile.curriculumId,
      status: "draft", slots, generatedAt }, stageFocus, unitCoverage, lessonBriefs,
      assessmentSet: { assessmentSetId: planId + ":assessment", items }, offlineTaskCards };
  }
}
