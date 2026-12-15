import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  DEFAULT_SUBJECT_PROFILES, getSubjectProfile, MaterialLifecycleStatusSchema, MaterialPreferenceSchema,
  SourceAnchorSchema, WorksheetGradingRecordSchema, type StructuredReaderPack, type WorksheetBundle,
} from '@education-software/contracts';
import { LocalDataError, type LearnerStateStore } from '../src/local-data/index.js';
import { previewPlaylists } from './advisor-playlists.js';
import { listDebugTraces } from './companion-control-plane.js';
import type { createCompanionService } from './companion-service.js';
import { fileContentType, resolveLocalFile, serveLibraryMedia } from './course-library/http.js';
import { type createKnowledgeApi, isText, isTextList, requestError } from './knowledge-api.js';
import { createLearningView } from './learning-view.js';
import type { createOfflineCheckinApi } from './offline-checkin-api.js';
import type { createPipelineApi } from './pipeline-api.js';
import { applyAdvisorPlaylistProposal, managedDraft } from './planner-mcp.js';
import { conceptLabel, subjectView, worksheetView } from './v2-analytics.js';
import { assetUrl, matchingAsset } from './workspace-api.js';

type Body = Record<string, unknown>;
type Dependencies = Pick<Parameters<typeof createKnowledgeApi>[0], 'send' | 'getStore' | 'practiceBanksDir'> & {
  getGraph(): SqliteKnowledgeGraphClient | undefined;
  jsonBody(req: IncomingMessage, maxBytes?: number): Promise<Body>;
  readerPacksDir: string;
  getCompanionService(): Promise<ReturnType<typeof createCompanionService>>;
  pipelineApi: ReturnType<typeof createPipelineApi>;
  offlineCheckinApi: ReturnType<typeof createOfflineCheckinApi>;
  advisorChat(req: IncomingMessage, res: ServerResponse, input: Body & { learnerId: string }): Promise<unknown>;
  speak(req: IncomingMessage, res: ServerResponse, body: Body, preview: boolean): Promise<unknown>;
};

const id = Type.String({ pattern: '\\S' });
const ids = Type.Array(id, { uniqueItems: true });
const optional = Type.Optional(id);
const flag = Type.Optional(Type.Boolean());
const quiz = Type.Object({
  questionId: id, conceptIds: Type.Array(id, { minItems: 1 }), skillDimension: id, isCorrect: Type.Boolean(),
  assisted: flag, attemptId: optional, interactionFormId: optional, verificationAspect: optional,
  sourceAnchor: Type.Optional(SourceAnchorSchema),
});
const gradingSchema = Type.Pick(WorksheetGradingRecordSchema,
  ['status', 'wrongItemKeys', 'wrongConceptIds', 'errorKind', 'note', 'photoRef'], { additionalProperties: true });
const patchSchema = Type.Partial(Type.Object({
  addWorkIds: ids, removeWorkIds: ids, reorderWorkIds: ids, jumpToWorkId: id, jumpToAtomId: id,
  status: MaterialLifecycleStatusSchema, preferences: MaterialPreferenceSchema, expectedVersion: Type.Integer({ minimum: 0 }),
  nextPriority: Type.Union([Type.Null(), Type.Object({ note: optional, setAt: optional })]),
  workIds: ids, batchSize: Type.Integer({ minimum: 1 }),
}));
const now = () => new Date().toISOString();
function required(value: unknown, name: string) {
  if (!isText(value)) throw requestError('Invalid ' + name);
  return value;
}
function decode(value: string) {
  try { return decodeURIComponent(value); } catch { throw requestError('Invalid URL encoding'); }
}
function readerFile(root: string, relative: string) {
  const file = resolveLocalFile(root, relative);
  if (file === null) throw requestError('Forbidden path', 403);
  if (!file) throw requestError('Reader file not found', 404);
  return file;
}

