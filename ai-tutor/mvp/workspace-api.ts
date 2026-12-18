import {
  existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type {
  AtomProgressRecord, BankData, CanonicalKnowledgeUnit, GraphProtocolClient, GraphWorkDetail, LearnerSnapshot,
  MediaKind, QuickLogObservationRequest, ResourceAsset, SourceAnchor, TeachingObservation, WeeklyDeliveryBundle,
} from '@education-software/contracts';
import { buildAntiSpoilerContext, evaluateStageUnlocks } from '@education-software/curriculum-planner';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { LearnerStateStore, LocalDataStore } from '../src/local-data/index.js';
import { mediaContentType, resolveLocalFile, serveLibraryMedia } from './course-library/http.js';
import {
  applyCrossOriginHeaders, banksPath, isText, isTextList, loadBanks, requestError, requireContract,
} from './knowledge-api.js';

import { createLearningView, groupBy, getLearningPlan, matchesUnit, saveObservation, unique, unknownUnit, withUnitKey } from './learning-view.js';

type LearningView = ReturnType<typeof createLearningView>;
type LearningPlan = Awaited<ReturnType<typeof getLearningPlan>>;

const workspace = '/api/workspace/';
const reviewMediaPrefix = workspace + 'review-media/';
const readRoutes = new Set(['nav', 'overview', 'materials', 'ledger'].map(name => workspace + name));
const writeRoutes = new Set(['review/publish-bank', 'tasks/complete'].map(name => workspace + name));
const checkInPrefix = 'workspace:';
export const assetUrl = (id: string, endpoint = 'media') => `/api/assets/${encodeURIComponent(id)}/${endpoint}`;
const lower = (value: string) => value.toLowerCase();
const normalize = (value: string) => lower(value.normalize('NFKC')).replace(/[^\p{L}\p{N}]/gu, '');
const stem = (asset: ResourceAsset) => path.basename(asset.localRelPath, path.extname(asset.localRelPath));
const episodeCode = /s\d+e\d+|\be\d+(?=[\W_]|$)/i;
const leadingCode = /^([a-z]{0,3}\d+)(?=[\W_]|$)/i;
const sortedIds = (values: (string | undefined)[]) => [...new Set(values.filter(isText))].sort();
const unitLabel = ({ unitKey, displayText, meaningBrief }: CanonicalKnowledgeUnit) => ({ unitKey, displayText, meaningBrief });



type PaperTask = {
  id: string;
  unitId?: string;
  canonicalUnitKeys: string[];
  sourceAnchor?: SourceAnchor;
  kind?: string;
  cardId?: string;
  atomId?: string;
  promptText?: string;
};
type BankFile = Awaited<ReturnType<typeof loadBanks>>[number];
type History = { list(): { title: string; cardId?: string }[] };

function decodePath(value: string) {
  try { return decodeURIComponent(value); }
  catch { throw requestError('Invalid URL path'); }
}

function getFile(root: string, relative: string) {
  const file = resolveLocalFile(root, relative);
  if (file === null) throw requestError('File path is outside the serving directory', 403);
  return file;
}

function selectBank(banks: BankFile[], curriculumId?: string, delivery?: WeeklyDeliveryBundle) {
  if (delivery) {
    const expectedId = `weekly-${delivery.plan.weekLabel.replace(/[^a-zA-Z0-9_-]+/g, '-')}`;
    const byPlan = banks.find(({ bank }) => bank.meta?.planId === delivery.plan.planId);
    if (byPlan) return byPlan;
    const byWeek = banks.find(({ bank }) => bank.bankId === expectedId);
    if (byWeek) return byWeek;
  }
  const matching = curriculumId ? banks.filter(({ bank }) => bank.meta?.curriculumId === curriculumId) : banks;
  return matching.at(-1) ?? banks.at(-1);
}

export function bankPaths(file: string, zipFile?: string) {
  return { dataPath: banksPath + encodeURIComponent(file), zipPath: zipFile ? banksPath + encodeURIComponent(zipFile) : null };
}

async function loadPaperTasks(file: string): Promise<PaperTask[]> {
  try {
    const tasks: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (Array.isArray(tasks)) return tasks.filter(task => isText(task?.id) && isTextList(task.canonicalUnitKeys));
    throw new Error('Paper tasks file must contain a JSON array');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function matchingAsset(asset: ResourceAsset, candidates: ResourceAsset[], title: string) {
  const filename = stem(asset);
  const sameStem = candidates.find(candidate => normalize(stem(candidate)) === normalize(filename));
  if (sameStem) return sameStem;
  if (asset.mediaKind === 'video') {
    const episodeTitle = (value: string) => normalize(value.split(episodeCode).at(-1)!);
    const titles = [episodeTitle(filename), normalize(title)];
    const byTitle = candidates.find(candidate => {
      const candidateTitle = episodeTitle(stem(candidate));
      return candidateTitle && titles.includes(candidateTitle);
    });
    const code = filename.match(episodeCode)?.[0];
    return byTitle ?? (code ? candidates.find(candidate => lower(stem(candidate).match(episodeCode)?.[0] ?? '') === lower(code)) : undefined);
  }
  const code = filename.match(leadingCode)?.[1];
  return code ? candidates.find(candidate => lower(stem(candidate).match(leadingCode)?.[1] ?? '') === lower(code)) : undefined;
}

function paperTasksFromDelivery(delivery?: WeeklyDeliveryBundle): PaperTask[] {
  return delivery?.offlineTaskCards.map(task => {
    const slot = delivery.plan.slots.find(slot => slot.slotId === task.slotId);
    return {
      id: task.taskId, kind: task.kind, cardId: slot?.workId, atomId: slot?.atomId, unitId: slot?.workId, canonicalUnitKeys: task.conceptIds,
      sourceAnchor: task.sourceAnchors[0], promptText: task.instructions,
    };
  }) ?? [];
}

function mainAtom({ atoms }: GraphWorkDetail) {
  return atoms.find(atom => atom.interactionFormId === 'video_lesson_watch' || atom.interactionFormId === 'story_read_aloud')
    ?? atoms.find(atom => atom.atomType !== 'source_reference') ?? atoms[0];
}

function enrichMaterials(
  view: LearningView, hasLocalMedia: MediaCheck,
  observations: TeachingObservation[], snapshot: LearnerSnapshot, history: History,
) {
  const sessions = history.list();
  const series = view.listSeries();
  const progress = new Map(snapshot.atomProgress.map(row => [row.atomId, row.status]));
  const exposures = new Set(snapshot.exposedWorks.map(row => row.workId));
  async function relatedAsset(asset: ResourceAsset, mediaKind: MediaKind, title: string) {
    return matchingAsset(asset, await view.listResourceAssets({ collection: asset.collection, mediaKind }), title);
  }
  return async (detail: GraphWorkDetail, selectedAtomId?: string) => {
    const { work, atoms } = detail;
    const { workId, seriesId, title, themeIds } = work;
    const atom = selectedAtomId ? atoms.find(atom => atom.atomId === selectedAtomId) : mainAtom(detail);
    let label = selectedAtomId && atom?.title ? atom.title.replace(/\.(mp4|mov|webm|pdf|mp3|m4a|wav)$/i, '').trim() : title;
    if (selectedAtomId && atom) {
      if (atom.atomType === 'chapter_reading' && label !== title) label = `${title} · ${label}`;
      if (['golden_audio_clip', 'review_clip'].includes(atom.atomType) && (label.length > 20 || label === title)) label = `${title} · 听力切片`;
    }
    const atomId = atom?.atomId;
    const assetId = atom?.sourceAnchor.assetId;
    const asset = assetId ? await view.getResourceAsset(assetId) : undefined;
    const audio = asset?.mediaKind === 'pdf' ? await relatedAsset(asset, 'audio', title) : undefined;
    const subtitle = asset?.mediaKind === 'video' ? await relatedAsset(asset, 'subtitle', title) : undefined;
    const appearances = selectedAtomId ? detail.appearances.filter(row => row.atomId === selectedAtomId) : detail.appearances;
    const byUnit = groupBy(appearances, row => row.conceptId);
    const units = await view.unitsForKeys(byUnit.keys());
    const focusUnits = units.filter(unit => unit.tier === 'tier1_productive').map(unit => ({
      ...unitLabel(unit), unitType: unit.unitType, tier: unit.tier, hitCount: byUnit.get(unit.unitKey)?.length ?? 0,
    }));
    const freshPhrases = units.filter(unit => unit.tier !== 'tier1_productive').map(unit => ({
      ...unitLabel(unit), displayText: byUnit.get(unit.unitKey)?.find(row => row.surfaceForm)?.surfaceForm ?? unit.displayText,
    }));
    const status = atomId && progress.get(atomId);
    const legacyCompletion = observations.some(({ sessionId, channel, anchor, note }) => (
      sessionId?.startsWith(checkInPrefix) ? sessionId === `${checkInPrefix}card:${workId}`
        : Boolean(assetId && anchor?.assetId === assetId)
          || (channel === 'external_app_log' && (lower(note).includes(lower(title)) || note.includes(workId)))
    )) || sessions.some(session => session.cardId === workId || lower(session.title) === lower(title) || session.title === workId);
    const completed = status === 'completed' || status === 'external_completed'
      || (status !== 'not_started' && !selectedAtomId && (exposures.has(workId) || legacyCompletion));
    return {
      cardId: workId, workId, atomId, trackId: seriesId, subjectId: (await series)?.find(row => row.seriesId === seriesId)?.subjectId,
      title: label,
      difficultyBand: work.difficultyBand, estimatedMinutes: Math.ceil((atom?.durationMs ?? work.durationMs ?? 0) / 60_000),
      topics: themeIds, focusUnits, freshPhrases, completed, status: status || undefined,
      assetId,
      asset: asset ? {
        assetId: asset.assetId, mediaKind: asset.mediaKind, collection: asset.collection, localRelPath: asset.localRelPath,
        available: hasLocalMedia(asset.localRelPath), mediaUrl: assetUrl(asset.assetId),
        ...(audio && { audioAssetId: audio.assetId, audioUrl: assetUrl(audio.assetId) }),
        ...(subtitle && {
          subtitleAssetId: subtitle.assetId, subtitleUrl: assetUrl(subtitle.assetId, 'subtitles.vtt'),
          transcriptUrl: assetUrl(subtitle.assetId, 'transcript'),
        }),
      } : null,
    };
  };
}

const legacySkills = new Map([
  ['listening', 'listening_comprehension'], ['decoding', 'decoding_reading'],
  ['oral_production', 'oral_expression'], ['written_accuracy', 'written_spelling'],
]);
const skillMatches = (actual: string, requested: string) =>
  (legacySkills.get(actual) ?? actual) === (legacySkills.get(requested) ?? requested);

async function learnerData(
  state: LearnerStateStore, snapshot: LearnerSnapshot, view: LearningView, skillDimension?: string,
) {
  const { learnerId } = snapshot;
  const matches = (row: { skillDimension?: string }) => !skillDimension || skillMatches(row.skillDimension ?? '', skillDimension);
  async function canonicalRows<T extends { unitKey: string }>(rows: T[]) {
    return Promise.all(rows.map(async row => ({ ...row, unitKey: await view.canonicalId(row.unitKey) })));
  }
  const [mastery, misconceptions, observations, due] = await Promise.all([
    canonicalRows(snapshot.mastery.filter(matches).map(withUnitKey)),
    canonicalRows(snapshot.misconceptions.map(withUnitKey)),
    canonicalRows(state.listObservations(learnerId).filter(matches)),
    canonicalRows(state.listDueReviewStates(learnerId, new Date().toISOString()).filter(matches)),
  ]);
  const dueReviews = new Set(due.map(row => row.unitKey));
  const masteryByUnit = groupBy(mastery, row => row.unitKey);
  const misconceptionsByUnit = groupBy(misconceptions, row => row.unitKey);
  const observationsByUnit = groupBy(observations, row => row.unitKey);
  function enrich(unit: CanonicalKnowledgeUnit) {
    const mastery = masteryByUnit.get(unit.unitKey) ?? [];
    const misconceptions = misconceptionsByUnit.get(unit.unitKey) ?? [];
    const observations = observationsByUnit.get(unit.unitKey) ?? [];
    const statuses = new Set(mastery.map(state => state.status));
    const dueReview = dueReviews.has(unit.unitKey) || statuses.has('review_due');
    const status = statuses.has('unstable') ? 'unstable' : dueReview ? 'review_due'
      : statuses.has('learning') ? 'learning' : statuses.has('mastered') ? 'mastered' : 'untested';
    return { ...unit, status, mastery, misconceptions, observations, observationCount: observations.length, dueReview };
  }
  return { enrich, observations, misconceptions, mastery, dueReviews: new Set([
    ...dueReviews, ...mastery.filter(row => row.status === 'review_due').map(row => row.unitKey),
  ]) };
}

type LearnerData = Awaited<ReturnType<typeof learnerData>>;
type LedgerItem = ReturnType<LearnerData['enrich']>;
const needsReview = (unit: LedgerItem) => unit.status === 'unstable' || unit.dueReview
  || unit.misconceptions.some(({ resolvedAt }) => !resolvedAt);

function summarizeUnits(units: LedgerItem[]) {
  return {
    masteredCount: units.filter(unit => unit.status === 'mastered').length,
    needsReviewCount: units.filter(needsReview).length,
    learningCount: units.filter(unit => unit.status === 'learning').length,
  };
}

function paperTaskComplete(task: PaperTask, observations: TeachingObservation[]) {
  return observations.some(({ sessionId, channel, note, anchor }) =>
    sessionId?.startsWith(checkInPrefix) ? sessionId === `${checkInPrefix}paper_task:${task.id}`
      : channel === 'paper_homework' && (note.includes(task.id) || (
        task.sourceAnchor?.originalItemNo && anchor?.assetId === task.sourceAnchor.assetId
        && anchor.originalItemNo === task.sourceAnchor.originalItemNo
      )));
}

type MediaCheck = (relPath: string) => boolean;

function enrichAnchors(view: LearningView, hasLocalMedia: MediaCheck) {
  return async (anchor: SourceAnchor) => {
    const asset = await view.getResourceAsset(anchor.assetId);
    return asset ? {
      mediaKind: asset.mediaKind, ...anchor, localRelPath: anchor.localRelPath ?? asset.localRelPath,
      ...(hasLocalMedia(asset.localRelPath) && { mediaUrl: assetUrl(asset.assetId) }),
    } : anchor;
  };
}

async function workspaceFocus(view: LearningView, { plan }: LearningPlan, curriculumId?: string) {
  const allUnits = await view.listUnits();
  const units = allUnits.filter(unit => matchesUnit(unit, { curriculumId }));
  const windowKeys = plan?.activeKnowledgeWindow.tier1FocusKeys ?? [];
  const focus = (await view.unitsForKeys([...windowKeys,
    ...units.filter(unit => unit.tier === 'tier1_productive').map(unit => unit.unitKey),
  ]));
  return { allUnits, focus, unitIds: sortedIds(units.map(unit => unit.unitId)) };
}

async function workspaceOverview(
  state: LearnerStateStore, snapshot: LearnerSnapshot, view: LearningView, learnerId: string,
  curriculumId: string | undefined, planning: LearningPlan, enrich: ReturnType<typeof enrichMaterials>,
  banks: BankFile[], tasks: PaperTask[], data: LearnerData, hasLocalMedia: MediaCheck,
) {
  const { plan, delivery } = planning;
  curriculumId = plan?.curriculumId ?? curriculumId;
  const selection = await workspaceFocus(view, planning, curriculumId);
  const { allUnits, unitIds } = selection;
  const focus = selection.focus.map(data.enrich);
  const slots = new Map(delivery?.plan.slots.map(slot => [slot.slotId, slot]));
  const briefs = new Map(delivery?.lessonBriefs.map(brief => [brief.slotId, brief]));
  const unlockedIds = new Set(delivery && evaluateStageUnlocks({
    delivery, snapshot, nowIso: new Date().toISOString(),
  }).unlockedSlotIds);
  const { completedAtoms } = buildAntiSpoilerContext(snapshot);
  const seen = new Set<string>();
  const study = [];
  for (const item of plan?.scheduledItems ?? []) {
    const slot = slots.get(item.slotId);
    if (slot && !['teach', 'read', 'review_clip', 'practice'].includes(slot.activityKind ?? '')) continue;
    const detail = await view.workDetail(item.cardId);
    if (slot) {
      const atom = detail?.atoms.find(a => a.atomId === slot.atomId);
      if (atom && (['guide', 'feedback', 'home_booklet'].includes(atom.atomType)
        || (atom.atomType === 'textbook_pages' && detail?.atoms.some(a => a.atomType === 'lecture_segment')))) continue;
      if (slot.activityKind === 'practice' && (!atom ||
        (await view.getResourceAsset(atom.sourceAnchor.assetId))?.mediaKind !== 'video')) continue;
      if (seen.has(slot.atomId)) continue;
      seen.add(slot.atomId);
    }
    study.push({ item, slot, detail });
  }
  const byWork = groupBy(study, row => row.item.cardId);
  const scheduledItems = await Promise.all(study.map(async ({ item, slot, detail }) => {
    const taskTier = slot?.taskTier ?? 'primary';
    const unlocked = taskTier === 'primary' || (taskTier === 'conditional' ? unlockedIds.has(item.slotId)
      : (slot?.unlockAfterAtomIds ?? []).every(id => completedAtoms.has(id)));
    const gate = slot?.unlockAfterEvidence;
    const unlockHint = unlocked ? undefined : gate ? `间隔 ${gate.minElapsedHours} 小时后自动解锁复测`
      : slot?.unlockAfterAtomIds?.length ? '完成前置学习任务后解锁' : undefined;
    const brief = briefs.get(item.slotId);
    const single = byWork.get(item.cardId)!.length === 1;
    const companion = delivery && slot && {
      postVideoCheckCount: brief?.postVideoCheckItemIds?.length ?? 0,
      quizCount: delivery.assessmentSet.items.filter(q => q.taskTier !== 'reserve' &&
        (q.unlockAfterAtomIds?.includes(slot.atomId) || (single && q.workId === slot.workId))).length,
      offlineCount: delivery.offlineTaskCards.filter(t => t.taskTier !== 'reserve' &&
        (t.slotId === slot.slotId || t.unlockAfterAtomIds?.includes(slot.atomId)
          || (single && t.slotId && slots.get(t.slotId)?.workId === slot.workId))).length,
      objectives: brief?.objectives ?? [], storyContinuity: brief?.storyContinuity,
    };
    return {
      ...(detail ? await enrich(detail, slot?.atomId) : {
        title: item.cardId, estimatedMinutes: 0, topics: [], asset: null, focusUnits: [], freshPhrases: [], completed: false,
      }),
      ...item, ...(slot && { estimatedMinutes: slot.estimatedMinutes, trackId: detail?.work.seriesId ?? item.trackId, companion }),
      taskTier, sequenceOrder: slot?.sequenceOrder, unlocked, unlockHint,
    };
  }));
  scheduledItems.sort((a, b) => (a.sequenceOrder ?? Infinity) - (b.sequenceOrder ?? Infinity));
  const primary = scheduledItems.filter(i => i.taskTier === 'primary');
  const conditional = scheduledItems.filter(i => i.taskTier === 'conditional');
  const reserve = scheduledItems.filter(i => i.taskTier === 'reserve');
  const primaryCompleted = primary.filter(i => i.completed).length;
  const series = await view.listSeries();
  const textbook = (id: string) => Number(series.find(s => s.seriesId === id)?.genre === 'structured_textbook');
  const groups = [...groupBy(primary, i => i.trackId)].map(([seriesId, items]) => ({
    seriesId, title: series.find(s => s.seriesId === seriesId)?.title ?? seriesId,
    total: items.length, completed: items.filter(i => i.completed).length, itemTitles: items.map(i => i.title),
  })).sort((a, b) => textbook(b.seriesId) - textbook(a.seriesId) || Number(b.seriesId === 'series:pu1') - Number(a.seriesId === 'series:pu1'));
  const days = [...groupBy(scheduledItems, item => item.dayIndex)]
    .sort(([a], [b]) => a - b).map(([dayIndex, items]) => ({ dayIndex, items }));
  const currentBank = selectBank(banks, curriculumId, delivery);
  const withMedia = enrichAnchors(view, hasLocalMedia);
  const practice = currentBank ? {
    bankId: currentBank.bank.bankId, version: currentBank.bank.version, title: currentBank.bank.title ?? currentBank.bank.bankId,
    questionCount: currentBank.bank.questions.length, ...bankPaths(currentBank.file, currentBank.zipFile),
    reviewMediaPrefix, questions: await Promise.all(currentBank.bank.questions.map(async question => ({
      ...question, unitLabels: (await view.unitsForKeys(question.canonicalUnitKeys ?? [])).map(unitLabel),
      ...(question.sourceAnchor && { sourceAnchor: await withMedia(question.sourceAnchor) }),
    }))),
  } : null;
  const paperTasks = await Promise.all(tasks.map(async task => ({
    ...task, unitLabels: (await view.unitsForKeys(task.canonicalUnitKeys)).map(unitLabel),
    ...(task.sourceAnchor && { sourceAnchor: await withMedia(task.sourceAnchor) }),
    completed: paperTaskComplete(task, data.observations),
  })));
  const coverage = delivery?.unitCoverage;
  return {
    learnerId, curriculumId: curriculumId ?? null, plan: plan ? { ...plan, scheduledItems } : null,
    days, practice, series, paperTasks,
    delivery: delivery && {
      plan: {
        planId: delivery.plan.planId, weekLabel: delivery.plan.weekLabel, curriculumId: delivery.plan.curriculumId,
        status: delivery.plan.status, generatedAt: delivery.plan.generatedAt, publishedAt: delivery.plan.publishedAt,
      },
      stageFocus: delivery.stageFocus,
      unitCoverage: coverage && { workId: coverage.workId, unitTitle: coverage.unitTitle,
        stageProgressLabel: coverage.stageProgressLabel, summary: coverage.summary },
      assessmentSet: { assessmentSetId: delivery.assessmentSet.assessmentSetId, itemCount: delivery.assessmentSet.items.length },
      offlineTaskCount: delivery.offlineTaskCards.length,
    },
    stagePack: plan ? {
      planId: plan.planId, weekLabel: plan.weekLabel, stageFocus: delivery?.stageFocus ?? 'regular',
      stageProgressLabel: coverage?.stageProgressLabel ?? null, unitTitle: coverage?.unitTitle ?? null,
      unitCoverageSummary: coverage?.summary ?? null, primary, conditional, reserve, groups,
      counts: {
        primaryTotal: primary.length, primaryCompleted, conditionalTotal: conditional.length,
        conditionalUnlocked: conditional.filter(i => i.unlocked).length, reserveTotal: reserve.length,
        assessmentCount: delivery?.assessmentSet.items.length ?? practice?.questionCount ?? 0,
        offlineTaskCount: paperTasks.length, offlineTaskCompleted: paperTasks.filter(t => t.completed).length,
      },
    } : null,
    focusUnits: focus.map(({ observations, dueReview, sourceAnchors, ...unit }) => unit),
    recentObservations: await Promise.all(data.observations.slice(0, 20).map(async row => ({
      ...row,
      unitDisplayText: (await view.getUnit(row.unitKey))?.displayText ?? row.unitKey,
    }))),
    summary: {
      totalScheduled: primary.length, completedScheduled: primaryCompleted,
      tier1Total: focus.length, ...summarizeUnits(focus),
      activeMisconceptions: data.misconceptions.filter(row => !row.resolvedAt).length,
      observationCount: data.observations.length, dueReviewCount: data.dueReviews.size,
    },
    curricula: sortedIds([
      ...state.listLegacyWeeklyPlans().map(plan => plan.curriculumId),
      ...(await state.listWeeklyDeliveries(learnerId)).map(({ plan }) => plan.curriculumId),
      ...allUnits.map(unit => unit.curriculumId),
    ]),
    unitIds,
  };
}

function nonnegativeInteger(params: URLSearchParams, name: string, fallback: number) {
  const value = params.get(name);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw requestError(`Invalid ${name}`);
  return Number(value);
}

const isInternalReferencePath = (relPath?: string) => Boolean(relPath && /(?:lesson\s*plan|教案|指引单|教师用书)/i.test(relPath));

async function workspaceLedger(
  state: LearnerStateStore, snapshot: LearnerSnapshot, view: LearningView,
  { plan }: LearningPlan, params: URLSearchParams, hasLocalMedia: MediaCheck,
) {
  const scope = params.get('scope') ?? 'focus';
  const status = params.get('status');
  if (!['focus', 'needs_review', 'expansion', 'all'].includes(scope)) throw requestError('Invalid ledger scope');
  if (status !== null && !['mastered', 'learning', 'unstable', 'review_due', 'untested'].includes(status)) {
    throw requestError('Invalid ledger status');
  }
  const limit = Math.min(nonnegativeInteger(params, 'limit', 60), 200);
  const offset = nonnegativeInteger(params, 'offset', 0);
  const unitId = optionalParam(params, 'unitId');
  const skillDimension = optionalParam(params, 'skillDimension');
  const q = lower(params.get('q')?.trim() ?? '');
  const activeKeys = new Set(await Promise.all((plan?.activeKnowledgeWindow.tier1FocusKeys ?? []).map(view.canonicalId)));
  const allUnits = await view.listUnits();
  const { enrich, mastery, observations, misconceptions } = await learnerData(state, snapshot, view, skillDimension);
  const known = new Set(allUnits.map(unit => unit.unitKey));
  for (const id of unique([...mastery, ...observations, ...misconceptions].map(row => row.unitKey))) {
    if (!known.has(id)) allUnits.push(await view.getUnit(id) ?? unknownUnit(id));
  }
  const units = allUnits.filter(unit => !unitId || unit.unitId === unitId).map(enrich)
    .filter(unit => !skillDimension || unit.expectedSkills.some(skill => skillMatches(skill, skillDimension))
      || unit.mastery.length || unit.observationCount);
  const items = units.filter(unit => {
    const focus = unit.tier === 'tier1_productive' || activeKeys.has(unit.unitKey);
    if ((scope === 'focus' && !focus) || (scope === 'expansion' && focus)
      || (scope === 'needs_review' && !needsReview(unit)) || (status && unit.status !== status)) return false;
    return !q || [unit.displayText, unit.meaningBrief, unit.unitKey].some(value => value && lower(value).includes(q));
  });
  const withMedia = enrichAnchors(view, hasLocalMedia);
  // Teacher-only assets are omitted by the graph and may survive as bare IDs in old evidence.
  const studentAnchors = async (anchors: SourceAnchor[] = []) =>
    (await Promise.all(anchors.map(withMedia))).filter(anchor => anchor.localRelPath && !isInternalReferencePath(anchor.localRelPath));
  return {
    learnerId: snapshot.learnerId,
    summary: {
      total: units.length, ...summarizeUnits(units), untestedCount: units.filter(unit => unit.status === 'untested').length,
      activeMisconceptions: units.reduce((sum, unit) => sum + unit.misconceptions.filter(row => !row.resolvedAt).length, 0),
      observationCount: units.reduce((sum, unit) => sum + unit.observationCount, 0),
      dueReviewCount: units.filter(unit => unit.dueReview).length,
    },
    availableUnits: sortedIds(allUnits.map(unit => unit.unitId)),
    total: items.length, offset, limit,
    items: await Promise.all(items.slice(offset, offset + limit).map(async unit => ({
      ...unit,
      sourceAnchors: await studentAnchors(unit.sourceAnchors),
      misconceptions: await Promise.all(unit.misconceptions.map(async row => ({
        ...row, sourceAnchors: await studentAnchors(row.sourceAnchors),
      }))),
      observations: await Promise.all(unit.observations.map(async row => row.anchor ? { ...row, anchor: await withMedia(row.anchor) } : row)),
    }))),
  };
}

function optionalParam(params: URLSearchParams, name: string) {
  const value = params.get(name);
  if (value === null) return undefined;
  if (!isText(value)) throw requestError(`Invalid ${name}`);
  return value.trim();
}

function parseSubtitles(srt: string) {
  const timestamp = '\\d{2,}:\\d{2}:\\d{2}[,.]\\d{3}';
  const times = new RegExp(`^(${timestamp})[ \\t]+-->[ \\t]+(${timestamp})(?:[ \\t].*)?$`);
  return srt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n+/).flatMap(block => {
    const lines = block.split('\n');
    const index = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
    const match = times.exec(lines[index]?.trim() ?? '');
    const text = lines.slice(index + 1).join('\n').replace(/<\/?[a-z][^>]*>/gi, '').trim();
    return match && text ? [{ start: match[1].replace(',', '.'), end: match[2].replace(',', '.'), text }] : [];
  });
}

function seconds(timestamp: string) {
  const [hours, minutes, seconds] = timestamp.split(':').map(Number);
  return hours * 3600 + minutes * 60 + seconds;
}

function packBank(bank: BankData, previousZip: Buffer | undefined, reviewMediaDir: string) {
  const files = previousZip ? unzipSync(previousZip) : {};
  const manifestBytes = files['bank-manifest.json'];
  const manifest = manifestBytes ? JSON.parse(strFromU8(manifestBytes)) : {};
  for (const question of bank.questions) {
    const images = [question.stemImage, ...question.options.map(option => option.image)];
    const audio = [question.audio?.question, question.audio?.explanation, ...question.options.map(option => option.audio)];
    for (const relative of [...images, ...audio].filter(isText)) {
      const normalized = path.posix.normalize(relative);
      const entry = audio.includes(relative) && !lower(normalized).startsWith('audio/')
        ? `audio/${path.posix.basename(normalized)}` : normalized;
      const file = getFile(reviewMediaDir, relative);
      if (Object.hasOwn(files, entry)) continue;
      const source = file ?? getFile(reviewMediaDir, entry);
      if (!source) throw requestError(`Practice media is missing: ${relative}`, 409);
      files[entry] = readFileSync(source);
    }
  }
  files['questions.json'] = strToU8(JSON.stringify(bank));
  files['bank-manifest.json'] = strToU8(JSON.stringify({
    ...manifest, formatVersion: 1, bankId: bank.bankId, version: bank.version,
    name: bank.title ?? manifest.name ?? bank.bankId, questionCount: bank.questions.length,
    resources: Object.keys(files).filter(name => name !== 'bank-manifest.json'),
  }));
  return zipSync(files);
}

function publishBank(directory: string, bankFile: BankFile, keepIds: string[], reviewMediaDir: string) {
  const dataFile = path.join(directory, bankFile.file);
  const zipFile = bankFile.zipFile ?? bankFile.file.replace(/\.json$/i, '.zip');
  const zipPath = path.join(directory, zipFile);
  const bank = JSON.parse(readFileSync(dataFile, 'utf8')) as BankData;
  const keep = new Set(keepIds);
  const questions = bank.questions.filter(question => keep.has(question.id));
  if (!questions.length) throw requestError('Keep at least one existing question');
  bank.questions = questions.map((question, index) => ({ ...question, displayNumber: String(index + 1) }));
  const previousZip = existsSync(zipPath) ? readFileSync(zipPath) : undefined;
  const archive = packBank(bank, previousZip, reviewMediaDir);
  const staging = mkdtempSync(path.join(directory, '.publish-'));
  try {
    const nextData = path.join(staging, 'questions.json');
    const nextZip = path.join(staging, 'bank.zip');
    const backup = path.join(staging, 'previous.zip');
    writeFileSync(nextData, JSON.stringify(bank, null, 2) + '\n');
    writeFileSync(nextZip, archive);
    if (previousZip) writeFileSync(backup, previousZip);
    renameSync(nextZip, zipPath);
    try { renameSync(nextData, dataFile); }
    catch (error) {
      if (previousZip) renameSync(backup, zipPath);
      else rmSync(zipPath);
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return {
    ok: true, bankId: bank.bankId, version: bank.version, questionCount: questions.length, ...bankPaths(bankFile.file, zipFile),
  };
}

async function completeTask(
  state: LearnerStateStore, learnerId: string, body: Record<string, unknown>, view: LearningView, tasks: PaperTask[],
) {
  const { kind, cardId, taskId, unitKey, displayText, workId, atomId, curriculumId, skillDimension, note } = body;
  const { polarity = 'positive_signal', status = kind === 'card' ? 'external_completed' : 'completed' } = body;
  if (kind !== 'card' && kind !== 'paper_task' && kind !== 'atom') throw requestError('Invalid task kind');
  const id = kind === 'card' ? cardId : kind === 'atom' ? atomId : taskId;
  if (!isText(id) || [unitKey, displayText, workId, atomId, curriculumId, skillDimension, note].some(value =>
    value !== undefined && !isText(value))) throw requestError('Invalid task check-in');
  if (status !== 'completed' && status !== 'external_completed' && status !== 'not_started') throw requestError('Invalid completion status');

  const task = kind === 'paper_task' ? tasks.find(task => task.id === id) : undefined;
  const targetWorkId = kind === 'paper_task' ? task?.cardId : workId ?? cardId;
  const targetAtomId = kind === 'paper_task' ? task?.atomId : atomId;
  let detail = isText(targetWorkId) ? await view.workDetail(targetWorkId) : undefined;
  if (!detail && kind !== 'paper_task') detail = (await view.listWorks()).find(detail =>
    detail.work.workId === cardId || detail.atoms.some(atom => atom.atomId === (targetAtomId ?? cardId)));
  const atom = !detail ? undefined : targetAtomId ? detail.atoms.find(atom => atom.atomId === targetAtomId)
    : detail.atoms.find(atom => atom.atomId === cardId) ?? mainAtom(detail);
  if ((!task && !atom) || (workId && detail && detail.work.workId !== workId)) throw requestError('Task not found', 404);

  const multiAtom = (detail?.atoms.length ?? 0) > 1;
  const sessionId = kind === 'card' && atomId && atom && multiAtom
    ? `${checkInPrefix}atom:${atom.atomId}` : `${checkInPrefix}${kind}:${id}`;
  const progress: AtomProgressRecord | undefined = atom && detail ? {
    learnerId, atomId: atom.atomId, workId: atom.workId, seriesId: detail.work.seriesId,
    status, updatedAt: new Date().toISOString(),
  } : undefined;
  if (status === 'not_started') {
    state.deleteObservationsBySession(learnerId, sessionId);
    if (progress) {
      if (kind !== 'paper_task' && !multiAtom) {
        const sibling = kind === 'card' ? `atom:${progress.atomId}` : `card:${progress.workId}`;
        state.deleteObservationsBySession(learnerId, checkInPrefix + sibling);
      }
      await state.updateProgress(progress);
    }
    return { ok: true, progress };
  }

  const linked = detail?.appearances.find(row => row.atomId === atom?.atomId) ?? detail?.appearances[0];
  const key = await view.canonicalId((unitKey as string | undefined) ?? task?.canonicalUnitKeys[0] ?? linked?.conceptId ?? sessionId);
  const label = detail?.work.title ?? id;
  const channel = kind === 'paper_task' && task?.kind !== 'oral' ? 'paper_homework' : 'external_app_log';
  const anchor = task?.sourceAnchor ?? (atom && { assetId: atom.sourceAnchor.assetId });
  const fields = {
    learnerId, sessionId, channel, unitKey: key,
    skillDimension: skillDimension ?? (await view.getUnit(key))?.expectedSkills[0],
    polarity, note: note ?? `Completed ${label}`, anchor,
  };
  requireContract('quickLogObservationRequest', fields);

  const shouldObserve = kind !== 'atom' || note !== undefined || unitKey !== undefined;
  const { learnerId: _learnerId, unitKey: conceptId, ...report } = fields as QuickLogObservationRequest;
  const observation = progress && detail
    ? await state.recordCompletion(progress, {
      learnerId, workId: detail.work.workId, seriesId: detail.work.seriesId,
      exposedAt: progress.updatedAt, source: 'offline_checkin',
    }, shouldObserve ? { ...report, kind: 'observation', conceptId, atomId: progress.atomId } : undefined)
    : await saveObservation(state, fields as QuickLogObservationRequest, true);
  return { ok: true, observation, progress };
}

const transcodes = new Map<string, Promise<string>>();
const runFile = promisify(execFile);
const bundledFfmpeg = '/opt/dev-python/lib/python3.11/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v9.0.2';
let warnedMissingFfmpeg = false;

async function ensureBrowserPlayableVideo(file: string, assetId: string, videoCacheDir?: string): Promise<string> {
  if (/(?:^|[/\\])series[/\\][^/\\]+[/\\]videos[/\\]/.test(file)) return file;
  if (!videoCacheDir || !/\.mp4$/i.test(file)) return file;
  const pending = transcodes.get(assetId);
  if (pending) return pending;

  async function prepare(cacheDir: string) {
    const source = await open(file, 'r');
    const chunk = 256 * 1024;
    let mtimeMs;
    try {
      const info = await source.stat();
      mtimeMs = info.mtimeMs;
      const sample = Buffer.alloc(Math.min(info.size, 2 * chunk));
      const head = Math.min(info.size, chunk);
      await source.read(sample, 0, head, 0);
      const tail = sample.length - head;
      if (tail) await source.read(sample, head, tail, info.size - tail);
      if (!sample.includes('mp4v') || ['avc1', 'avc3', 'hvc1', 'vp09', 'av01'].some(tag => sample.includes(tag))) return file;
    } finally {
      await source.close();
    }

    const cachePath = path.join(cacheDir, `${assetId.replace(/[^a-zA-Z0-9_-]+/g, '_')}.mp4`);
    const cached = await stat(cachePath).catch(() => undefined);
    if (cached && cached.size > 0 && cached.mtimeMs >= mtimeMs) return cachePath;
    await mkdir(cacheDir, { recursive: true });
    const tempPath = `${cachePath}.${randomUUID()}.mp4`;
    try {
      for (const ffmpeg of [process.env.FFMPEG_PATH, bundledFfmpeg, 'ffmpeg']) {
        if (!ffmpeg) continue;
        try {
          await runFile(ffmpeg, ['-nostdin', '-loglevel', 'error', '-y', '-i', file, '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-tune', 'animation',
            '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', tempPath]);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        await rename(tempPath, cachePath);
        return cachePath;
      }
      if (!warnedMissingFfmpeg) console.warn('ffmpeg unavailable, serving original MP4');
      warnedMissingFfmpeg = true;
    } catch (error) {
      console.warn('Video conversion failed, serving original MP4', error);
    }
    await rm(tempPath, { force: true });
    return file;
  }

  const job = prepare(videoCacheDir).finally(() => transcodes.delete(assetId));
  transcodes.set(assetId, job);
  return job;
}

export function createWorkspaceApi({
  getStore, graphClient, getGraph, practiceBanksDir, mediaRoot, videoCacheDir, paperTasksFile, reviewMediaDir, companionHistory, jsonBody, send,
}: {
  getStore: () => LocalDataStore;
  graphClient?: GraphProtocolClient;
  getGraph?: () => GraphProtocolClient | undefined;
  practiceBanksDir: string;
  mediaRoot?: string;
  videoCacheDir?: string;
  paperTasksFile: string;
  reviewMediaDir: string;
  companionHistory: History;
  jsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  send: (res: ServerResponse, status: number, body: unknown, type?: string) => void;
}) {
  const mediaCache = new Map<string, { value: boolean; expiresAt: number }>();
  function hasLocalMedia(relPath: string) {
    const key = `${mediaRoot}\0${relPath}`;
    const now = Date.now();
    const cached = mediaCache.get(key);
    if (cached && cached.expiresAt > now) return cached.value;
    const value = Boolean(mediaRoot && resolveLocalFile(mediaRoot, relPath));
    mediaCache.set(key, { value, expiresAt: now + 300_000 });
    return value;
  }
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const { pathname, searchParams } = url;
    const rawPath = req.url?.startsWith('/') ? req.url.split('?')[0] : pathname;
    const assetMatch = /^\/api\/assets\/([^/]+)\/(media|subtitles\.vtt|transcript)$/.exec(pathname);
    const reviewMedia = rawPath.startsWith(reviewMediaPrefix);
    const method = assetMatch || reviewMedia || readRoutes.has(pathname) ? 'GET' : writeRoutes.has(pathname) ? 'POST' : undefined;
    if (!method || (req.method !== method && req.method !== 'OPTIONS' && !(req.method === 'HEAD' && assetMatch?.[2] === 'media'))) return false;
    if (!applyCrossOriginHeaders(req, res, url, method)) return true;

    if (pathname === workspace + 'review/publish-bank') {
      const { bankId, keepQuestionIds } = await jsonBody(req);
      if (!isText(bankId) || !isTextList(keepQuestionIds) || !keepQuestionIds.length) {
        throw requestError('Provide a bankId and at least one question ID');
      }
      const bank = (await loadBanks(practiceBanksDir)).find(entry => entry.bank.bankId === bankId);
      if (!bank) throw requestError('Practice bank not found', 404);
      send(res, 200, publishBank(practiceBanksDir, bank, keepQuestionIds, reviewMediaDir));
      return true;
    }

    const graph = getGraph?.() ?? graphClient;
    if (assetMatch) {
      const [, encodedId, endpoint] = assetMatch;
      const asset = await graph?.getResourceAsset(decodePath(encodedId));
      if (!asset || !mediaRoot || (endpoint !== 'media' && asset.mediaKind !== 'subtitle')) {
        throw requestError('Media asset not found', 404);
      }
      const file = getFile(mediaRoot, asset.localRelPath);
      if (!file) throw requestError('Media file not found', 404);
      if (endpoint === 'media') {
        const type = mediaContentType(asset.localRelPath);
        const served = asset.mediaKind === 'video' ? await ensureBrowserPlayableVideo(file, asset.assetId, videoCacheDir) : file;
        await serveLibraryMedia(req, res, served, {
          'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
          ...(type === 'application/pdf' && { 'Content-Disposition': 'inline' }),
        });
      } else {
        const cues = parseSubtitles(await readFile(file, 'utf8'));
        if (endpoint === 'transcript') send(res, 200, {
          segments: cues.map(cue => ({ start: seconds(cue.start), end: seconds(cue.end), text: cue.text })),
        });
        else send(res, 200, 'WEBVTT\n\n' + cues.map(cue => `${cue.start} --> ${cue.end}\n${cue.text}\n`).join('\n'), 'text/vtt; charset=utf-8');
      }
      return true;
    }
    const store = getStore();
    const state = store.learnerState;
    const learnerId = store.readLearner()!.learnerId;
    if (reviewMedia) {
      const relative = decodePath(rawPath.slice(reviewMediaPrefix.length));
      const file = getFile(reviewMediaDir, relative);
      if (!/\.(mp3|webp|png|jpe?g)$/i.test(relative)) throw requestError('Review media not found', 404);
      const type = mediaContentType(relative);
      if (file) await serveLibraryMedia(req, res, file, { 'Content-Type': type });
      else {
        const banks = await loadBanks(practiceBanksDir);
        const { plan, delivery } = await getLearningPlan(state, learnerId);
        const selected = selectBank(banks, plan?.curriculumId, delivery);
        for (const bank of [selected, ...banks.filter(bank => bank !== selected)]) {
          if (!bank?.zipFile) continue;
          const archive = await readFile(path.join(practiceBanksDir, bank.zipFile));
          const media = unzipSync(archive, { filter: entry => entry.name === relative });
          if (!Object.hasOwn(media, relative)) continue;
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
          res.end(media[relative]);
          return true;
        }
        throw requestError('Review media not found', 404);
      }
      return true;
    }

    const curriculumId = optionalParam(searchParams, 'curriculumId');
    if (pathname.endsWith('/tasks/complete')) {
      const body = await jsonBody(req);
      const taskCurriculum = isText(body.curriculumId) ? body.curriculumId : curriculumId;
      const [{ plan, delivery }, { customConcepts }] = await Promise.all([
        getLearningPlan(state, learnerId, taskCurriculum), state.queryLearnerSnapshot({ learnerId }),
      ]);
      const view = createLearningView(graph, customConcepts, plan);
      const tasks = body.kind === 'paper_task'
        ? [...paperTasksFromDelivery(delivery), ...await loadPaperTasks(paperTasksFile)] : [];
      send(res, 201, await completeTask(state, learnerId, body, view, tasks));
      return true;
    }

    const [planning, snapshot] = await Promise.all([
      getLearningPlan(state, learnerId, curriculumId), state.queryLearnerSnapshot({ learnerId }),
    ]);
    const view = createLearningView(graph, snapshot.customConcepts, planning.plan);
    if (pathname.endsWith('/nav')) {
      const { plan } = planning;
      const current = plan?.curriculumId ?? curriculumId;
      const { focus, unitIds } = await workspaceFocus(view, planning, current);
      send(res, 200, {
        learnerId, curriculumId: current ?? null, unitIds,
        plan: plan ? { planId: plan.planId, weekLabel: plan.weekLabel, curriculumId: plan.curriculumId,
          activeKnowledgeWindow: plan.activeKnowledgeWindow } : null,
        focusUnits: focus.map(({ unitKey, unitId }) => ({ unitKey, unitId })),
      });
    } else if (pathname.endsWith('/ledger')) {
      send(res, 200, await workspaceLedger(state, snapshot, view, planning, searchParams, hasLocalMedia));
    } else {
      const data = await learnerData(state, snapshot, view);
      const enrich = enrichMaterials(view, hasLocalMedia, data.observations, snapshot, companionHistory);
      if (pathname.endsWith('/overview')) {
        const [banks, legacyTasks] = await Promise.all([loadBanks(practiceBanksDir), loadPaperTasks(paperTasksFile)]);
        const tasks = [...new Map([...paperTasksFromDelivery(planning.delivery), ...legacyTasks].map(task => [task.id, task])).values()];
        send(res, 200, await workspaceOverview(state, snapshot, view, learnerId, curriculumId, planning, enrich, banks, tasks, data, hasLocalMedia));
      } else {
        const trackId = optionalParam(searchParams, 'trackId');
        const cardId = optionalParam(searchParams, 'cardId');
        const assetId = optionalParam(searchParams, 'assetId');
        const q = lower(searchParams.get('q')?.trim() ?? '');
        const direct = cardId ? await view.workDetail(cardId) : null;
        const matches = (direct ? [direct] : await view.listWorks()).filter(({ work, atoms }) =>
          (!trackId || work.seriesId === trackId) && (!cardId || work.workId === cardId || atoms.some(atom => atom.atomId === cardId))
          && (!assetId || atoms.some(atom => atom.sourceAnchor.assetId === assetId)));
        const materials = (await Promise.all(matches.map(detail => enrich(detail, detail.atoms.find(atom =>
          atom.atomId === cardId || (assetId && atom.sourceAnchor.assetId === assetId))?.atomId))))
          .filter(card => !q || [card.title, card.cardId, ...card.topics, card.asset?.collection]
            .some(value => value && lower(value).includes(q)))
          .sort((a, b) => a.trackId.localeCompare(b.trackId)
            || (a.asset?.collection ?? '').localeCompare(b.asset?.collection ?? '')
            || a.title.localeCompare(b.title, undefined, { numeric: true }) || a.cardId.localeCompare(b.cardId));
        send(res, 200, { learnerId, materials });
      }
    }
    return true;
  };
}
