import type { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getSubjectProfile, type BankData, type GraphProtocolClient, type PlaylistExtensionSuggestion } from '@education-software/contracts';
import { evaluateCrossMaterialTriStates, MS_PER_DAY } from '@education-software/learner-engine';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { lessonExtension, pending } from '../src/local-data/v22-helpers.js';
import { requestError } from './knowledge-api.js';
import { createLearningView, groupBy, unique } from './learning-view.js';
import { assetUrl, bankPaths } from './workspace-api.js';

export async function conceptLabel(graph: GraphProtocolClient, id: string) {
  const unit = await createLearningView(graph).getUnit(id);
  return { conceptId: unit?.unitKey ?? id, displayText: unit?.displayText ?? id, meaningBrief: unit?.meaningBrief };
}

// Scope graph joins before batching or counting. Mastery itself is keyed by concept and dimension.
export async function subjectView(graph: SqliteKnowledgeGraphClient, state: LearnerStateStore, learnerId: string, subjectId: string) {
  const subjectProfile = getSubjectProfile(subjectId);
  if (!subjectProfile) throw requestError('Unknown subject', 404);
  const learning = createLearningView(graph);
  const series = (await learning.listSeries()).filter(s => s.subjectId === subjectId);
  const seriesIds = series.map(s => s.seriesId);
  const lists = state.listMaterialPlaylists(learnerId, { subjectId });
  const details = (await learning.listWorks()).filter(d => seriesIds.includes(d.work.seriesId));
  const works = new Map(details.map(({ work }) => [work.workId, work]));
  const catalog = groupBy([...works.values()], w => w.seriesId);
  for (const id of seriesIds) if (!catalog.has(id)) catalog.set(id, []);
  const snapshot = await state.queryLearnerSnapshot({ learnerId, seriesIds });
  const exposed = new Set(snapshot.exposedWorks.map(w => w.workId));
  const completed = new Map(snapshot.atomProgress.flatMap(row => row.workId &&
    (row.status === 'completed' || row.status === 'external_completed') ? [[row.workId, row] as const] : []));
  const textbooks = new Set(series.filter(s => s.genre === 'structured_textbook').map(s => s.seriesId));
  const lessons = groupBy((await graph.listLessons()).filter(l => textbooks.has(l.seriesId)), l => l.seriesId);
  const progress = new Map(snapshot.atomProgress.map(r => [r.atomId, r.status]));
  function catalogLessons(seriesId: string, list = state.getMaterialPlaylist(learnerId, seriesId)) {
    const scheduled = new Map(list?.items.map(i => [i.atomId, i.status]));
    return (lessons.get(seriesId) ?? []).map(({ primaryAtomId: atomId, ...l }) => ({
      ...l, atomId, status: progress.get(atomId) ?? scheduled.get(atomId) ?? 'pending',
    }));
  }
  const video = new Set(series.filter(s => s.genre === 'authentic_video').map(s => s.seriesId));
  const visible = (id: string) => works.has(id) && (!video.has(works.get(id)!.seriesId) || exposed.has(id));
  const matches = (conceptIds: string[]) => graph.findAtoms({ conceptIds, seriesIds, includeUnreadyMedia: true });
  const sources = new Map<string, Set<string>>();
  for (const { work, appearances } of details) {
    for (const { conceptId } of appearances) {
      if (!sources.has(conceptId)) sources.set(conceptId, new Set());
      sources.get(conceptId)!.add(work.workId);
    }
  }
  const conceptIds = unique(snapshot.mastery.map(s => s.conceptId).filter(id => sources.has(id)));
  function extension(seriesId: string, batchSize?: number): PlaylistExtensionSuggestion & { suggestedItems?: { workId: string; atomId: string }[] } | null {
    const nodes = lessons.get(seriesId);
    return nodes ? lessonExtension(state.getMaterialPlaylist(learnerId, seriesId), nodes, batchSize)
      : state.computePlaylistExtensionSuggestion(learnerId, seriesId, catalog.get(seriesId)!.map(w => w.workId), batchSize);
  }

  function defaultItems(seriesId: string, entries = catalogLessons(seriesId, null)) {
    return entries.length
      ? entries.filter(l => !['completed', 'external_completed'].includes(l.status)).map(({ workId, atomId }) => ({ workId, atomId }))
      : catalog.get(seriesId)!.filter(w => !completed.has(w.workId)).map(w => ({ workId: w.workId, atomId: undefined }));
  }

  function cards() {
    const ordered = [...lists.map(l => l.seriesId), ...seriesIds.filter(id => !lists.some(l => l.seriesId === id))];
    return ordered.flatMap((seriesId, index) => {
      const source = series.find(s => s.seriesId === seriesId);
      if (!source) return [];
      const list = lists.find(l => l.seriesId === seriesId);
      const available = catalog.get(seriesId)!;
      const status = list?.status ?? (!lists.length && index < 5 && available.length ? 'active' : 'available');
      const entries = catalogLessons(seriesId, list ?? null);
      const remaining = list ? list.items.filter(pending) : defaultItems(seriesId, entries);
      const cursorWorkId = list?.cursorWorkId ?? remaining[0]?.workId ?? null;
      const cursorAtomId = list?.cursorAtomId ?? remaining[0]?.atomId;
      const currentLesson = entries.find(l => l.atomId === cursorAtomId);
      const currentWork = currentLesson ?? (cursorWorkId ? works.get(cursorWorkId) : null);
      const completedCount = list ? list.items.filter(i => i.status === 'completed' || i.status === 'external_completed').length
        : (entries.length || available.length) - remaining.length;
      const extensionSuggestion = list && !remaining.length ? extension(seriesId) : null;
      return [{ ...source, status, version: list?.version ?? 0, nextPriority: list?.nextPriority ?? null,
        cursorWorkId, cursorAtomId, currentLesson, currentWork, remainingCount: remaining.length, completedCount, preferences: list?.preferences ?? {},
        lastStudiedAt: list?.lastStudiedAt, extensionSuggestion,
        primaryAction: extensionSuggestion ? '顺延追加' : source.genre === 'chapter_book' ? '记进度'
          : completedCount || list?.lastStudiedAt ? '继续学习' : '开始' }];
    });
  }

  async function paperSets() {
    return (await graph.listExerciseSets({ setKind: 'unit_paper' })).filter(s => catalog.has(s.seriesId));
  }

  async function papers() {
    const currentUnits = new Map(cards().map(card => [card.seriesId, card.currentLesson?.unitId ?? card.cursorWorkId]));
    const groups = groupBy(await paperSets(), s => s.seriesId);
    const attempts = new Map(state.listExerciseSetAttempts(learnerId, { setKind: 'unit_paper' }).map(a => [a.setId, a]));
    return { series: series.filter(s => groups.has(s.seriesId)).map(source => ({
      ...source, currentUnitId: currentUnits.get(source.seriesId) ?? null,
      units: [...groupBy(groups.get(source.seriesId)!, s => s.unitId)].map(([unitId, sets]) => ({
        unitId, unitTitle: sets[0].unitTitle,
        papers: sets.map(({ setId, title, paperTag, itemCount, modalityCounts, printableAssetId, workId }) => {
          const a = attempts.get(setId);
          return { setId, title, paperTag, workId, itemCount, modalityCounts,
            printableUrl: printableAssetId && assetUrl(printableAssetId),
            attemptSummary: { status: a?.status ?? 'unstarted', answeredItems: a?.answeredItems ?? 0, totalItems: itemCount,
              correctItems: a?.correctItems ?? 0, accuracy: a?.accuracy ?? null, modesUsed: a?.modesUsed ?? [], completedAt: a?.completedAt ?? null } };
        }),
      })),
    })) };
  }

  function review(targetMinutes = 10) {
    return state.buildReviewBatch(learnerId, { targetMinutes, asOfIso: new Date().toISOString(),
      conceptIds, seriesIds, workIds: new Set(works.keys()) });
  }

  async function home() {
    const activeMaterials = cards().filter(c => c.status === 'active');
    const batch = review();
    const sets = await paperSets();
    const done = new Set(state.listExerciseSetAttempts(learnerId, { setKind: 'unit_paper', status: 'completed' }).map(a => a.setId));
    return { learnerId, subjectProfile: subjectProfile!, activeMaterials,
      focusMaterial: activeMaterials.find(c => c.remainingCount) ?? activeMaterials[0] ?? null,
      reviewSummary: { targetMinutes: 10, batchCount: batch.batch.length, dueCount: batch.reviewQueue.length,
        deferredCount: batch.deferredCount, exposedPoolCount: exposed.size, spotCheckCount: batch.pendingSpotChecks.length },
      availablePaperCount: sets.length, completedPaperCount: sets.filter(s => done.has(s.setId)).length };
  }

  async function batch(targetMinutes: number) {
    const result = review(targetMinutes);
    return { ...result, targetMinutes, batch: await Promise.all(result.batch.map(async item => {
      const recorded = 'state' in item ? item.state.distinctSuccessWorkIds?.find(visible) : item.workId;
      const workId = recorded ?? [...sources.get(item.conceptId) ?? []].find(id => exposed.has(id))
        ?? [...sources.get(item.conceptId) ?? []].find(visible);
      return { ...item, ...await conceptLabel(graph, item.conceptId),
        source: { pool: item.pool, workId, title: workId && works.get(workId)?.title, seriesId: workId && works.get(workId)?.seriesId } };
    })) };
  }

  async function analytics(window: string) {
    if (!['7d', '30d', 'all'].includes(window)) throw requestError('Invalid window');
    const since = new Date(window === 'all' ? 0 : Date.now() - parseInt(window) * MS_PER_DAY).toISOString();
    const bySeries = new Map(seriesIds.map(id => [id, new Set<string>()]));
    const exposedConceptIds = new Set<string>();
    for (const conceptId of conceptIds) {
      for (const workId of sources.get(conceptId)!) {
        const id = works.get(workId)!.seriesId;
        bySeries.get(id)!.add(conceptId);
        if (video.has(id) && exposed.has(workId)) exposedConceptIds.add(conceptId);
      }
    }
    const labels = await Promise.all(conceptIds.map(id => conceptLabel(graph, id)));
    const decisionCards = state.queryCrossMaterialGaps(learnerId, { conceptIds, exposedConceptIds: [...exposedConceptIds],
      conceptLabels: new Map(labels.map(c => [c.conceptId, c.displayText])) });
    const materials = cards();
    const active = new Set(materials.filter(c => c.status === 'active').map(c => c.seriesId));
    let scored = 0, correct = 0;
    const seriesSummary = materials.map(card => {
      const { seriesId, title, cursorWorkId } = card;
      const cursorTitle = card.currentLesson?.title ?? card.currentWork?.title ?? null;
      const completions = textbooks.has(seriesId) ? snapshot.atomProgress.filter(r =>
        (r.status === 'completed' || r.status === 'external_completed') && lessons.get(seriesId)?.some(l => l.primaryAtomId === r.atomId))
        : [...completed.values()];
      const periodCompletions = completions.filter(r => r.seriesId === seriesId && Date.parse(r.updatedAt) >= Date.parse(since)).length;
      const papers = state.listExerciseSetAttempts(learnerId, { seriesId, setKind: 'unit_paper', status: 'completed' })
        .filter(a => Date.parse(a.completedAt!) >= Date.parse(since));
      const answered = papers.reduce((n, a) => n + a.answeredItems, 0);
      const paperCorrect = papers.reduce((n, a) => n + a.correctItems, 0);
      const { independentItems, independentCorrect, ...quiz } = state.quizSummary(learnerId, seriesId, since);
      scored += independentItems + answered;
      correct += independentCorrect + paperCorrect;
      return { seriesId, title, cursorWorkId, cursorTitle, periodCompletions, ...quiz,
        quizCoverage: periodCompletions ? quiz.quizzedWorks / periodCompletions : null,
        activeGapCount: decisionCards.items.filter(c => bySeries.get(seriesId)!.has(c.conceptId)).length,
        completedPaperCount: papers.length,
        paperAccuracy: answered ? paperCorrect / answered : null };
    });

    const profileDims = subjectProfile!.skillDimensions.map(d => d.id);
    const tracked = snapshot.mastery.filter(m => sources.has(m.conceptId));
    const dims = unique([...profileDims, ...tracked.map(m => m.skillDimension)]);
    const mastery = groupBy(tracked.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), m => m.conceptId);
    const lookups = groupBy(state.listWordLookups(learnerId).filter(l => l.conceptId && sources.has(l.conceptId)), l => l.conceptId!);
    const selected = new Set([...decisionCards.gapConceptIds, ...mastery.keys()]);
    for (const [id, events] of lookups) {
      if (events.some(e => e.createdAt >= since)) selected.add(id);
    }
    if (!selected.size) {
      const preferred = [...details].sort((a, b) => Number(active.has(b.work.seriesId)) - Number(active.has(a.work.seriesId)));
      for (const { appearances } of preferred) {
        for (const { conceptId } of appearances) {
          selected.add(conceptId);
          if (selected.size === 12) break;
        }
        if (selected.size === 12) break;
      }
    }

    const ids = [...selected].slice(0, 60);
    const targets = new Map(ids.map(id => [id, new Set<string>()]));
    for (const { appearances } of details) {
      for (const { conceptId, targetSkills } of appearances) {
        for (const dim of targetSkills ?? []) targets.get(conceptId)?.add(dim);
      }
    }
    const observations = groupBy(state.listObservations(learnerId), o => o.unitKey);
    const knownLabels = new Map(labels.map(label => [label.conceptId, label]));
    const sourceSeries = (id: string) => unique([...sources.get(id)!].map(workId => works.get(workId)!.seriesId));
    const rows = await Promise.all(ids.map(async conceptId => {
      const records = mastery.get(conceptId) ?? [];
      const events = lookups.get(conceptId) ?? [];
      const stuck = events.some(e => e.signalLevel === 'explicit_stuck');
      const skills = targets.get(conceptId)!;
      const dimStates: Record<string, 'mastered' | 'unstable' | 'unknown' | 'na'> = {};
      for (const dim of dims) {
        const m = records.find(r => r.skillDimension === dim);
        if (m?.humanOverride?.pauseReviewReminders || m?.status === 'mastered' || m?.status === 'cross_day_extracted_stable') {
          dimStates[dim] = 'mastered';
        } else if (m?.status === 'unstable' || m?.status === 'review_due' || (dim === 'decoding_reading' && stuck)) {
          dimStates[dim] = 'unstable';
        } else {
          dimStates[dim] = m || !skills.size || profileDims.includes(dim) || skills.has(dim) ? 'unknown' : 'na';
        }
      }
      const dates = [records[0]?.updatedAt, ...events.map(e => e.createdAt),
        ...(observations.get(conceptId) ?? []).map(o => o.createdAt)];
      const label = knownLabels.get(conceptId) ?? await conceptLabel(graph, conceptId);
      return { ...label, meaningBrief: label.meaningBrief ?? null, seriesCount: sourceSeries(conceptId).length,
        lastUpdatedAt: dates.sort().filter(Boolean).at(-1) ?? null, dimStates, hasGap: Object.values(dimStates).includes('unstable') };
    }));

    const candidates = rows.filter(r => r.hasGap && Object.values(r.dimStates).includes('mastered'));
    const top = candidates[0] ?? rows.find(r => r.conceptId === decisionCards.items[0]?.conceptId);
    let insight = null;
    if (top) {
      const { conceptId, displayText, dimStates, seriesCount } = top;
      const masteredDim = dims.find(d => dimStates[d] === 'mastered') ?? decisionCards.strongSkillDimension;
      const gapDim = dims.find(d => dimStates[d] === 'unstable') ?? decisionCards.weakSkillDimension;
      const sourceIds = sourceSeries(conceptId);
      const titles = new Map(series.map(s => [s.seriesId, s.title]));
      const successSeries = (dim: string) => mastery.get(conceptId)?.find(m => m.skillDimension === dim)
        ?.distinctSuccessWorkIds?.map(id => works.get(id)?.seriesId).find(Boolean);
      const strong = successSeries(masteredDim) ?? sourceIds[0];
      const weak = successSeries(gapDim) ?? sourceIds.find(id => id !== strong) ?? strong;
      insight = { conceptId, displayText, masteredDim, gapDim, masteredSeriesTitle: titles.get(strong) ?? null,
        gapSeriesTitle: titles.get(weak) ?? null, sourceCount: seriesCount, gapCandidateCount: candidates.length || decisionCards.gapCount };
    }
    return { window, decisionCards, seriesSummary, activeMaterialCount: active.size, independentAccuracy: scored ? correct / scored : null,
      conceptMatrix: { dims, rows }, insight };
  }

  async function tristate(conceptId: string) {
    const rows = await matches([conceptId]);
    if (!rows.length) throw requestError('Concept not found', 404);
    const requirements = rows.flatMap(({ atom, appearances }) => {
      const work = works.get(atom.workId)!;
      return appearances.flatMap(a => (a.targetSkills ?? atom.skillDimensionIds ?? work.skillDimensionIds)
        .map(skillDimension => ({ seriesId: work.seriesId, skillDimension })));
    });
    const mastery = state.listDimensionalMastery(learnerId, { unitKey: conceptId });
    const masteryStates = mastery.map(row => ({ ...row, seriesId: works.get(row.distinctSuccessWorkIds?.at(-1) ?? '')?.seriesId }));
    const dimensions = evaluateCrossMaterialTriStates({ conceptId, masteryStates, requirements, asOfIso: new Date().toISOString() });
    const observations = state.listObservations(learnerId, { conceptId });
    const lookups = state.listWordLookups(learnerId).filter(l => l.conceptId === conceptId && visible(l.workId));
    const timeline = [
      ...state.listExerciseSetAttempts(learnerId).filter(a => Object.values(a.itemOutcomes).some(o => o.conceptIds.includes(conceptId)))
        .map(data => ({ kind: 'exercise_set', at: data.updatedAt, workId: data.workId, data })),
      ...observations.map(data => ({ kind: 'observation', at: data.createdAt, workId: data.anchor?.unitOrBookId, data })),
      ...mastery.map(data => ({ kind: 'mastery', at: data.updatedAt, workId: data.distinctSuccessWorkIds?.at(-1), data })),
      ...lookups.map(data => ({ kind: 'lookup', at: data.createdAt, workId: data.workId, data })),
    ].filter(e => !e.workId || visible(e.workId))
      .map(e => ({ ...e, seriesId: e.workId && works.get(e.workId)?.seriesId })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return { ...await conceptLabel(graph, conceptId), dimensions, timeline };
  }

  async function practice(dir: string, conceptIds: string[], title = '专项练习', skillDimension?: string) {
    const bankId = 'target-' + randomUUID();
    const questions: BankData['questions'] = [];
    for (const { atom, appearances } of await matches(conceptIds)) {
      if (!visible(atom.workId) || atom.conflictFlag || atom.mediaStatus === 'missing') continue;
      if (skillDimension && !atom.skillDimensionIds?.includes(skillDimension)
        && !appearances.some(a => a.targetSkills?.includes(skillDimension))) continue;
      const q = atom.preparedAdaptationDraft ?? atom;
      if (!q.prompt || !q.options?.every(o => o.text) || !q.correctOptionIds?.length
        || !q.correctOptionIds.every(id => q.options!.some(o => o.optionId === id))) continue;
      questions.push({ id: atom.atomId, atomId: atom.atomId, revision: 1, displayNumber: String(questions.length + 1),
        type: q.correctOptionIds.length > 1 ? 'multiple' : 'single', stem: q.prompt, correctOptionIds: q.correctOptionIds,
        options: q.options.map((o,i) => ({ id: o.optionId, text: o.text!, label: String.fromCharCode(65 + i) })),
        conceptIds: [...new Set(appearances.map(a => a.conceptId))], skillDimension: skillDimension ?? atom.skillDimensionIds?.[0],
        sourceAnchor: atom.sourceAnchor, interactionFormId: atom.interactionFormId });
    }
    if (!questions.length) throw requestError('No eligible practice items', 404);
    const bank: BankData = { bankId, title, version: '1', meta: { subjectId }, questions };
    await mkdir(dir, { recursive: true });
    const file = bankId + '.json';
    await writeFile(path.join(dir, file), JSON.stringify(bank), { flag: 'wx' });
    return { bankId, title, questionCount: questions.length, bankUrl: bankPaths(file).dataPath, launchUrl: '/practice/?bankId=' + bankId };
  }

  return { subjectProfile, sources, series, catalog, completed, cards, extension, defaultItems, catalogLessons, papers, home, batch, analytics, tristate, practice };
}