async function submit(state: LearnerStateStore, learnerId: string, conceptId: string, skillDimension: string, body: Body) {
  const { kind, evidenceSource, isCorrect, submittedAt = now(), attemptId = randomUUID() } = body;
  if (!isText(attemptId) || !isText(submittedAt) || !Number.isFinite(Date.parse(submittedAt)) || typeof isCorrect !== 'boolean')
    throw requestError('Invalid attempt');
  const before = state.getDimensionalMastery(learnerId, conceptId, skillDimension);
  const { sourceAnchor } = body;
  if (sourceAnchor !== undefined && !Value.Check(SourceAnchorSchema, sourceAnchor)) throw requestError('Invalid sourceAnchor');
  const attempt = { attemptId, skillDimension, submittedAt, isCorrect, sourceAnchor };
  if (kind === 'flashcard' && (evidenceSource === 'self_rating' || evidenceSource === 'unprompted_recall' || evidenceSource === 'human_verified')) {
    state.recordFlashcardReview({ ...attempt, learnerId, unitKey: conceptId, evidenceSource });
  } else if (kind === 'practice' && (evidenceSource === 'validated_quiz' || evidenceSource === 'assisted_correct')) {
    await state.recordEvidence(learnerId, { ...attempt, kind: 'practice_attempt', bankId: 'review', conceptIds: [conceptId],
      questionId: required(body.questionId, 'questionId'), evidenceSource,
      independence: evidenceSource === 'validated_quiz' ? 'independent' : 'hinted',
      interactionFormId: isText(body.interactionFormId) ? body.interactionFormId : undefined,
      verificationAspect: isText(body.verificationAspect) ? body.verificationAspect : undefined });
  } else throw requestError('Invalid review evidence source');
  const mastery = state.getDimensionalMastery(learnerId, conceptId, skillDimension);
  if (!mastery) throw requestError('Attempt already used', 409);
  return { mastery, promotedToMastered: before?.status !== mastery.status && mastery.status === 'mastered',
    promotedToCrossDayStable: before?.status !== mastery.status && mastery.status === 'cross_day_extracted_stable' };
}

function gradeWorksheet(state: LearnerStateStore, learnerId: string, sheet: WorksheetBundle, input: Body) {
  if (!Value.Check(gradingSchema, input)) throw requestError('Invalid grading');
  const { status, wrongItemKeys = [], wrongConceptIds = [], errorKind, note, photoRef } = input;
  const wrong = new Set(wrongConceptIds);
  for (const key of wrongItemKeys) {
    const item = sheet.items.find(i => i.itemKey === key);
    if (!item) throw requestError('Unknown worksheet item');
    item.conceptIds.forEach(id => wrong.add(id));
  }
  if ([...wrong].some(id => !sheet.conceptIds.includes(id)) || (status !== 'graded_with_errors' && (wrong.size || wrongItemKeys.length)))
    throw requestError('Inconsistent grading');
  const timestamp = now();
  const record = { learnerId, worksheetId: sheet.worksheetId, workId: sheet.workId, seriesId: sheet.seriesId,
    gradingId: randomUUID(), status, wrongItemKeys, wrongConceptIds: [...wrong], errorKind, note, photoRef,
    gradedAt: timestamp, updatedAt: timestamp };
  return state.recordWorksheetGrading(record, {
    worksheetConceptIds: status === 'graded_with_errors' && !wrong.size ? [] : sheet.conceptIds,
    skillDimension: sheet.skillDimensionIds[0],
  });
}

