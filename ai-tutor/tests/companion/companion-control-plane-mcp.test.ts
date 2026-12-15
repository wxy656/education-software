import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import type { CoursePackage, KnowledgeGraphPackage, LearningAtom, TutorProfile, WeeklyDeliveryBundle } from '@education-software/contracts';
import { createMidStageDiagnosisDispatcher } from '@education-software/curriculum-planner';
import { DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import { openCompanionHistory } from '../../mvp/companion-history.js';
import { companionRealtimeReadiness } from '../../mvp/companion-realtime-proxy.js';
import { createCompanionService } from '../../mvp/companion-service.js';
import { explainLiveScene } from '../../mvp/live-companion.js';
import { CourseCatalog } from '../../src/course-catalog/catalog.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const now = '2026-12-07T00:00:00.000Z';
const conceptId = 'en:boots';
const sourceAnchor = { assetId: 'video', quote: 'boots' };
const planned = { inputKind: 'web_player', mode: 'planned', slotId: 'PU1' };
const series: KnowledgeGraphPackage['series'] = [
  { seriesId: 'PU1', genre: 'structured_textbook', subjectId: 'english', title: 'PU1' },
  { seriesId: 'Peppa', genre: 'authentic_video', subjectId: 'english', title: 'Peppa' },
  { seriesId: 'RAZ', genre: 'graded_reader', subjectId: 'english', title: 'RAZ' },
  { seriesId: 'Fly', genre: 'chapter_book', subjectId: 'english', title: 'Fly Guy' },
];
function atom(workId: string, atomId = workId + '-1', order = 1): LearningAtom {
  return { workId, atomId, order, atomType: workId === 'Fly' ? 'chapter_reading' : 'chapter', origin: 'native', trustStatus: 'human_verified', sourceAnchor };
}
const atoms = [...series.map(row => atom(row.seriesId)), atom('Fly', 'Fly-3', 3),
  { ...atom('PU1', 'clip', 2), atomType: 'golden_audio_clip', durationMs: 4500, mediaStatus: 'ready' as const,
    preparedMediaSlices: [{ sourceAnchor, audioRelPath: 'prepared-media/my clip.mp3', keyframeRelPath: 'frame.webp' }] }];
const pkg: KnowledgeGraphPackage = {
  schemaVersion: '1.0.0', generatedAt: now, series, atoms, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
  works: series.map(({ seriesId, title }) => ({ seriesId, workId: seriesId, title, order: 1, themeIds: ['boots'],
    skillDimensionIds: [], strategyIds: [], discourseProfile: { kind: 'textbook_unit', topic: 'Footwear' } })),
  concepts: [{ conceptId, prototype: 'boots', subtype: 'lexeme', language: 'en', examples: ['Chapter 3 spoiler: Fly Guy wore boots!'] }],
  conceptAliases: [{ aliasKey: 'boots', canonicalKey: conceptId }], traps: [], edges: [],
  resourceAssets: [{ assetId: 'video', collection: 'PU1', localRelPath: 'video.mp4', mediaKind: 'video', trustStatus: 'human_verified' }],
  appearances: atoms.map(({ atomId }) => ({ atomId, conceptId, sourceAnchor, pedagogicalRole: 'systematic_teach', clarity: 1 })),
  textChunks: [...atoms.map(({ workId, atomId }) => ({ atomId, workId, seriesId: workId, chunkId: atomId, locator: atomId, text: 'boots ' + atomId })),
    { atomId: 'Fly-1', workId: 'Fly', seriesId: 'Fly', chunkId: 'intro', locator: 'intro', text: 'boots intro', isIntro: true }],
};
const question = { atomId: 'PU1-1', workId: 'PU1', conceptIds: [conceptId], interactionFormId: 'single_choice',
  options: [{ optionId: 'a', text: 'Boots' }], correctOptionIds: ['a'],
  skillDimension: 'listening' as const, prompt: 'Which?', sourceAnchor };
const delivery: WeeklyDeliveryBundle = {
  plan: { planId: 'week', curriculumId: 'english', weekLabel: '2026-W50', generatedAt: now, status: 'active',
    slots: series.map(({ seriesId }) => ({ slotId: seriesId, workId: seriesId, seriesId, atomId: seriesId + '-1',
      estimatedMinutes: 5, activityKind: 'teach', rationale: 'Practice', taskTier: seriesId === 'Fly' ? 'conditional' : 'primary',
      unlockAfterAtomIds: seriesId === 'Fly' ? ['RAZ-1'] : [] })) },
  lessonBriefs: [{ slotId: 'PU1', workId: 'PU1', atomId: 'PU1-1', conceptIds: [conceptId], objectives: [], sourceAnchors: [],
    postVideoCheckItemIds: ['q'], crossSeriesHooks: [
      { conceptId, workId: 'RAZ', seriesId: 'RAZ', title: 'staticRecall' },
      { conceptId, workId: 'Peppa', seriesId: 'Peppa', title: 'synergy', teacherCue: 'recall boots', conditionAtomIds: ['RAZ-1', 'Peppa-1'] },
    ], topologyNotes: [1, 2, 3, 4].map(i => ({ edgeType: 'extends', fromConceptId: conceptId, toConceptId: 'shoe', note: 'note' + i })) }],
  assessmentSet: { assessmentSetId: 'checks', items: [
    { ...question, itemId: 'q', options: [{ optionId: 'a', imageRelPath: 'boots 1.png' }], correctOptionIds: ['a'] },
    { ...question, itemId: 'reorder', interactionFormId: 'word_card_reorder' },
    { ...question, itemId: 'locked', taskTier: 'conditional', unlockAfterAtomIds: ['RAZ-1'] },
    { ...question, itemId: 'conflict', conflictFlag: true },
    { ...question, itemId: 'review', workId: 'Peppa', atomId: 'Peppa-1', taskTier: 'reserve',
      preparedMediaSlices: [{ sourceAnchor, audioRelPath: 'review.mp3', keyframeRelPath: 'frame.webp' }] },
  ] },
  offlineTaskCards: [],
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'companion-mcp-'));
  const db = path.join(dir, 'learner.sqlite');
  const graphPath = path.join(dir, 'knowledge-graph.sqlite');
  writeKnowledgeGraphSqlite(graphPath, pkg);
  const graph = SqliteKnowledgeGraphClient.open(graphPath);
  const store = LocalDataStore.open(db);
  const learner = store.getOrCreateLocalLearner();
  const { learnerId } = learner;
  const state = store.learnerState;
  const history = openCompanionHistory(db);
  t.after(async () => { history.close(); store.close(); graph.close(); await rm(dir, { recursive: true, force: true }); });
  await state.saveWeeklyDelivery(learnerId, delivery);
  const controlPlane = createCompanionControlPlane({ getGraph: () => graph, getStore: () => store });
  const errors: unknown[] = [];
  const diagnosisDispatcher = createMidStageDiagnosisDispatcher({ getGraph: () => graph, getEvidence: () => state,
    getMode: () => 'rule', onError: error => errors.push(error) });
  const tutorProfile: TutorProfile = JSON.parse(await readFile('profiles/tutors/primary-math-lower-grades.v1.json', 'utf8'));
  const courseCatalog = new CourseCatalog();
  const service = createCompanionService({ controlPlane, courseCatalog, tutorProfile, diagnosisDispatcher,
    learnerState: state, readLearner: () => learner, readStoredCourses: () => [], graphClient: graph, history,
    speech: { remoteTTS: false, remoteStreamingASR: false, remoteBufferedASR: false, browserFallback: false },
    realtime: companionRealtimeReadiness({}) });
  return { dir, db, graphPath, learnerId, graph, state, service, controlPlane, courseCatalog, diagnosisDispatcher, errors };
}

