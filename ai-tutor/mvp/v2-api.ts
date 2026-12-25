import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  DEFAULT_SUBJECT_PROFILES, getSubjectProfile, MaterialLifecycleStatusSchema, MaterialPreferenceSchema,
  AtlasMarksUpsertRequestSchema, AtlasQuizRequestSchema, AtlasResetRequestSchema,
  SourceAnchorSchema, ExerciseSetItemOutcomeSchema, PhotoGradeItemDraftSchema, ErrorKindSchema,
  type StructuredReaderPack, type ExerciseSetItemOutcome,
} from '@education-software/contracts';
import { pending, type PlaylistMutation } from '../src/local-data/v22-helpers.js';
import { LocalDataError, type LearnerStateStore, type MemoryDeckItem } from '../src/local-data/index.js';
import { evaluateAsrSpeech, evaluateAiOralRetell } from './speech-eval-service.js';
import { analyzePaperPhotos, confirmPaperPhotoGrade } from './paper-grading-service.js';
import { explainPhrase, phraseInput, readerContext } from './reader-coach-service.js';
import { previewPlaylists } from './advisor-playlists.js';
import { listDebugTraces } from './companion-control-plane.js';
import type { createCompanionService } from './companion-service.js';
import { fileContentType, resolveLocalFile, serveLibraryMedia } from './course-library/http.js';
import { type createKnowledgeApi, isText, isTextList, requestError } from './knowledge-api.js';
import { deckKey, resolveDeckEntry } from './memory-deck-service.js';
import { createLearningView, unique } from './learning-view.js';
import type { createOfflineCheckinApi } from './offline-checkin-api.js';
import type { createPipelineApi } from './pipeline-api.js';
import { applyAdvisorPlaylistProposal, managedDraft } from './planner-mcp.js';
import { conceptLabel, subjectView } from './v2-analytics.js';
import { getStageCatalog, searchCurriculum } from './curriculum-catalog-service.js';
import { assetUrl, matchingAsset } from './workspace-api.js';
import { atlasSession, knowledgeAtlas, submitAtlasQuiz } from './knowledge-atlas-service.js';