async function playlistRoute(state: LearnerStateStore, graph: SqliteKnowledgeGraphClient,
  view: Awaited<ReturnType<typeof subjectView>>, learnerId: string, subjectId: string, seriesId: string, method: string, input: Body) {
  const series = view.series.find(s => s.seriesId === seriesId);
  const works = view.catalog.get(seriesId);
  if (!series || !works) throw requestError('Series not found', 404);
  const current = state.getMaterialPlaylist(learnerId, seriesId);
  if (method === 'GET') return { series, playlist: current ?? { learnerId, subjectId, seriesId,
    status: view.cards().find(c => c.seriesId === seriesId)?.status, items: [], version: 0, preferences: {} },
    catalogWorks: works.map(w => ({ ...w, status: view.completed.get(w.workId)?.status ??
      current?.items.find(i => i.workId === w.workId)?.status ?? 'pending' })), extensionSuggestion: view.extension(seriesId) };
  if (!Value.Check(patchSchema, input)) throw requestError('Invalid playlist changes');
  const { nextPriority, expectedVersion, jumpToWorkId, jumpToAtomId } = input;
  if (nextPriority?.setAt && !Number.isFinite(Date.parse(nextPriority.setAt))) throw requestError('Invalid priority date');
  const addWorkIds = method === 'POST' ? input.workIds ?? view.extension(seriesId, input.batchSize)?.suggestedWorkIds : input.addWorkIds;
  if (method === 'POST' && !addWorkIds?.length) {
    state.checkPlaylistVersion(current?.version ?? 0, expectedVersion);
    throw requestError('No extension available');
  }
  if (addWorkIds?.some(id => !works.some(w => w.workId === id))) throw requestError('Unknown catalog work');
  if (jumpToWorkId && (!(current?.items.some(i => i.workId === jumpToWorkId) || addWorkIds?.includes(jumpToWorkId))
    || input.removeWorkIds?.includes(jumpToWorkId))) throw requestError('Unscheduled work');
  if (jumpToAtomId && (!jumpToWorkId || !(await graph.getWorkDetail(jumpToWorkId))?.atoms.some(a => a.atomId === jumpToAtomId)))
    throw requestError('Invalid cursor');
  const playlist = state.mutateMaterialPlaylist(learnerId, subjectId, seriesId, method === 'POST' ? { addWorkIds, expectedVersion } :
    { ...input, nextPriority: nextPriority && { note: nextPriority.note, setAt: nextPriority.setAt ?? now(), expiresAfterSingleSession: true } });
  return { playlist, extensionSuggestion: view.extension(seriesId) };
}