test('only completed synergy conditions and exposed static hooks enter the cached brief', async t => {
  const { learnerId, graph, state, service } = await fixture(t);
  graph.getCrossSeriesMatches = async () => assert.fail('alignment must not fetch cross-series matches');
  const first = await service.align(planned);
  assert.match(first.staticPrefix, /Footwear/);
  assert.match(first.staticPrefix, /note3/);
  assert.doesNotMatch(first.staticPrefix, /note4|staticRecall|synergy/);
  assert.deepEqual(first.postVideoCheckItemIds, ['q']);
  assert.equal((await service.bootstrap()).stageSlots.length, 3);
  await state.saveStageIntervention({ learnerId, interventionId: 'i', planId: 'week', status: 'active', action: 'embed_light_probe',
    conceptId, nextLessonNote: 'Probe independently', createdAt: now, updatedAt: now });
  const next = await service.align(planned);
  assert.equal(first.staticPrefix, next.staticPrefix);
  assert.match(next.dynamicSuffix, /Probe independently/);
  const complete = (workId: string) => state.recordCompletion({ learnerId, workId, atomId: workId + '-1', status: 'completed', updatedAt: now },
    { learnerId, workId, source: 'planned_session', exposedAt: now });
  await complete('RAZ');
  assert.equal((await service.bootstrap()).stageSlots.length, 4);
  const partial = await service.align(planned);
  assert.match(partial.staticPrefix, /staticRecall/);
  assert.doesNotMatch(partial.staticPrefix, /synergy/);
  await complete('Peppa');
  assert.match((await service.align(planned)).staticPrefix, /synergy — recall boots/);
});