type Body = Record<string, unknown>;
type Dependencies = Pick<Parameters<typeof createKnowledgeApi>[0], 'send' | 'getStore' | 'practiceBanksDir'> & {
  transcribe(audio: Buffer, mimeType: string): Promise<string>;
  getGraph(): SqliteKnowledgeGraphClient | undefined;
  jsonBody(req: IncomingMessage, maxBytes?: number): Promise<Body>;
  readerPacksDir: string;
  contentRoot?: string;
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
const deckSource = Type.Optional(Type.Union([Type.Literal('manual'), Type.Literal('graph_add'),
  Type.Literal('reader_add'), Type.Literal('reader_stuck'), Type.Literal('offline_checkin')]));
const deckMeaning = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const deckAdd = Type.Object({ surfaceText: id, conceptId: optional, workId: optional,
  sentence: Type.Optional(Type.String()), meaningBrief: deckMeaning, source: deckSource });
const deckBatch = Type.Object({ words: Type.Array(id, { minItems: 1 }), workId: optional, source: deckSource });
const deckReview = Type.Object({ rating: Type.Union([Type.Literal('known'), Type.Literal('fuzzy'), Type.Literal('unknown')]),
  reviewedAt: optional });
const deckStatus = Type.Union([Type.Literal('learning'), Type.Literal('mastered')]);
const deckPatch = Type.Object({ status: Type.Optional(deckStatus), meaningBrief: deckMeaning });
const deckFilters = Type.Partial(Type.Object({ status: Type.Union([deckStatus, Type.Literal('new')]), q: Type.String(),
  dueOnly: Type.String({ pattern: '^(true|false|1|0)$' }) }));
const quiz = Type.Object({
  questionId: id, conceptIds: Type.Array(id), skillDimension: id, isCorrect: Type.Boolean(),
  assisted: flag, attemptId: optional, interactionFormId: optional, verificationAspect: optional,
  sourceAnchor: Type.Optional(SourceAnchorSchema),
});
const queueItems = Type.Array(Type.Object({ workId: id, atomId: optional }, { additionalProperties: false }), { uniqueItems: true });
const speechSchema = Type.Object({ itemKey: id, transcript: optional, audioBase64: optional, mimeType: optional });
const onlineSchema = Type.Object({
  outcomes: Type.Array(Type.Object({ ...Type.Partial(ExerciseSetItemOutcomeSchema).properties,
    itemKey: id, isCorrect: Type.Boolean(), submittedAt: optional }, { additionalProperties: false }), { minItems: 1 }),
  markCompleted: flag,
});
const confirmSchema = Type.Object({
  items: Type.Array(Type.Object({ ...PhotoGradeItemDraftSchema.properties, errorKind: Type.Optional(ErrorKindSchema) }), { minItems: 1 }),
  photoRefs: Type.Optional(ids), submittedAt: optional,
});
const patchSchema = Type.Partial(Type.Object({
  addItems: queueItems, removeItems: queueItems, reorderItems: queueItems,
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

async function playlistRoute(state: LearnerStateStore, graph: SqliteKnowledgeGraphClient,
  view: Awaited<ReturnType<typeof subjectView>>, learnerId: string, subjectId: string, seriesId: string, method: string, input: Body) {
  const series = view.series.find(s => s.seriesId === seriesId);
  const works = view.catalog.get(seriesId);
  if (!series || !works) throw requestError('Series not found', 404);
  const current = state.getMaterialPlaylist(learnerId, seriesId);
  const catalogLessons = view.catalogLessons(seriesId, current);
  if (method === 'GET') return { series, catalogLessons, playlist: current ?? { learnerId, subjectId, seriesId,
    status: view.cards().find(c => c.seriesId === seriesId)?.status, items: [], version: 0, preferences: {} },
    catalogWorks: works.map(w => ({ ...w, status: view.completed.get(w.workId)?.status ??
      current?.items.find(i => i.workId === w.workId)?.status ?? 'pending' })), extensionSuggestion: view.extension(seriesId) };
  if (!Value.Check(patchSchema, input)) throw requestError('Invalid playlist changes');
  const { nextPriority, expectedVersion, jumpToWorkId, jumpToAtomId } = input;
  if (nextPriority?.setAt && !Number.isFinite(Date.parse(nextPriority.setAt))) throw requestError('Invalid priority date');
  const extend = method === 'extend' && !input.addItems && !input.removeItems && !input.reorderItems &&
    !input.addWorkIds && !input.removeWorkIds && !input.reorderWorkIds;
  const suggestion = extend && !input.workIds ? view.extension(seriesId, input.batchSize) : null;
  let addWorkIds = suggestion?.suggestedWorkIds ?? input.workIds ?? input.addWorkIds;
  let addItems = suggestion?.suggestedItems ?? input.addItems;
  if (extend && !addWorkIds?.length && !addItems?.length) {
    state.checkPlaylistVersion(current?.version ?? 0, expectedVersion);
    throw requestError('No extension available');
  }
  const hasExplicitItemMutation = !!(addItems || addWorkIds || input.removeItems || input.removeWorkIds || input.reorderItems || input.reorderWorkIds);
  if (current && input.status === 'active' && !hasExplicitItemMutation && !current.items.some(pending)) {
    const items = view.defaultItems(seriesId);
    if (items.length) {
      if (catalogLessons.length) addItems = items;
      else addWorkIds = items.map(i => i.workId);
    }
  }
  const added = [...addItems ?? [], ...addWorkIds?.map(workId => ({ workId, atomId: undefined })) ?? []];
  for (const { workId, atomId } of added) {
    if (atomId ? !catalogLessons.some(l => l.workId === workId && l.atomId === atomId) : !works.some(w => w.workId === workId))
      throw requestError('Unknown catalog item');
  }
  if (jumpToAtomId && (!jumpToWorkId || !(await graph.getWorkDetail(jumpToWorkId))?.atoms.some(a => a.atomId === jumpToAtomId)))
    throw requestError('Invalid cursor');
  const defaults = new Map<string, PlaylistMutation>();
  function seed(id: string) {
    const lessons = view.catalogLessons(id, null);
    const items = view.defaultItems(id, lessons);
    defaults.set(id, lessons.length ? { addItems: items } : { addWorkIds: items.map(i => i.workId) });
  }
  if (!state.listMaterialPlaylists(learnerId, { subjectId }).length) {
    for (const card of view.cards()) if (card.status === 'active' && card.seriesId !== seriesId) seed(card.seriesId);
  }
  if (!current && !addItems && !addWorkIds && input.status !== 'paused') seed(seriesId);
  const playlist = state.mutateMaterialPlaylist(learnerId, subjectId, seriesId,
    { ...input, addWorkIds, addItems, nextPriority: nextPriority && { note: nextPriority.note, setAt: nextPriority.setAt ?? now(), expiresAfterSingleSession: true } }, defaults);
  return { playlist, catalogLessons: view.catalogLessons(seriesId, playlist), extensionSuggestion: view.extension(seriesId) };
}

const quizTypes = new Set(['reader_quiz_item', 'objective_item', 'controlled_adaptation', 'golden_audio_clip']);
const preparedUrl = (path?: string) => path && '/api/companion/prepared-media/' +
  path.replace(/^prepared-media\//, '').split('/').map(encodeURIComponent).join('/');

async function conceptLabels(graph: SqliteKnowledgeGraphClient, ids: string[]): Promise<Record<string, string>> {
  const entries = await Promise.all([...new Set(ids)].map(async id => {
    const { displayText, meaningBrief } = await conceptLabel(graph, id);
    const label = [displayText, meaningBrief].filter(text => text && !/\b[\w-]+:[\w-]+:/.test(text) && (text !== id || !id.includes(':')));
    return [id, [...new Set(label)].join(' · ')] as const;
  }));
  return Object.fromEntries(entries.filter(([, label]) => label));
}

async function workView(graph: SqliteKnowledgeGraphClient, state: LearnerStateStore, learnerId: string,
  workId: string, hasReaderPack: (workId: string, seriesId: string) => boolean, primaryAtomId?: string) {
  const detail = await graph.getWorkDetail(workId);
  if (!detail) throw requestError('Work not found', 404);
  const { work, atoms, appearances } = detail;
  const view = createLearningView(graph);
  const series = (await view.listSeries()).find(s => s.seriesId === work.seriesId);
  const mediaItems = await Promise.all(atoms.filter(a => primaryAtomId ? a.atomId === primaryAtomId : !quizTypes.has(a.atomType) && a.atomType !== 'paper_or_oral_item')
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
  const scenes = new Map(atoms.filter(a => a.atomType === 'golden_audio_clip')
    .map(a => [a.preparedMediaSlices?.[0]?.keyframeRelPath, a.sceneSummary ?? a.sourceAnchor.quote]));
  const quizItems = primaryAtomId ? [] : atoms.filter(a => quizTypes.has(a.atomType)).map(atom => {
    const draft = atom.preparedAdaptationDraft;
    const { prompt, passage, options, correctOptionIds, interactionFormId, sourceAnchor } = draft ?? atom;
    const slice = atom.preparedMediaSlices?.[0];
    const rows = appearances.filter(a => a.atomId === atom.atomId);
    const skills = [...new Set(rows.flatMap(a => a.targetSkills ?? []))];
    return { atomId: atom.atomId, atomType: atom.atomType, prompt, passage, correctOptionIds, interactionFormId,
      sceneSummary: atom.sceneSummary, listeningFocusNote: atom.listeningFocusNote, answerKey: atom.answerKey,
      explanation: [...new Set([atom.listeningFocusNote, atom.sceneSummary, sourceAnchor.quote].filter(Boolean))].join(' · '),
      options: options?.map(({ optionId, text, audioRelPath, imageRelPath }) =>
        ({ optionId, text, sceneSummary: imageRelPath && scenes.get(imageRelPath),
          audioUrl: preparedUrl(audioRelPath), imageUrl: preparedUrl(imageRelPath) })),
      conceptIds: [...new Set(rows.map(a => a.conceptId))],
      skillDimensionIds: atom.skillDimensionIds?.length ? atom.skillDimensionIds : skills.length ? skills : work.skillDimensionIds,
      verificationAspect: atom.atomType === 'reader_quiz_item' ? 'comprehension' : undefined, sourceAnchor,
      audioUrl: preparedUrl(draft?.audioRelPath ?? slice?.audioRelPath),
      imageUrl: preparedUrl(draft?.imageRelPath ?? slice?.keyframeRelPath) };
  });
  const ids = primaryAtomId ? [] : [...new Set(appearances.map(a => a.conceptId))].slice(0, 60);
  return { work, series, hasReaderPack: hasReaderPack(workId, work.seriesId),
    preferences: state.getMaterialPlaylist(learnerId, work.seriesId)?.preferences ?? {}, mediaItems, quizItems,
    concepts: await Promise.all(ids.map(id => conceptLabel(graph, id))) };
}

export function createV2Api({ getGraph, getStore, getCompanionService, jsonBody, send, pipelineApi, offlineCheckinApi,
  advisorChat, speak, transcribe, practiceBanksDir, readerPacksDir, contentRoot }: Dependencies) {
  const prefix = '/api/v2/reader-packs/';
  function resolveReaderPackFile(workId: string, seriesId?: string) {
    const name = workId + '.json';
    const flat = resolveLocalFile(readerPacksDir, name);
    if (flat === null) throw requestError('Forbidden path', 403);
    if (flat) return { file: flat, urlPrefix: prefix };
    if (!contentRoot) return;
    const root = join(contentRoot, 'series');
    if (!existsSync(root)) return;
    for (const key of seriesId ? [seriesId.replace(/^series:/, '')] : readdirSync(root)) {
      const file = resolveLocalFile(contentRoot, `series/${key}/reader-packs/${name}`);
      if (file) return { file, urlPrefix: prefix + 'series/' + key + '/' };
    }
  }
  const hasReaderPack = (workId: string, seriesId: string) => !!resolveReaderPackFile(workId, seriesId);
  function resolveReaderStaticFile(relative: string) {
    const match = relative.match(/^series\/([\w-]+)\/(.+)$/);
    if (!match) return readerFile(readerPacksDir, relative);
    if (!contentRoot) throw requestError('Reader file not found', 404);
    return readerFile(join(contentRoot, 'series', match[1], 'reader-packs'), match[2]);
  }
  const llm = () => pipelineApi.providers().llm.ready ? pipelineApi.getLlm() : undefined;
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const reply = (data: unknown, status = 200) => send(res, status, data);
    try {
      if (req.headers.origin && req.headers.origin !== url.origin) throw requestError('Forbidden origin', 403);
      const { pathname, searchParams } = url;
      const raw = req.url!.split('?')[0];
      const read = req.method === 'GET' || req.method === 'HEAD';
      if (read && raw.startsWith(prefix)) {
        const file = resolveReaderStaticFile(decode(raw.slice(prefix.length)));
        return await serveLibraryMedia(req, res, file, { 'Content-Type': fileContentType(file), 'Cache-Control': 'private, max-age=86400' });
      }
      if (req.method === 'GET' && pathname === '/api/v2/catalog') {
        const file = contentRoot && resolveLocalFile(contentRoot, 'catalog.json');
        if (!file) throw requestError('Catalog not found', 404);
        return reply(JSON.parse(await readFile(file, 'utf8')));
      }
      const cover = pathname.match(/^\/api\/v2\/content\/(series\/[\w-]+\/cover\.webp)$/);
      if (read && cover) {
        const file = contentRoot && resolveLocalFile(contentRoot, cover[1]);
        if (!file) throw requestError('Cover not found', 404);
        return await serveLibraryMedia(req, res, file, { 'Cache-Control': 'public, max-age=86400' });
      }
      const route = req.method + ' ' + pathname.slice('/api/v2/'.length);
      if (route === 'POST offline/paper-checkin') return await offlineCheckinApi(req, res, url);
      const input: Body = req.method === 'GET' ? Object.fromEntries(searchParams) : await jsonBody(req,
        /^POST exercise-sets\/[^/]+\/photo-grade\/analyze$/.test(route) ? 20 * 1024 * 1024 : route === 'POST tutor/sessions' ? 6 * 1024 * 1024 : undefined);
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
        if (!Value.Check(Type.Intersect([quiz, Type.Object({ conceptIds: Type.Array(id, { minItems: 1 }),
          sessionId: optional, atomId: optional, submittedAt: optional })]), input)) throw requestError('Invalid quiz attempt');
        const recorded = await (await getCompanionService()).recordTutorFollowupAttempt({ ...input, learnerId });
        return reply({ recorded, evidenceSource: 'tutor_followup' });
      }

      const graph = getGraph();
      if (!graph) throw requestError('Knowledge graph unavailable', 503);
      if (route === 'GET curriculum/stage-catalog') {
        const subjectId = input.subjectId === undefined ? 'english' : required(input.subjectId, 'subjectId');
        const rawStage = input.stageGroup ?? input.stage;
        const stageGroup = rawStage === undefined ? undefined : required(rawStage, 'stageGroup');
        const applyModalityShift = input.applyModalityShift !== 'false' && input.applyModalityShift !== '0';
        const includeNext = input.includeNext === 'true' || input.includeNext === '1';
        const localOnly = input.localOnly === 'true' || input.localOnly === '1';
        return reply(await getStageCatalog({
          graph, state, learnerId, subjectId, stageGroup, applyModalityShift, includeNext, localOnly,
        }));
      }
      if (route === 'GET curriculum/search') {
        const subjectId = input.subjectId === undefined ? 'english' : required(input.subjectId, 'subjectId');
        const q = typeof input.q === 'string' ? input.q : '';
        const applyModalityShift = input.applyModalityShift !== 'false' && input.applyModalityShift !== '0';
        return reply(await searchCurriculum({ graph, subjectId, q, applyModalityShift }));
      }
      if (route === 'GET home') {
        const learner = state.getLearnerProfile(learnerId);
        if (!learner) throw requestError('Member not found', 404);
        const subjects = await Promise.all(learner.enabledSubjects.map(async subjectId => {
          const view = await subjectView(graph, state, learnerId, subjectId);
          const { subjectProfile, activeMaterials, focusMaterial, reviewSummary, memoryDeck, completedPaperCount, availablePaperCount } = await view.home();
          return { subjectId, label: subjectProfile.label, activeMaterialCount: activeMaterials.length, focusMaterial,
            memoryDeck, pendingReviewCount: reviewSummary.dueCount, pendingSpotCheckCount: reviewSummary.spotCheckCount,
            completedPaperCount, availablePaperCount, stagePluginId: subjectProfile.stagePluginId };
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
      if (workRoute) return reply(await workView(graph, state, learnerId, decode(workRoute[1]), hasReaderPack));
      const reader = route.match(/^(GET readers\/([^/]+)|POST readers\/([^/]+)\/(word-lookup|explain-phrase))$/);
      if (reader) {
        const workId = decode(reader[2] ?? reader[3]);
        const detail = await graph.getWorkDetail(workId);
        if (!detail) throw requestError('Work not found', 404);
        const location = resolveReaderPackFile(workId, detail.work.seriesId);
        const pack: StructuredReaderPack | undefined = location ? JSON.parse(await readFile(location.file, 'utf8')) : undefined;
        if (reader[4] === 'explain-phrase') {
          if (!Value.Check(phraseInput, input)) throw requestError('Invalid phrase');
          return reply(await explainPhrase(input, pack, llm()));
        }
        const subjectId = (await createLearningView(graph).listSeries()).find(s => s.seriesId === detail.work.seriesId)!.subjectId;
        if (reader[4] === 'word-lookup') {
          const surfaceText = required(input.surfaceText, 'surfaceText').trim().replace(/\s+/g, ' ');
          const fields = Type.Partial(Type.Object({ pageNumber: Type.Integer({ minimum: 0 }), tokenIndex: Type.Integer({ minimum: 0 }),
            explicitStuck: Type.Boolean(), revokeStuck: Type.Boolean(), sentenceText: Type.String(), conceptId: id }));
          if (!Value.Check(fields, input)) throw requestError('Invalid lookup');
          const { explicitStuck, revokeStuck, sentenceText } = input;
          const { meaningBrief, relatedPhrases } = readerContext(pack, surfaceText, input.pageNumber);
          const entry = await resolveDeckEntry({ graph, subjectId, workId, surfaceText, conceptId: input.conceptId,
            sentence: sentenceText, meaningBrief, source: 'reader_stuck', llm: explicitStuck ? llm() : undefined });
          const { conceptId } = entry;
          const lookup = state.recordWordLookup({ learnerId, workId, surfaceText, conceptId, explicitStuck, revokeStuck,
            ...(input.pageNumber !== undefined && { pageNumber: input.pageNumber }),
            ...(input.tokenIndex !== undefined && { tokenIndex: input.tokenIndex }) });
          const label = lookup.conceptId ? await conceptLabel(graph, lookup.conceptId) : undefined;
          let deck = explicitStuck && !revokeStuck ? state.upsertMemoryDeckItem({ learnerId, ...entry }).item
            : state.getMemoryDeckItem(learnerId, subjectId, entry.canonicalKey);
          // A saved model-supplied lemma may differ from the offline lookup key.
          if (!deck && !conceptId) {
            const text = deckKey(surfaceText);
            deck = state.listMemoryDeckItems(learnerId, { subjectId, q: text })
              .find(item => item.forms.some(f => deckKey(f.surface) === text)) ?? null;
          }
          return reply({ ...lookup, ...label, meaningBrief: entry.meaningBrief ?? label?.meaningBrief ?? deck?.meaningBrief, relatedPhrases,
            inMemoryDeck: !!deck, deckCanonicalKey: deck?.canonicalKey, deckHeadword: deck?.headword });
        }
        if (!pack || !location) throw requestError('Reader file not found', 404);
        const pages = pack.pages.map(p => ({ ...p, imageRelPath: p.imageRelPath && location.urlPrefix + p.imageRelPath.split('/').map(encodeURIComponent).join('/') }));
        const audio = pack.audioAssetId && await graph.getResourceAsset(pack.audioAssetId);
        const audioUrl = audio ? assetUrl(audio.assetId)
          : pack.audioRelPath?.startsWith('prepared-media/') ? preparedUrl(pack.audioRelPath) : undefined;
        const preferences = { autoPlayAudio: false, showChineseGloss: false, ...state.getMaterialPlaylist(learnerId, pack.seriesId)?.preferences };
        const wordLookups = state.listWordLookups(learnerId, { workId });
        const deckKeys = unique(state.listMemoryDeckItems(learnerId, { subjectId })
          .flatMap(item => [item.canonicalKey, ...item.forms.map(form => deckKey(form.surface))]));
        return reply({ deckKeys, pack: { ...pack, pages, audioUrl }, preferences, wordLookups,
          stuckMarks: wordLookups.filter(l => l.signalLevel === 'explicit_stuck'),
          quizItems: detail.atoms.filter(a => ['reader_quiz_item', 'objective_item', 'controlled_adaptation'].includes(a.atomType)) });
      }
      const external = route.match(/^POST works\/([^/]+)\/external-completion$/);
      if (external || route === 'POST items/complete' || route === 'POST offline/external-completed') {
        const workId = external ? decode(external[1]) : required(input.workId, 'workId');
        if (route === 'POST items/complete') {
          if (!Value.Check(Type.Object({ seriesId: optional, subjectId: optional, quizResults: Type.Optional(Type.Array(quiz)), skippedQuiz: flag, atomId: optional,
            explicitStuckConceptIds: Type.Optional(ids), completedAt: optional }), input)) throw requestError('Invalid completion');
          const result = await (await getCompanionService()).evaluateSingleItemCompletion({ ...input, learnerId, workId });
          const related = [...(input.quizResults ?? []).flatMap(q => q.conceptIds), ...(input.explicitStuckConceptIds ?? [])];
          return reply({ ...result, conceptLabels: await conceptLabels(graph, related), nextItem: result.nextItem ?? null });
        }
        const detail = await graph.getWorkDetail(workId);
        if (!detail) throw requestError('Work not found', 404);
        const atomIds = input.atomIds ?? detail.atoms.map(a => a.atomId);
        if (!isTextList(atomIds) || !atomIds.length || atomIds.some(id => !detail.atoms.some(a => a.atomId === id)))
          throw requestError('Invalid atomIds');
        if (input.completed === false) {
          state.clearExternalCompletion(learnerId, detail.work, atomIds, Boolean(input.resetCompleted));
          return reply({ workId, atomIds, status: 'not_started' });
        }
        state.recordExternalCompletion(learnerId, detail.work, atomIds, isText(input.note) ? input.note : undefined);
        return reply({ workId, atomIds, status: 'external_completed' });
      }

      const lessonRoute = route.match(/^GET lessons\/([^/]+)$/);
      if (lessonRoute) {
        const lessonId = decode(lessonRoute[1]);
        const lesson = (await graph.listLessons()).find(l => l.lessonId === lessonId);
        if (!lesson) throw requestError('Lesson not found', 404);
        const { work, series, mediaItems, hasReaderPack: available, preferences } = await workView(graph, state, learnerId, lesson.workId, hasReaderPack, lesson.primaryAtomId);
        const practice = lesson.practiceSetId && await graph.getExerciseSet(lesson.practiceSetId);
        return reply({ lesson, work, series, hasReaderPack: available, preferences,
          mediaItem: mediaItems.find(m => m.atomId === lesson.primaryAtomId),
          practiceSet: practice ? { setId: practice.setId, title: practice.title, itemCount: practice.itemCount,
            modalityCounts: practice.modalityCounts, completed: state.hasCompletedSectionPractice(learnerId, lesson.sectionGroupId) } : null,
          concepts: await Promise.all(lesson.conceptIds.map(id => conceptLabel(graph, id))) });
      }
      const exercise = route.match(/^(GET|POST) exercise-sets\/([^/]+)(?:\/(evaluate-speech|submit-online|photo-grade\/(?:analyze|confirm)))?$/);
      if (exercise && (exercise[1] === 'POST') === !!exercise[3]) {
        const setId = decode(exercise[2]);
        const session = setId.startsWith('atlas-quiz:') ? atlasSession(learnerId, setId) : undefined;
        const set = session ? session.set : await graph.getExerciseSet(setId);
        if (!set) throw requestError('Exercise set not found', 404);
        const action = exercise[3];
        const labels = () => conceptLabels(graph, [...set.conceptIds, ...set.sections.flatMap(s => s.items.flatMap(i => i.conceptIds))]);
        if (!action) {
          const audio = (i: { audioAssetId?: string; audioRelPath?: string }) => i.audioAssetId ? assetUrl(i.audioAssetId) : preparedUrl(i.audioRelPath);
          const sections = set.sections.map(s => ({ ...s, audioUrl: audio(s), items: s.items.map(i => ({
            explanation: i.sourceAnchor.quote, ...i, imageUrl: preparedUrl(i.imageRelPath), audioUrl: audio(i),
            options: i.options?.map(o => ({ ...o, imageUrl: preparedUrl(o.imageRelPath), audioUrl: preparedUrl(o.audioRelPath) })),
          })) }));
          return reply({ conceptLabels: await labels(), set: { ...set, sections, printableUrl: set.printableAssetId && assetUrl(set.printableAssetId) },
            attempt: session ? null : state.getExerciseSetAttempt(learnerId, set.setId) });
        }
        const items = new Map(set.sections.flatMap(s => s.items.map(i => [i.itemKey, i] as const)));
        if (action === 'evaluate-speech') {
          if (!Value.Check(speechSchema, input)) throw requestError('Invalid speech');
          const item = items.get(input.itemKey);
          if (item?.modality === 'asr_speech') return reply(await evaluateAsrSpeech(item, input, { transcribe }));
          if (item?.modality !== 'ai_oral_retell') throw requestError('Not a speech item');
          return reply(await evaluateAiOralRetell(item, input, { transcribe, model: llm() }));
        }
        if (session && action !== 'submit-online') throw requestError('Atlas quiz is online only');
        if (action === 'photo-grade/analyze') {
          const model = pipelineApi.providers().vision.ready ? pipelineApi.runtimeModel('vision') : llm();
          return reply(await analyzePaperPhotos(set, { photos: input.photos as string[] }, { model }));
        }
        if (action === 'photo-grade/confirm') {
          if (!Value.Check(confirmSchema, input) || input.submittedAt && !Number.isFinite(Date.parse(input.submittedAt)))
            throw requestError('Invalid grade');
          return reply(confirmPaperPhotoGrade(state, learnerId, set, input));
        }
        if (!Value.Check(onlineSchema, input)) throw requestError('Invalid outcomes');
        const updatedAt = now();
        const outcomes = input.outcomes.map((o): ExerciseSetItemOutcome => {
          const item = items.get(o.itemKey);
          if (!item || o.submittedAt && !Number.isFinite(Date.parse(o.submittedAt))) throw requestError('Invalid item or time');
          items.delete(o.itemKey);
          const source = item.modality === 'ai_oral_retell' ? 'ai_oral_evaluated' : item.modality === 'asr_speech' ? 'asr_speech'
            : item.modality === 'listening' ? 'online_listening' : 'online_objective';
          return { ...o, itemId: item.itemId, atomId: item.atomId, conceptIds: item.conceptIds,
            skillDimension: item.skillDimensionIds[0] ?? 'general', source, submittedAt: o.submittedAt ?? updatedAt };
        });
        const names = await labels();
        if (session) return reply({ ...submitAtlasQuiz(
          await knowledgeAtlas(graph, state, learnerId, set.subjectId, session.scopeKey, hasReaderPack), session, outcomes), conceptLabels: names });
        const attempt = state.recordExerciseSetAttempt({ learnerId, set, mode: 'online', outcomes, markCompleted: input.markCompleted, updatedAt });
        const difficult = outcomes.filter(o => !o.isCorrect || o.assisted);
        const aiInterventionNeeded = difficult.length > 0;
        const queue = state.getMaterialPlaylist(learnerId, set.seriesId);
        const next = set.setKind === 'lesson_practice' && queue?.status === 'active' && queue.cursorWorkId
          ? (await graph.listLessons({ workId: queue.cursorWorkId })).find(l => !queue.cursorAtomId || l.primaryAtomId === queue.cursorAtomId)
          : undefined;
        const nextItem = next && { workId: next.workId, atomId: next.primaryAtomId, lessonId: next.lessonId, title: next.title };
        return reply({ attempt, nextItem, conceptLabels: names, aiInterventionNeeded, outcome: aiInterventionNeeded ? 'needs_ai_coaching'
          : set.setKind === 'lesson_practice' ? 'passed_silently' : 'completed',
          coachingContext: aiInterventionNeeded ? { workId: set.workId, setId: set.setId,
            wrongQuestionIds: difficult.filter(o => !o.isCorrect).map(o => o.itemId),
            focusConceptIds: [...new Set(difficult.flatMap(o => o.conceptIds))] } : undefined });
      }

      const subject = route.match(/^(\w+) subjects\/([^/]+)\/(.+)$/);
      if (!subject) throw requestError('Route not found', 404);
      const subjectId = decode(subject[2]);
      const action = subject[1] + ' ' + subject[3];
      if (subject[3] === 'atlas' || subject[3].startsWith('atlas/')) {
        const load = (seriesId?: string) => knowledgeAtlas(graph, state, learnerId, subjectId, seriesId, hasReaderPack);
        if (action === 'PUT atlas/marks') {
          if (!Value.Check(AtlasMarksUpsertRequestSchema, input)) throw requestError('Invalid atlas marks');
          return reply((await load(input.seriesId ?? input.scopeKey)).upsertMarks(input));
        }
        if (action === 'POST atlas/reset') {
          if (!Value.Check(AtlasResetRequestSchema, input)) throw requestError('Invalid atlas reset');
          return reply((await load(input.seriesId)).reset(input));
        }
        if (action === 'POST atlas/quiz') {
          if (!Value.Check(AtlasQuizRequestSchema, input)) throw requestError('Invalid atlas quiz');
          return reply(await (await load(input.seriesId)).createAtlasQuiz(input));
        }
        const sources = action.match(/^GET atlas\/concepts\/([^/]+)\/sources$/);
        if (sources) {
          const seriesId = searchParams.get('seriesId');
          if (!seriesId) throw requestError('Missing seriesId');
          return reply((await load()).getConceptSources(decode(sources[1]), seriesId));
        }
        const atlas = await load(searchParams.get('seriesId') || 'all');
        if (action === 'GET atlas') return reply(atlas.overview());
        if (action === 'GET atlas/search') return reply(atlas.search(searchParams.get('q') ?? ''));
        const detail = action.match(/^GET atlas\/(modules|nodes)\/([^/]+)$/);
        if (!detail) throw requestError('Route not found', 404);
        const id = decode(detail[2]);
        if (detail[1] === 'modules') return reply(atlas.moduleDetail(id, searchParams.get('groupId') || undefined));
        const tier = searchParams.get('tier') ?? 'all';
        const page = Number(searchParams.get('page') ?? 1), pageSize = Number(searchParams.get('pageSize') ?? 30);
        if (tier !== 'core' && tier !== 'extension' && tier !== 'all'
          || !Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1)
          throw requestError('Invalid atlas pagination');
        return reply(await atlas.getNodeDetail(id, { tier, page, pageSize, q: searchParams.get('q') ?? undefined }));
      }
      if (subject[3] === 'deck' || subject[3].startsWith('deck/')) {
        const config = getSubjectProfile(subjectId)?.memoryDeck;
        if (!config?.enabled) throw requestError('Deck not found', 404);
        const summary = () => state.memoryDeckSummary(learnerId, subjectId);
        if (action === 'GET deck') {
          if (!Value.Check(deckFilters, input)) throw requestError('Invalid deck filters');
          const items = state.listMemoryDeckItems(learnerId, { subjectId, status: input.status, q: input.q,
            dueOnly: input.dueOnly === 'true' || input.dueOnly === '1' });
          return reply({ config, summary: summary(), items });
        }
        if (action === 'POST deck') {
          if (!Value.Check(deckAdd, input)) throw requestError('Invalid deck entry');
          const { surfaceText, conceptId, workId, sentence, meaningBrief, source = 'manual' } = input;
          const entry = await resolveDeckEntry({ graph, subjectId, surfaceText, conceptId, workId, sentence, meaningBrief, source, llm: llm() });
          const result = state.upsertMemoryDeckItem({ learnerId, ...entry });
          return reply({ ...result, summary: summary() }, result.created ? 201 : 200);
        }
        if (action === 'POST deck/batch') {
          if (!Value.Check(deckBatch, input)) throw requestError('Invalid deck batch');
          const { workId, source = 'offline_checkin' } = input;
          const items = new Map<string, MemoryDeckItem>();
          const model = llm();
          for (const surfaceText of input.words) {
            const entry = await resolveDeckEntry({ graph, subjectId, surfaceText, workId, source, llm: model });
            items.set(entry.canonicalKey, state.upsertMemoryDeckItem({ learnerId, ...entry }).item);
          }
          return reply({ items: [...items.values()], summary: summary() }, 201);
        }
        const review = action.match(/^POST deck\/([^/]+)\/review$/);
        if (review) {
          if (!Value.Check(deckReview, input) || (input.reviewedAt && !Number.isFinite(Date.parse(input.reviewedAt))))
            throw requestError('Invalid deck review');
          const { rating, reviewedAt = timestamp } = input;
          const item = state.reviewMemoryDeckItem(learnerId, subjectId, decode(review[1]), rating, reviewedAt);
          const unitKey = item.linkedConceptIds[0];
          if (unitKey && config.linkedSkillDimension) state.recordFlashcardReview({
            learnerId, unitKey, skillDimension: config.linkedSkillDimension, attemptId: randomUUID(), submittedAt: reviewedAt,
            evidenceSource: 'self_rating', isCorrect: rating === 'known',
          });
          return reply({ item, summary: summary() });
        }
        const edit = action.match(/^(PATCH|DELETE) deck\/([^/]+)$/);
        if (!edit) throw requestError('Deck route not found', 404);
        const canonicalKey = decode(edit[2]);
        if (edit[1] === 'DELETE') {
          if (!state.deleteMemoryDeckItem(learnerId, subjectId, canonicalKey)) throw requestError('Deck item not found', 404);
          return reply({ deleted: true, summary: summary() });
        }
        if (!Value.Check(deckPatch, input) || (input.status === undefined && input.meaningBrief === undefined))
          throw requestError('Invalid deck patch');
        return reply({ item: state.patchMemoryDeckItem(learnerId, subjectId, canonicalKey, input), summary: summary() });
      }
      const view = await subjectView(graph, state, learnerId, subjectId);
      if (action === 'GET home') return reply(await view.home());
      if (action === 'GET playlists') {
        const cards = view.cards().filter(c => (!input.track || c.genre === input.track) && (!input.status || c.status === input.status));
        const active = cards.filter(c => c.status === 'active' && !c.isArchivedCompleted);
        const completed = cards.filter(c => c.isArchivedCompleted);
        const library = cards.filter(c => !c.isArchivedCompleted).sort((a, b) => b.catalogProgressRatio - a.catalogProgressRatio);
        const paused = cards.filter(c => c.status === 'paused' && !c.isArchivedCompleted);
        const available = cards.filter(c => c.status === 'available' && !c.isArchivedCompleted);
        return reply({ subjectProfile: view.subjectProfile, active, completed, library, paused, available });
      }
      const edit = action.match(/^(GET|PATCH|POST) playlists\/([^/]+)(\/extend)?$/);
      if (edit && (!edit[3] || edit[1] === 'POST')) {
        return reply(await playlistRoute(state, graph, view, learnerId, subjectId, decode(edit[2]), edit[3] ? 'extend' : edit[1], input));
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
      if (action === 'GET papers') return reply(await view.papers());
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