const quizTypes = new Set(['reader_quiz_item', 'objective_item', 'controlled_adaptation', 'golden_audio_clip']);
const preparedUrl = (path?: string) => path && '/api/companion/prepared-media/' +
  path.replace(/^prepared-media\//, '').split('/').map(encodeURIComponent).join('/');

async function workView(graph: SqliteKnowledgeGraphClient, state: LearnerStateStore, learnerId: string,
  workId: string, readerPacksDir: string) {
  const detail = await graph.getWorkDetail(workId);
  if (!detail) throw requestError('Work not found', 404);
  const { work, atoms, appearances } = detail;
  const view = createLearningView(graph);
  const series = (await view.listSeries()).find(s => s.seriesId === work.seriesId);
  const mediaItems = await Promise.all(atoms.filter(a => !quizTypes.has(a.atomType) && a.atomType !== 'paper_or_oral_item')
    .map(async ({ atomId, atomType, title = work.title, durationMs, sourceAnchor }) => {
      const { assetId } = sourceAnchor;
      const asset = await view.getResourceAsset(assetId);
      const mediaKind = asset?.mediaKind;
      const pair = async (mediaKind: 'audio' | 'subtitle') => asset &&
        matchingAsset(asset, await view.listResourceAssets({ collection: asset.collection, mediaKind }), title);
      const audio = mediaKind === 'pdf' ? await pair('audio') : mediaKind === 'audio' ? asset : null;
      const subtitle = mediaKind === 'video' ? await pair('subtitle') : null;
      return { atomId, atomType, title, durationMs: durationMs ?? work.durationMs, assetId, mediaKind,
        mediaUrl: asset && assetUrl(assetId), audioUrl: audio && assetUrl(audio.assetId), sourceAnchor,
        subtitleUrl: subtitle && assetUrl(subtitle.assetId, 'subtitles.vtt'),
        transcriptUrl: subtitle && assetUrl(subtitle.assetId, 'transcript') };
    }));
  const quizItems = atoms.filter(a => quizTypes.has(a.atomType)).map(atom => {
    const draft = atom.preparedAdaptationDraft;
    const { prompt, passage, options, correctOptionIds, interactionFormId, sourceAnchor } = draft ?? atom;
    const slice = atom.preparedMediaSlices?.[0];
    const rows = appearances.filter(a => a.atomId === atom.atomId);
    const skills = [...new Set(rows.flatMap(a => a.targetSkills ?? []))];
    return { atomId: atom.atomId, atomType: atom.atomType, prompt, passage, correctOptionIds, interactionFormId,
      options: options?.map(({ optionId, text, audioRelPath, imageRelPath }) =>
        ({ optionId, text, audioUrl: preparedUrl(audioRelPath), imageUrl: preparedUrl(imageRelPath) })),
      conceptIds: [...new Set(rows.map(a => a.conceptId))],
      skillDimensionIds: atom.skillDimensionIds?.length ? atom.skillDimensionIds : skills.length ? skills : work.skillDimensionIds,
      verificationAspect: atom.atomType === 'reader_quiz_item' ? 'comprehension' : undefined, sourceAnchor,
      audioUrl: preparedUrl(draft?.audioRelPath ?? slice?.audioRelPath),
      imageUrl: preparedUrl(draft?.imageRelPath ?? slice?.keyframeRelPath) };
  });
  const ids = [...new Set(appearances.map(a => a.conceptId))].slice(0, 60);
  return { work, series, hasReaderPack: !!resolveLocalFile(readerPacksDir, workId + '.json'),
    preferences: state.getMaterialPlaylist(learnerId, work.seriesId)?.preferences ?? {}, mediaItems, quizItems,
    concepts: await Promise.all(ids.map(id => conceptLabel(graph, id))),
    worksheets: (await graph.listWorksheets({ workId })).map(sheet => worksheetView(sheet, state, learnerId)) };
}

export function createV2Api({ getGraph, getStore, getCompanionService, jsonBody, send, pipelineApi, offlineCheckinApi,
  advisorChat, speak, practiceBanksDir, readerPacksDir }: Dependencies) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const reply = (data: unknown, status = 200) => send(res, status, data);
    try {
      if (req.headers.origin && req.headers.origin !== url.origin) throw requestError('Forbidden origin', 403);
      const { pathname, searchParams } = url;
      const raw = req.url!.split('?')[0];
      const prefix = '/api/v2/reader-packs/';
      if (req.method === 'GET' && raw.startsWith(prefix)) {
        const file = readerFile(readerPacksDir, decode(raw.slice(prefix.length)));
        return await serveLibraryMedia(req, res, file, { 'Content-Type': fileContentType(file) });
      }
      const route = req.method + ' ' + pathname.slice('/api/v2/'.length);
      if (route === 'POST offline/paper-checkin') return await offlineCheckinApi(req, res, url);
      const input: Body = req.method === 'GET' ? Object.fromEntries(searchParams) : await jsonBody(req, route === 'POST tutor/sessions' ? 6 * 1024 * 1024 : undefined);
      if (route === 'GET debug/traces') {
        if (input.debug !== '1' && req.headers['x-debug-drawer'] !== '1') throw requestError('Debug disabled', 403);
        return reply(listDebugTraces(required(input.sessionId, 'sessionId')));
      }
      if (route === 'GET settings/providers' || route === 'PUT settings/providers')
        return reply(pipelineApi.providers(req.method === 'PUT' ? input : undefined));
      if (route === 'POST settings/tts-preview') return await speak(req, res, input, true);

      const store = getStore();
      const state = store.learnerState;
      const activeLearnerId = store.readLearner()!.learnerId;
      const learnerId = required(input.learnerId ?? activeLearnerId, 'learnerId');
      const subjectProfiles = DEFAULT_SUBJECT_PROFILES;
      const timestamp = now();
      if (route === 'GET members' || route === 'POST members' || route === 'GET home') {
        if (!state.listLearnerProfiles().length) state.upsertLearnerProfile({
          learnerId: activeLearnerId, displayName: '学习者', enabledSubjects: Object.keys(subjectProfiles),
          createdAt: timestamp, updatedAt: timestamp,
        });
        if (route === 'GET members') return reply({ activeLearnerId, members: state.listLearnerProfiles(), subjectProfiles });
        if (route === 'POST members') {
          const memberId = input.learnerId ? learnerId : randomUUID();
          const prev = state.getLearnerProfile(memberId);
          const enabledSubjects = input.enabledSubjects ?? prev?.enabledSubjects ?? Object.keys(subjectProfiles);
          if (!isTextList(enabledSubjects) || enabledSubjects.some(id => !getSubjectProfile(id))) throw requestError('Invalid subjects');
          return reply(state.upsertLearnerProfile({ learnerId: memberId, displayName: required(input.displayName, 'displayName'),
            enabledSubjects: [...new Set(enabledSubjects)], role: required(input.role ?? prev?.role ?? 'learner', 'role'),
            createdAt: prev?.createdAt ?? timestamp, updatedAt: timestamp }), 201);
        }
      }
      if (route === 'POST advisor/chat') return await advisorChat(req, res, { ...input, learnerId });
      if (route === 'POST tutor/sessions') {
        const service = await getCompanionService();
        const defaults = !input.sessionKind || input.sessionKind === 'lesson_bound' ? { mode: 'planned', inputKind: 'web_player' } : {};
        const { alignment, sessionKind, workId, atomId, interactionPolicy } = await service.align({ ...defaults, ...input }, learnerId);
        return reply({ sessionId: alignment.sessionId, sessionKind, workId, atomId, alignment, interactionPolicy });
      }
      if (route === 'POST tutor/followup-attempt') {
        if (!Value.Check(Type.Intersect([quiz, Type.Object({ sessionId: optional, atomId: optional, submittedAt: optional })]), input)) throw requestError('Invalid quiz attempt');
        const recorded = await (await getCompanionService()).recordTutorFollowupAttempt({ ...input, learnerId });
        return reply({ recorded, evidenceSource: 'tutor_followup' });
      }

      const graph = getGraph();
      if (!graph) throw requestError('Knowledge graph unavailable', 503);
      if (route === 'GET home') {
        const learner = state.getLearnerProfile(learnerId);
        if (!learner) throw requestError('Member not found', 404);
        const subjects = await Promise.all(learner.enabledSubjects.map(async subjectId => {
          const view = await subjectView(graph, state, learnerId, subjectId);
          const { subjectProfile, activeMaterials, focusMaterial, reviewSummary, ungradedWorksheetCount } = await view.home();
          return { subjectId, label: subjectProfile.label, activeMaterialCount: activeMaterials.length, focusMaterial,
            pendingReviewCount: reviewSummary.dueCount, ungradedWorksheetCount, stagePluginId: subjectProfile.stagePluginId };
        }));
        return reply({ learner, subjects });
      }
      if (route === 'GET advisor/proposal' || route === 'POST advisor/apply') {
        const ctx = { graph, evidence: state, learnerId, subjectId: required(input.subjectId, 'subjectId'),
          sessionId: required(input.sessionId, 'sessionId') };
        if (req.method === 'POST') {
          const versions = input.expectedBaseVersions;
          if (versions !== undefined && !Value.Check(Type.Record(Type.String(), Type.Integer()), versions))
            throw requestError('Invalid versions');
          return reply({ playlists: await applyAdvisorPlaylistProposal({ ...ctx, expectedBaseVersions: versions }) });
        }
        const proposal = managedDraft(state, ctx);
        if (!proposal?.playlistOps.length) throw requestError('Proposal not found', 404);
        return reply({ sessionId: ctx.sessionId, preview: (await previewPlaylists(ctx, proposal)).preview });
      }
      const workRoute = route.match(/^GET works\/([^/]+)$/);
      if (workRoute) return reply(await workView(graph, state, learnerId, decode(workRoute[1]), readerPacksDir));
      const reader = route.match(/^(GET readers\/([^/]+)|POST readers\/([^/]+)\/word-lookup)$/);
      if (reader) {
        const workId = decode(reader[2] ?? reader[3]);
        const detail = await graph.getWorkDetail(workId);
        if (!detail) throw requestError('Work not found', 404);
        if (req.method === 'POST') {
          const surfaceText = required(input.surfaceText, 'surfaceText').trim();
          const match = detail.appearances.find(a => a.surfaceForm?.toLowerCase() === surfaceText.toLowerCase());
          const conceptId = isText(input.conceptId) ? await graph.resolveConceptId(input.conceptId) ?? undefined : match?.conceptId ??
            (await graph.searchConcepts({ text: surfaceText, limit: 8 })).find(c =>
              (c.displayText ?? c.prototype).toLowerCase() === surfaceText.toLowerCase())?.conceptId;
          const fields = Type.Partial(Type.Object({ pageNumber: Type.Integer({ minimum: 0 }), tokenIndex: Type.Integer({ minimum: 0 }),
            explicitStuck: Type.Boolean(), revokeStuck: Type.Boolean() }));
          if (!Value.Check(fields, input)) throw requestError('Invalid lookup');
          const { explicitStuck, revokeStuck } = input;
          const lookup = state.recordWordLookup({ learnerId, workId, surfaceText, conceptId, explicitStuck, revokeStuck,
            ...(input.pageNumber !== undefined && { pageNumber: input.pageNumber }),
            ...(input.tokenIndex !== undefined && { tokenIndex: input.tokenIndex }) });
          return reply({ ...lookup, ...lookup.conceptId && await conceptLabel(graph, lookup.conceptId) });
        }
        const pack: StructuredReaderPack = JSON.parse(await readFile(readerFile(readerPacksDir, workId + '.json'), 'utf8'));
        const pages = pack.pages.map(p => ({ ...p, imageRelPath: p.imageRelPath && prefix + p.imageRelPath.split('/').map(encodeURIComponent).join('/') }));
        const audio = pack.audioAssetId && await graph.getResourceAsset(pack.audioAssetId);
        const preferences = { autoPlayAudio: false, showChineseGloss: false, ...state.getMaterialPlaylist(learnerId, pack.seriesId)?.preferences };
        const wordLookups = state.listWordLookups(learnerId, { workId });
        return reply({ pack: { ...pack, pages, audioUrl: audio ? assetUrl(audio.assetId) : undefined }, preferences, wordLookups,
          stuckMarks: wordLookups.filter(l => l.signalLevel === 'explicit_stuck'),
          quizItems: detail.atoms.filter(a => ['reader_quiz_item', 'objective_item', 'controlled_adaptation'].includes(a.atomType)) });
      }
      if (route === 'POST items/complete' || route === 'POST offline/external-completed') {
        const workId = required(input.workId, 'workId');
        if (route === 'POST items/complete') {
          if (!Value.Check(Type.Object({ seriesId: optional, subjectId: optional, quizResults: Type.Optional(Type.Array(quiz)), skippedQuiz: flag, atomId: optional,
            explicitStuckConceptIds: Type.Optional(ids), completedAt: optional }), input)) throw requestError('Invalid completion');
          const result = await (await getCompanionService()).evaluateSingleItemCompletion({ ...input, learnerId, workId });
          return reply({ ...result, nextItem: result.nextItem ?? null });
        }
        const detail = await graph.getWorkDetail(workId);
        if (!detail) throw requestError('Work not found', 404);
        const atomIds = input.atomIds ?? detail.atoms.map(a => a.atomId);
        if (!isTextList(atomIds) || !atomIds.length || atomIds.some(id => !detail.atoms.some(a => a.atomId === id)))
          throw requestError('Invalid atomIds');
        state.recordExternalCompletion(learnerId, detail.work, atomIds, isText(input.note) ? input.note : undefined);
        return reply({ workId, atomIds, status: 'external_completed' });
      }

      const sheetRoute = route.match(/^(GET worksheets\/([^/]+)|POST worksheets\/([^/]+)\/grade)$/);
      if (sheetRoute) {
        const sheet = await graph.getWorksheet(decode(sheetRoute[2] ?? sheetRoute[3]));
        if (!sheet) throw requestError('Worksheet not found', 404);
        if (req.method === 'GET') {
          const labels = await Promise.all(sheet.conceptIds.map(id => conceptLabel(graph, id)));
          return reply({ ...worksheetView(sheet, state, learnerId), items: sheet.items.map(item =>
            ({ ...item, concepts: labels.filter(c => item.conceptIds.includes(c.conceptId)) })) });
        }
        return reply(gradeWorksheet(state, learnerId, sheet, input));
      }

      const subject = route.match(/^(\w+) subjects\/([^/]+)\/(.+)$/);
      if (!subject) throw requestError('Route not found', 404);
      const subjectId = decode(subject[2]);
      const action = subject[1] + ' ' + subject[3];
      const view = await subjectView(graph, state, learnerId, subjectId);
      if (action === 'GET home') return reply(await view.home());
      if (action === 'GET playlists') {
        const cards = view.cards().filter(c => (!input.track || c.genre === input.track) && (!input.status || c.status === input.status));
        const group = (status: string) => cards.filter(c => c.status === status);
        return reply({ subjectProfile: view.subjectProfile, active: group('active'), paused: group('paused'), available: group('available') });
      }
      const edit = action.match(/^(GET|PATCH|POST) playlists\/([^/]+)(\/extend)?$/);
      if (edit && (edit[1] === 'POST') === Boolean(edit[3])) {
        return reply(await playlistRoute(state, graph, view, learnerId, subjectId, decode(edit[2]), edit[1], input));
      }
      if (action === 'GET review/batch') {
        const minutes = Number(input.minutes ?? 10);
        if (!Number.isFinite(minutes) || minutes <= 0) throw requestError('Invalid minutes');
        return reply(await view.batch(minutes));
      }
      if (action === 'POST review/submit' || action === 'POST mastery/human-pass') {
        const conceptId = required(input.conceptId, 'conceptId');
        const skill = required(input.skillDimension, 'skillDimension');
        if (!view.sources.has(conceptId)) throw requestError('Concept not found in subject', 404);
        if (action === 'POST review/submit') return reply(await submit(state, learnerId, conceptId, skill, input));
        if (input.action === 'revoke') return reply({ mastery: state.revokeHumanPass(learnerId, conceptId, skill) });
        if (input.action !== undefined && input.action !== 'confirm') throw requestError('Invalid action');
        return reply({ mastery: state.confirmHumanPass(learnerId, conceptId, skill, { confirmedAt: timestamp,
          confirmedBy: isText(input.confirmedBy) ? input.confirmedBy : learnerId, note: isText(input.note) ? input.note : undefined }) });
      }
      if (action === 'GET worksheets') {
        const sheets = await view.worksheets(isText(input.workId) ? input.workId : undefined);
        return reply({ worksheets: sheets.filter(s => !input.status || s.status === input.status) });
      }
      if (action === 'GET analytics') return reply(await view.analytics(String(input.window ?? '7d')));
      const drill = action.match(/^GET concepts\/([^/]+)\/tristate$/);
      if (drill) return reply(await view.tristate(decode(drill[1])));
      if (action === 'POST analytics/generate-targeted-practice') {
        if (!isTextList(input.conceptIds) || !input.conceptIds.length) throw requestError('Invalid conceptIds');
        return reply(await view.practice(practiceBanksDir, input.conceptIds, isText(input.title) ? input.title : undefined,
          isText(input.skillDimension) ? input.skillDimension : undefined));
      }
      throw requestError('Route not found', 404);
    } catch (error) {
      if (error instanceof LocalDataError) return reply({ error: error.message },
        error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400);
      throw error;
    }
  };
}