test('one policy covers PU1, Peppa, RAZ, Fly Guy, math checkpoints and adhoc playback', async t => {
  const { service, courseCatalog } = await fixture(t);
  for (const { seriesId: slotId } of series) {
    const reading = slotId === 'RAZ' || slotId === 'Fly';
    assert.deepEqual((await service.align({ ...planned, slotId })).interactionPolicy, {
      midVideoCheckpoints: [], micModeDuringPlayback: reading ? 'open' : 'muted', postWatchWrapUp: true,
      readingPatienceMs: reading ? 1800 : 800, allowStaySilent: reading, prewarmPolicy: reading ? 'on_entry' : 'on_playback_start',
    });
  }
  const adhoc = await service.align({ mode: 'adhoc', inputKind: 'camera', workId: 'PU1', activeFocusUnitKeys: [conceptId] });
  assert.deepEqual(adhoc.allowedClipIds, ['clip']);
  assert.deepEqual(adhoc.allowedPracticeItemIds, ['q']);
  for (const inputKind of ['camera', 'web_player']) {
    assert.deepEqual((await service.align({ mode: 'adhoc', inputKind })).interactionPolicy, {
      midVideoCheckpoints: [], micModeDuringPlayback: inputKind === 'camera' ? 'open' : 'muted', postWatchWrapUp: false,
      readingPatienceMs: 1000, allowStaySilent: false, prewarmPolicy: 'none',
    });
  }
  const math: CoursePackage = JSON.parse(await readFile('contracts/examples/primary-math.session.json', 'utf8')).coursePackage;
  const { courseId, title } = math.course;
  math.mediaSegments[0].questionCue = { atMs: 1000, question: 'How many?', reason: 'count', evidenceStartMs: 0, evidenceEndMs: 900, quote: 'ten' };
  courseCatalog.listCourses = () => [{ courseId, title, lessonId: math.lessons[0].lessonId }];
  courseCatalog.loadCourse = () => math;
  courseCatalog.readBoundJson = async () => undefined;
  const { interactionPolicy } = await service.align({ mode: 'planned', inputKind: 'web_player', courseId });
  assert.equal(interactionPolicy.midVideoCheckpoints[0].prompt, 'How many?');
  assert.equal(interactionPolicy.readingPatienceMs, 800);
  assert.equal(interactionPolicy.prewarmPolicy, 'none');
  assert.equal(interactionPolicy.postWatchWrapUp, false);
});

