import type { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getSubjectProfile, type BankData, type GraphProtocolClient, type WorksheetBundle } from '@education-software/contracts';
import { evaluateCrossMaterialTriStates, MS_PER_DAY } from '@education-software/learner-engine';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { pending } from '../src/local-data/v22-helpers.js';
import { requestError } from './knowledge-api.js';
import { createLearningView, groupBy, unique } from './learning-view.js';
import { assetUrl, bankPaths } from './workspace-api.js';

export async function conceptLabel(graph: GraphProtocolClient, id: string) {
  const unit = await createLearningView(graph).getUnit(id);
  return { conceptId: unit?.unitKey ?? id, displayText: unit?.displayText ?? id, meaningBrief: unit?.meaningBrief };
}

export function worksheetView(sheet: WorksheetBundle, state: LearnerStateStore, learnerId: string) {
  const grading = state.getWorksheetGrading(learnerId, sheet.worksheetId);
  const { items, ...summary } = sheet;
  return { ...summary, grading, status: grading?.status ?? 'pending',
    previewUrl: assetUrl(sheet.assetId), downloadUrl: assetUrl(sheet.assetId) };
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
  const extension = (seriesId: string, batchSize?: number) => state.computePlaylistExtensionSuggestion(
    learnerId, seriesId, catalog.get(seriesId)!.map(w => w.workId), batchSize);

  function cards() {
    const ordered = [...lists.map(l => l.seriesId), ...seriesIds.filter(id => !lists.some(l => l.seriesId === id))];
    return ordered.flatMap((seriesId, index) => {
      const source = series.find(s => s.seriesId === seriesId);
      if (!source) return [];
      const list = lists.find(l => l.seriesId === seriesId);
      const available = catalog.get(seriesId)!;
      const status = list?.status ?? (!lists.length && index < 5 && available.length ? 'active' : 'available');
      const remaining = list ? list.items.filter(pending) : available.filter(w => !completed.has(w.workId));
      const cursorWorkId = list?.cursorWorkId ?? remaining[0]?.workId ?? null;
      const currentWork = cursorWorkId ? works.get(cursorWorkId) : null;
      const completedCount = list ? list.items.filter(i => i.status === 'completed' || i.status === 'external_completed').length
        : available.length - remaining.length;
      const extensionSuggestion = list && !remaining.length ? extension(seriesId) : null;
      return [{ ...source, status, version: list?.version ?? 0, nextPriority: list?.nextPriority ?? null,
        cursorWorkId, currentWork, remainingCount: remaining.length, completedCount, preferences: list?.preferences ?? {},
        lastStudiedAt: list?.lastStudiedAt, extensionSuggestion,
        primaryAction: extensionSuggestion ? '顺延追加' : source.genre === 'chapter_book' ? '记进度'
          : completedCount || list?.lastStudiedAt ? '继续学习' : '开始' }];
    });
  }

  async function worksheets(workId?: string) {
    if (!series.length) return [];
    return (await graph.listWorksheets({ workId })).filter(s => catalog.has(s.seriesId))
      .map(s => worksheetView(s, state, learnerId));
  }

  function review(targetMinutes = 10) {
    return state.buildReviewBatch(learnerId, { targetMinutes, asOfIso: new Date().toISOString(),
      conceptIds, seriesIds, workIds: new Set(works.keys()) });
  }

  async function home() {
    const activeMaterials = cards().filter(c => c.status === 'active');
    const batch = review();
    const sheets = await worksheets();
    return { learnerId, subjectProfile: subjectProfile!, activeMaterials,
      focusMaterial: activeMaterials.find(c => c.remainingCount) ?? activeMaterials[0] ?? null,
      reviewSummary: { targetMinutes: 10, batchCount: batch.batch.length, dueCount: batch.reviewQueue.length,
        deferredCount: batch.deferredCount, exposedPoolCount: exposed.size },
      pendingWorksheetCount: sheets.filter(s => s.status === 'pending').length,
      ungradedWorksheetCount: sheets.filter(s => s.status === 'completed_ungraded').length };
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
    const seriesSummary = cards().map(({ seriesId, title, cursorWorkId }) => {
      const periodCompletions = [...completed.values()].filter(r => r.seriesId === seriesId && Date.parse(r.updatedAt) >= Date.parse(since)).length;
      const quiz = state.quizSummary(learnerId, seriesId, since);
      return { seriesId, title, cursorWorkId, periodCompletions, ...quiz,
        quizCoverage: periodCompletions ? quiz.quizzedWorks / periodCompletions : null,
        activeGapCount: decisionCards.items.filter(c => bySeries.get(seriesId)!.has(c.conceptId)).length,
        ungradedWorksheetCount: state.listWorksheetGradings(learnerId, { seriesId, status: 'completed_ungraded' }).length };
    });
    return { window, decisionCards, seriesSummary };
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

  return { subjectProfile, sources, series, catalog, completed, cards, extension, worksheets, home, batch, analytics, tristate, practice };
}