test('graph and real FTS exclude future chapters, intro chunks and unexposed works', async t => {
  const { service, graph, state, learnerId } = await fixture(t);
  for (const workId of ['Peppa', 'Fly']) {
    const { alignment } = await service.align({ mode: 'adhoc', inputKind: 'camera', workId });
    const lookup = await service.lookupGraph({ sessionId: alignment.sessionId, workId, ftsQuery: 'boots' });
    const expected = workId === 'Fly' ? [] : ['Peppa-1'];
    assert.deepEqual(lookup.work?.atoms.map(row => row.atomId), expected);
    assert.deepEqual(lookup.ftsResults.map(row => row.chunkId), expected);
  }
  const { sessionId } = (await service.align({ ...planned, slotId: 'Fly' })).alignment;
  await assert.rejects(service.lookupGraph({ workId: 'Fly' }), { statusCode: 403 });
  await assert.rejects(service.lookupGraph({ sessionId, workId: 'Peppa' }), { statusCode: 403 });
  const search = graph.searchAtomText.bind(graph);
  graph.searchAtomText = query => {
    assert.deepEqual(query, { text: 'boots', workIds: ['Fly'], excludeIntro: true, limit: 5 });
    return search(query);
  };
  const result = await service.lookupGraph({ sessionId, workId: 'Fly', conceptId, ftsQuery: 'boots' });
  assert.deepEqual(result.ftsResults.map(hit => hit.chunkId), ['Fly-1']);
  assert.doesNotMatch(JSON.stringify(result), /Fly-3|Peppa/);
  await state.recordCompletion({ learnerId, workId: 'Fly', atomId: 'Fly-1', updatedAt: now, status: 'completed' },
    { learnerId, workId: 'Fly', exposedAt: now, source: 'planned_session' });
  assert.deepEqual((await service.lookupGraph({ workId: 'Fly' })).work?.atoms.map(row => row.atomId), ['Fly-1']);
});

test('turn-based calls share the stage, defer observations and dispatch diagnosis at wrap-up', async t => {
  const { service, controlPlane, learnerId, state, diagnosisDispatcher, errors } = await fixture(t);
  const { alignment } = await service.align({ ...planned, slotId: 'RAZ' });
  const { sessionId } = alignment;
  const pu1 = await service.align(planned);
  await assert.rejects(controlPlane.callTool(pu1.alignment.sessionId, 'stay_silent', {}), { statusCode: 403 });
  const events: string[] = [];
  controlPlane.subscribeStage(sessionId, event => events.push(event.type));
  const observation = { polarity: 'confirmed_gap', skillDimension: 'listening', note: 'mixed boots and shoes' };
  const call = (name: string, args?: object) => ({ id: name, type: 'function', function: { name, arguments: args ? JSON.stringify(args) : '' } });
  const calls = [[call('get_session_brief'), call('lookup_graph_or_fts', { conceptId }), call('write_blackboard', { body: 'boots' })],
    [call('record_observation', { conceptId: 'boots', ...observation }), call('stay_silent', {})]];
  let round = 0;
  const result = await explainLiveScene({ mode: 'camera', imageDataUrl: 'data:image/png;base64,YQ==', sessionId }, {
    controlPlane, apiKey: 'test', baseUrl: 'https://example.test', model: 'test', fetchImpl: async (_, init) => {
      const { messages, tools } = JSON.parse(String(init!.body));
      assert.equal(tools.length, 10);
      if (round) {
        const brief = JSON.parse(messages.at(-3).content);
        assert.deepEqual(brief.lessonBrief.focusConcepts, ['boots']);
        const lookup = JSON.parse(messages.at(-2).content);
        assert.equal(lookup.concept.conceptId, conceptId);
        assert.equal('examples' in lookup.concept, false);
      }
      return Response.json({ choices: [{ message: { role: 'assistant', tool_calls: calls[round++] } }] });
    },
  });
  assert.equal(result.reply, '');
  assert.ok('silent' in result && result.silent);
  assert.equal(round, 2);
  assert.deepEqual(events, ['blackboard', 'observation_recorded', 'stay_silent']);
  assert.equal(state.listObservations(learnerId).length, 0);
  await controlPlane.callTool(sessionId, 'record_observation', { conceptId, ...observation });
  assert.equal(controlPlane.getSession(sessionId)?.observationDrafts.length, 1);
  const wrap = await service.wrapUp({ sessionId, alignment, durationMs: 1000, turns: [], linkedUnitKeys: ['unrelated'],
    observations: [{ unitKey: conceptId, ...observation }] });
  assert.equal(wrap.candidateEvidenceIds.length, 1);
  assert.equal(controlPlane.getSession(sessionId), undefined);
  await diagnosisDispatcher.flush();
  assert.deepEqual(errors, []);
  assert.equal(state.listObservations(learnerId).length, 1);
  assert.ok((await state.listStageInterventions(learnerId)).some(row => row.conceptId === conceptId));
});

test('HTTP MCP, live stage, prepared media and stdio share the aligned session', { timeout: 60000 }, async t => {
  const { dir, db, graphPath } = await fixture(t);
  const media = path.join(dir, 'prepared-media');
  await mkdir(media);
  await writeFile(path.join(media, 'my clip.mp3'), 'offline audio');
  const server = spawn(process.execPath, ['dist/mvp/server.js'], { env: {
    ...process.env, PORT: '0', HOST: '127.0.0.1', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '', LEARNER_DB_PATH: db,
    KNOWLEDGE_GRAPH_DB_PATH: graphPath, PREPARED_MEDIA_DIR: media, COURSE_LIBRARY_ROOT: dir,
    COURSE_INDEX_FILE: path.join(dir, 'index.json'), COURSE_LIBRARY_DB: path.join(dir, 'library.sqlite'),
    COURSE_LIBRARY_OUTPUT: path.join(dir, 'output'), PRACTICE_BANKS_DIR: path.join(dir, 'banks'),
  } });
  const closed = once(server, 'close');
  let logs = '';
  server.stderr.on('data', chunk => { logs += chunk; });
  const abort = new AbortController();
  try {
    let origin;
    for await (const line of createInterface({ input: server.stdout })) {
      origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (origin) break;
    }
    assert.ok(origin, logs);
    const api = origin + '/api/companion';
    const post = (path: string, data: object, headers = {}) => fetch(api + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
    const { alignment, allowedClipIds, allowedPracticeItemIds } = await (await post('/align', planned)).json();
    assert.deepEqual(allowedClipIds, ['clip']);
    assert.deepEqual(allowedPracticeItemIds, ['q']);
    const { sessionId } = alignment;
    const issue = async (sessionId: string) => (await (await post('/mcp/token', { sessionId, agentId: 'local-cli' })).json()).token;
    const token = await issue(sessionId);
    const auth = { Authorization: `Bearer ${token}` };
    const rpc = async (method: string, params = {}) => (await post('/mcp', { jsonrpc: '2.0', id: 1, method, params },
      { ...auth, 'Mcp-Session-Id': sessionId })).json();
    const call = async (name: string, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
    const getMcp = await fetch(api + '/mcp');
    assert.equal(getMcp.status, 405);
    assert.match(getMcp.headers.get('allow') ?? '', /POST/);
    const preflight = await fetch(api + '/mcp', { method: 'OPTIONS', headers: { Origin: origin } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Mcp-Session-Id/);
    assert.equal((await rpc('initialize')).result.protocolVersion, '2025-03-26');
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/);
    assert.equal((await post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, auth)).status, 202);
    assert.equal((await rpc('tools/list')).result.tools.length, 9);
    assert.equal((await rpc('tools/call', { name: 'unknown' })).error.code, -32602);
    assert.equal((await rpc('missing')).error.code, -32601);
    assert.equal((await (await post('/mcp', {}, auth)).json()).error.code, -32600);
    for (const itemId of ['other', 'locked', 'review', 'conflict', 'reorder']) {
      assert.ok((await call('show_practice_item', { itemId })).isError);
    }
    assert.equal((await post('/sessions/%ZZ/frame', {})).status, 400);
    const peppa = await (await post('/align', { ...planned, slotId: 'Peppa' })).json();
    const review = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'show_practice_item', arguments: { itemId: 'review' } } },
      { Authorization: `Bearer ${await issue(peppa.alignment.sessionId)}` })).json();
    const { item } = JSON.parse(review.result.content[0].text);
    assert.equal(item.audioUrl, '/api/companion/prepared-media/review.mp3');
    assert.equal(item.imageUrl, '/api/companion/prepared-media/frame.webp');
    assert.ok((await call('play_audio_clip', { atomId: 'Fly-3' })).isError);
    assert.ok((await call('save_prewarm_brief', { prioritizedClipAtomIds: ['missing'] })).isError);
    assert.ok((await call('write_blackboard', { body: ' ' })).isError);
    assert.ok((await call('write_blackboard', { body: 'a'.repeat(1201) })).isError);
    const route = '/sessions/' + sessionId;
    const imageDataUrl = 'data:image/png;base64,YQ==';
    assert.equal((await post(route + '/frame', { imageDataUrl: 'bad' })).status, 400);
    assert.equal((await post(route + '/frame', { imageDataUrl })).status, 200);
    const frameResult = await call('get_current_frame');
    assert.equal(frameResult.content.length, 2);
    assert.equal(JSON.parse(frameResult.content[0].text).available, true);
    assert.equal('imageDataUrl' in JSON.parse(frameResult.content[0].text), false);
    assert.deepEqual(frameResult.content[1], { type: 'image', mimeType: 'image/png', data: 'YQ==' });
    const stream = await fetch(api + route + '/events', { signal: abort.signal });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    async function nextEvent() {
      while (!data.includes('\n\n')) data += (await reader.read()).value;
      const end = data.indexOf('\n\n');
      const event = JSON.parse(data.slice(6, end));
      data = data.slice(end + 2);
      return event;
    }
    await call('save_prewarm_brief', { prioritizedCheckItemIds: ['q'], prioritizedClipAtomIds: ['clip'] });
    assert.equal((await nextEvent()).type, 'prewarm_progress');
    assert.equal((await nextEvent()).type, 'prewarm_ready');
    await call('show_practice_item', { itemId: 'q' });
    assert.equal((await nextEvent()).item.options[0].imageUrl, '/api/companion/prepared-media/boots%201.png');
    await call('play_audio_clip', { atomId: 'clip' });
    const { clip } = await nextEvent();
    assert.equal(clip.audioUrl, '/api/companion/prepared-media/my%20clip.mp3');
    const file = await fetch(origin + clip.audioUrl);
    assert.equal(file.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await file.text(), 'offline audio');
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/companion-mcp-cli.ts', '--stdio',
      '--url', api + '/mcp', '--token=' + token, '--session-id', sessionId]);
    const exited = once(child, 'close');
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { logs += chunk; });
    child.stdin.end('\n' + [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_session_brief' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal((await exited)[0], 0, logs);
    const lines = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(row => row.id), [2, 3]);
    assert.deepEqual(JSON.parse(lines[1].result.content[0].text).prewarmedBrief.prioritizedCheckItemIds, ['q']);
  } finally {
    abort.abort();
    server.kill();
    await closed;
  }
});

test('get_current_frame injects multimodal image_url in turn-based loop and storyContinuity respects exposure', async t => {
  const { service, controlPlane, state, learnerId } = await fixture(t);
  const { alignment } = await service.align(planned);
  const { sessionId } = alignment;
  controlPlane.updateFrame(sessionId, { imageDataUrl: 'data:image/png;base64,YQ==', note: 'page 1' });
  let round = 0;
  let capturedMessages: Array<{ role: string; content: unknown }> = [];
  const res = await explainLiveScene({ mode: 'camera', question: 'What is on this page?', sessionId }, {
    controlPlane, apiKey: 'test', baseUrl: 'https://example.test', model: 'test',
    fetchImpl: async (_, init) => {
      const { messages } = JSON.parse(String(init!.body));
      capturedMessages = messages;
      if (round++ === 0) {
        return Response.json({ choices: [{ message: { role: 'assistant', tool_calls: [
          { id: 'f1', type: 'function', function: { name: 'get_current_frame', arguments: '{}' } },
        ] } }] });
      }
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'I see boots.' } }] });
    },
  });
  assert.equal(res.reply, 'I see boots.');
  const toolMsg = capturedMessages.find(m => m.role === 'tool');
  assert.ok(toolMsg && typeof toolMsg.content === 'string');
  assert.equal(toolMsg.content.includes('data:image/png'), false);
  const lastUser = capturedMessages.at(-1);
  assert.equal(lastUser?.role, 'user');
  assert.ok(Array.isArray(lastUser?.content) && lastUser.content.some((p: { type?: string }) => p.type === 'image_url'));
  // Ensure PU1 does not leak unrelated exposed works' clips into postWatchClipIds
  await state.recordCompletion({ learnerId, workId: 'PU1', atomId: 'PU1-1', status: 'completed', updatedAt: now },
    { learnerId, workId: 'PU1', source: 'planned_session', exposedAt: now });
  const peppa = await service.align({ ...planned, slotId: 'Peppa' });
  assert.deepEqual(peppa.postWatchClipIds, []);
  assert.ok(peppa.allowedClipIds.includes('clip'));
});
