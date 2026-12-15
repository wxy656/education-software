import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { KnowledgeGraphPackage } from '@education-software/contracts';
import { DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { createPlannerDraftStore, runPlannerTool } from '../../mvp/planner-mcp.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const subjectId = 'english', skillDimension = 'decoding_reading', seriesId = 'raz';
const quiz = { questionId: 'q', conceptIds: ['cat'], skillDimension, isCorrect: true };
const en = 'subjects/english/';
const date = '2026-01-01T00:00:00.000Z';
function fixture(): KnowledgeGraphPackage {
  const atoms: KnowledgeGraphPackage['atoms'] = [
    ['read', 'a', 'reader_text'], ['q', 'a', 'reader_quiz_item'], ['paper', 'a', 'paper_or_oral_item'],
    ['read2', 'b', 'reader_text'], ['watch', 'video', 'video_segment'], ['watch2', 'next', 'video_segment'],
  ].map(([atomId, workId, atomType], order) => ({
    atomId, workId, atomType, order, origin: 'native', trustStatus: 'human_verified',
    skillDimensionIds: [atomId.startsWith('watch') ? 'listening_comprehension' : skillDimension],
    sourceAnchor: { assetId: 'pdf', originalItemNo: '1' },
    ...(atomId === 'q' && { prompt: 'Which animal says meow?', options: [
      { optionId: 'A', text: 'cat' }, { optionId: 'B', text: 'dog' }], correctOptionIds: ['A'] }),
  }));
  return {
    schemaVersion: '1.0.0', generatedAt: date, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    resourceAssets: ['pdf', 'audio'].map(assetId => ({ assetId, collection: 'books', mediaKind: assetId === 'pdf' ? 'pdf' : 'audio',
      localRelPath: assetId === 'pdf' ? 'a.pdf' : 'a.mp3', trustStatus: 'human_verified' })),
    series: [{ seriesId, subjectId, title: 'RAZ', genre: 'graded_reader' },
      { seriesId: 'show', subjectId, title: 'Show', genre: 'authentic_video' }],
    works: ['a', 'b', 'video', 'next'].map((workId, order) => ({ workId, title: workId, order, seriesId: order < 2 ? seriesId : 'show',
      themeIds: [], skillDimensionIds: [], strategyIds: [] })),
    atoms, concepts: ['cat', 'dog'].map(conceptId => ({ conceptId, language: 'en', subtype: 'lexeme',
      prototype: conceptId, displayText: conceptId, meaningBrief: conceptId === 'cat' ? '猫' : '狗' })),
    appearances: atoms.map(({ atomId, sourceAnchor }) => ({ atomId, sourceAnchor, conceptId: ['read2', 'watch'].includes(atomId) ? 'dog' : 'cat',
      pedagogicalRole: 'systematic_teach', clarity: 1 })),
    conceptAliases: [], traps: [], edges: [],
  };
}

test('v2 HTTP facade against compiled server and managed SQLite state', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-api-'));
  const db = join(dir, 'learner.sqlite'), graphFile = join(dir, 'knowledge-graph.sqlite');
  const packs = join(dir, 'reader-packs');
  const store = LocalDataStore.open(db);
  const { learnerId } = store.getOrCreateLocalLearner();
  const evidence = store.learnerState;
  writeKnowledgeGraphSqlite(graphFile, fixture());
  const graph = SqliteKnowledgeGraphClient.open(graphFile);
  await mkdir(packs);
  await writeFile(join(packs, 'a.json'), JSON.stringify({ workId: 'a', seriesId, title: 'A', audioAssetId: 'audio',
    pageCount: 1, generatedAt: date, pages: [{ pageNumber: 1, pdfPage: 1, imageRelPath: 'one.png', text: 'Cat', tokens: [], sentences: [] }] }));
  await writeFile(join(packs, 'one.png'), 'image');
  await writeFile(join(dir, 'a.mp3'), 'song');
  await writeFile(join(dir, 'a.pdf'), 'sheet');
  const upstream = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const body = JSON.parse(payload);
    if (req.url === '/v1/advisor/chat' && body.text === 'plan') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: ' + JSON.stringify(body.target) + '\n\n');
    }
    if (req.url === '/audio/speech' && body.voice === 'echo' && req.headers.authorization === 'Bearer local-secret') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end('preview');
    }
    if (req.url === '/text-to-speech/voice/streaming' && req.headers['x-api-key'] === 'seed-secret') {
      return res.end(JSON.stringify({ event: 'audio', audio: Buffer.from('seed').toString('base64') }));
    }
    res.writeHead(503).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const child = spawn(process.execPath, ['dist/mvp/server.js'], { env: {
    ...process.env, PORT: '0', HOST: '127.0.0.1', LEARNER_DB_PATH: db, LOCAL_LEARNER_ID: learnerId,
    KNOWLEDGE_GRAPH_DB_PATH: graphFile, LOCAL_MEDIA_ROOT: dir, PIPELINE_CONFIG_PATH: join(dir, 'config.json'),
    COURSE_LIBRARY_ROOT: dir, COURSE_LIBRARY_OUTPUT: join(dir, 'output'), COURSE_LIBRARY_DB: join(dir, 'library.sqlite'),
    COURSE_INDEX_FILE: join(dir, 'index.json'), PRACTICE_BANKS_DIR: join(dir, 'banks'), DSH_TUTOR_URL: baseUrl,
    OPENAI_API_KEY: '', OPENAI_TTS_API_KEY: '', DOUBAO_TTS_API_KEY: '', DOUBAO_ASR_API_KEY: '', TTS_MODE: 'auto',
  } });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill(); await closed; upstream.close(); graph.close(); store.close(); await rm(dir, { recursive: true });
  });
  let output = '', errors = '', origin = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: AbortSignal.timeout(15000) })) {
    output += chunk;
    origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? '';
    if (origin) break;
  }
  assert.ok(origin, errors);
  const api = origin + '/api/v2/';
  async function call(path: string, body?: object, status = 200, method = body ? 'POST' : 'GET') {
    const response = await fetch(api + path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    const text = await response.text();
    assert.equal(response.status, status, method + ' ' + path + ' ' + text + errors.slice(-800));
    return JSON.parse(text);
  }

  await t.test('members and subject isolation', async () => {
    const data = await call('members');
    assert.equal(data.activeLearnerId, learnerId);
    assert.equal(data.members.length, 1);
    assert.ok(data.subjectProfiles.math);
    const member = await call('members', { displayName: 'Sam', enabledSubjects: ['english'] }, 201);
    assert.equal((await call('home?learnerId=' + member.learnerId)).subjects.length, 1);
    const { subjects } = await call('home');
    assert.equal(subjects.find((s: { subjectId: string }) => s.subjectId === 'math').activeMaterialCount, 0);
    assert.equal(subjects[0].activeMaterialCount, 2);
    assert.equal(subjects[0].tasks, undefined);
  });

  const list = en + 'playlists/raz';
  await t.test('catalog, single-layer edits, optimistic concurrency and focus', async () => {
    assert.equal((await call(en + 'playlists?track=graded_reader')).active.length, 1);
    const result = await call(list, { addWorkIds: ['a'], nextPriority: { note: 'first' }, expectedVersion: 0,
      jumpToWorkId: 'a', jumpToAtomId: 'read', preferences: { showChineseGloss: true } }, 200, 'PATCH');
    assert.equal(result.playlist.version, 1);
    await call(list, { status: 'paused', expectedVersion: 0 }, 409, 'PATCH');
    assert.equal((await call(list)).catalogWorks.length, 2);
    assert.equal((await call(en + 'home')).focusMaterial.nextPriority.note, 'first');
    assert.equal((await call(en + 'playlists?status=available')).available[0].seriesId, 'show');
  });

  await t.test('work detail separates media, quizzes and worksheets for a learner', async () => {
    const data = await call('works/a?learnerId=' + learnerId);
    assert.equal(data.work.workId, 'a');
    assert.equal(data.series.seriesId, seriesId);
    assert.equal(data.hasReaderPack, true);
    assert.deepEqual(data.preferences, { showChineseGloss: true });
    assert.equal(data.mediaItems.length, 1);
    assert.equal(data.mediaItems[0].mediaUrl, '/api/assets/pdf/media');
    assert.equal(data.mediaItems[0].audioUrl, '/api/assets/audio/media');
    assert.equal(data.quizItems.length, 1);
    assert.deepEqual(data.quizItems[0].correctOptionIds, ['A']);
    assert.deepEqual(data.quizItems[0].conceptIds, ['cat']);
    assert.deepEqual(data.concepts, [{ conceptId: 'cat', displayText: 'cat', meaningBrief: '猫' }]);
    assert.equal(data.worksheets[0].status, 'pending');
    assert.equal((await call('works/b')).hasReaderPack, false);
    await call('works/missing', undefined, 404);
  });

  await t.test('reader pages, safe media and progressive lookup levels', async () => {
    const reader = await call('readers/a');
    assert.deepEqual(reader.preferences, { autoPlayAudio: false, showChineseGloss: true });
    assert.equal(reader.quizItems[0].atomId, 'q');
    const image = await fetch(origin + reader.pack.pages[0].imageRelPath);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(await image.text(), 'image');
    assert.equal(await (await fetch(origin + reader.pack.audioUrl)).text(), 'song');
    await call('reader-packs/..%2Flearner.sqlite', undefined, 403);
    await call('reader-packs/missing.png', undefined, 404);
    for (const signalLevel of ['quick_lookup', 'lookup_weak_signal', 'explicit_stuck']) {
      const lookup = await call('readers/a/word-lookup', { surfaceText: 'Cat', explicitStuck: signalLevel === 'explicit_stuck' });
      assert.equal(lookup.signalLevel, signalLevel);
      assert.equal(lookup.meaningBrief, '猫');
      if (signalLevel === 'lookup_weak_signal') assert.equal((await call(en + 'review/batch')).batch[0].pool, 'pending_spot_check');
    }
    assert.equal((await call('readers/a')).stuckMarks.length, 1);
    await call('readers/a/word-lookup', { surfaceText: 'Cat', revokeStuck: true });
    assert.equal((await call('readers/a')).stuckMarks.length, 0);
  });

  await t.test('review budgets, override and cross-day graduation', async () => {
    for (const minutes of [3, 5, 10, 1.5]) {
      const batch = await call(en + 'review/batch?minutes=' + minutes);
      assert.equal(batch.budgetSeconds, minutes * 60);
      assert.equal(batch.batch[0].displayText, 'cat');
    }
    assert.equal((await call('subjects/math/review/batch')).batch.length, 0);
    await call(en + 'review/batch?minutes=0', undefined, 400);
    const target = { conceptId: 'cat', skillDimension };
    await call('subjects/math/mastery/human-pass', target, 404);
    const human = en + 'mastery/human-pass';
    const confirmed = await call(human, target);
    assert.equal((await call(en + 'review/batch')).batch.length, 0);
    const revoked = await call(human, { ...target, action: 'revoke' });
    assert.deepEqual(revoked.mastery.evidenceIds, confirmed.mastery.evidenceIds);
    assert.equal(revoked.mastery.status, confirmed.mastery.status);
    assert.equal((await call(en + 'review/batch')).batch.length, 1);
    const review = en + 'review/submit';
    await call(review, { ...target, kind: 'practice', questionId: 'one', isCorrect: false, evidenceSource: 'validated_quiz' });
    const flash = { ...target, conceptId: 'dog', kind: 'flashcard', isCorrect: true };
    for (let day = 1; day <= 4; day++) {
      const result = await call(review, { ...flash, submittedAt: '2026-01-0' + day + 'T00:00:00.000Z',
        evidenceSource: day === 1 ? 'self_rating' : 'unprompted_recall' });
      assert.equal(result.promotedToCrossDayStable, day === 4);
      assert.equal(result.promotedToMastered, false);
      if (day === 4) assert.equal(result.mastery.status, 'cross_day_extracted_stable');
    }
  });

  await t.test('silent pass, one-shot priority, extension, skipped and coached quiz', async () => {
    const complete = 'items/complete';
    const pass = await call(complete, { workId: 'a', quizResults: [quiz] });
    assert.equal(pass.outcome, 'passed_silently');
    assert.equal(pass.recordedCount, 1);
    assert.deepEqual(pass.extensionSuggestion.suggestedWorkIds, ['b']);
    const { playlist } = await call(list);
    assert.equal(playlist.nextPriority, null);
    const extended = await call(list + '/extend', { batchSize: 1, expectedVersion: playlist.version });
    assert.equal(extended.playlist.items[1].workId, 'b');
    await call(list + '/extend', { expectedVersion: playlist.version }, 409);
    await call(list, { addWorkIds: ['video'] }, 400, 'PATCH');
    await call(list, { reorderWorkIds: ['b', 'a'], status: 'paused' }, 200, 'PATCH');
    assert.equal((await call(en + 'playlists')).paused[0].seriesId, seriesId);
    await call(list, { removeWorkIds: ['a'], status: 'active' }, 200, 'PATCH');
    assert.equal((await call(complete, { workId: 'b', skippedQuiz: true })).outcome, 'completed_unverified');
    const wrong = await call(complete, { workId: 'a', quizResults: [{ ...quiz, isCorrect: false }] });
    assert.equal(wrong.aiInterventionNeeded, true);
    assert.equal((await call(complete, { workId: 'a', explicitStuckConceptIds: ['cat'] })).aiInterventionNeeded, true);
  });

  await t.test('bound and unbound sessions, follow-up and gated redacted traces', async () => {
    const sessions = 'tutor/sessions';
    assert.equal((await call(sessions, { sessionKind: 'lesson_bound', workId: 'a' })).workId, 'a');
    assert.equal((await call(sessions, { sessionKind: 'free_ask', questionText: 'Why?' })).sessionKind, 'free_ask');
    const { sessionId } = await call(sessions, { sessionKind: 'homework_photo',
      photoDataUrl: 'data:image/png;base64,YWJj', questionText: 'Bearer SECRET sk-private' });
    const follow = await call('tutor/followup-attempt', { ...quiz, sessionId });
    assert.equal(follow.recorded, true);
    assert.ok(evidence.getDimensionalMastery(learnerId, 'cat', skillDimension)?.evidenceSources?.includes('tutor_followup'));
    const traces = 'debug/traces?sessionId=' + sessionId;
    await call(traces, undefined, 403);
    const rows = await call(traces + '&debug=1');
    assert.equal(rows[0].redacted, true);
    assert.doesNotMatch(JSON.stringify(rows), /SECRET|private|YWJj/);
    assert.equal((await fetch(api + traces, { headers: { 'x-debug-drawer': '1' } })).status, 200);
  });

  await t.test('advisor SSE target, managed proposal, conflicts and apply', async () => {
    const key = { learnerId, subjectId, sessionId: 'plan1' };
    const chat = await fetch(api + 'advisor/chat', { method: 'POST', body: JSON.stringify({ ...key, text: 'plan' }) });
    assert.match(chat.headers.get('content-type')!, /event-stream/);
    const target = JSON.parse((await chat.text()).slice(6));
    assert.deepEqual([target.learnerId, target.subjectId, target.sessionId], [learnerId, subjectId, 'plan1']);
    await call('advisor/chat', { ...key, text: 'offline' }, 503);
    const ctx = { getGraph: () => graph, getEvidence: () => evidence, drafts: createPlannerDraftStore() };
    await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops: [{ seriesId: 'show', op: 'add', count: 1 }] });
    const p = await call('advisor/proposal?subjectId=english&sessionId=plan1');
    assert.equal(p.preview.valid, true);
    assert.doesNotMatch(JSON.stringify(p), /draftId/);
    await call('advisor/apply', { ...key, expectedBaseVersions: { show: 5 } }, 409);
    assert.equal((await call('advisor/apply', { ...key, expectedBaseVersions: p.preview.basePlaylistVersions })).playlists.length, 1);
    await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops: [{ seriesId: 'show', op: 'add', count: 1 }] });
    await call(en + 'playlists/show', { status: 'paused' }, 200, 'PATCH');
    await call('advisor/apply', key, 409);
  });

  await t.test('whole worksheet grading and exposure-safe offline progress', async () => {
    const { worksheets } = await call(en + 'worksheets?workId=a&status=pending');
    assert.equal(worksheets.length, 1);
    assert.equal(worksheets[0].items, undefined);
    const sheet = 'worksheets/' + encodeURIComponent(worksheets[0].worksheetId);
    const item = (await call(sheet)).items[0];
    await call(sheet + '/grade', { status: 'graded_with_errors', wrongItemKeys: ['unknown'] }, 400);
    assert.equal(item.concepts[0].displayText, 'cat');
    for (const status of ['completed_ungraded', 'graded_with_errors', 'human_graded_all_correct']) {
      const grade = await call(sheet + '/grade', { status, wrongItemKeys: status === 'graded_with_errors' ? [item.itemKey] : [] });
      assert.equal((await call(sheet)).status, status);
      if (status === 'graded_with_errors') assert.deepEqual(grade.wrongConceptIds, ['cat']);
    }
    const paper = await call('offline/paper-checkin', { workId: 'a', stuckConceptIds: ['cat'] }, 201);
    assert.equal(paper.recordedStuckCount, 1);
    assert.match(paper.companionQuickCheckUrl, /checkinId=/);
    await call('offline/external-completed', { workId: 'video', atomIds: ['watch'], note: 'outside' });
    assert.equal(evidence.getAtomProgress(learnerId, 'watch')?.status, 'external_completed');
    assert.equal((await call(en + 'playlists/show')).playlist.items[0].status, 'external_completed');
    assert.ok(!(await evidence.queryLearnerSnapshot({ learnerId })).exposedWorks.some(w => w.workId === 'video'));
  });

  await t.test('horizontal metrics, tri-state evidence and downloadable targeted bank', async () => {
    const { decisionCards, seriesSummary } = await call(en + 'analytics?window=all');
    assert.equal(decisionCards.items[0].displayText, 'dog');
    assert.equal(decisionCards.items[0].inExposedPool, false);
    await call('items/complete', { workId: 'video', skippedQuiz: true });
    assert.equal((await call(en + 'analytics?window=30d')).decisionCards.items[0].inExposedPool, true);
    assert.equal(seriesSummary[0].independentAccuracy, 0.5);
    assert.equal(seriesSummary[0].quizCoverage, 0.5);
    const drill = await call(en + 'concepts/cat/tristate');
    assert.equal(drill.dimensions.length, 2);
    assert.ok(drill.timeline.some((row: { kind: string }) => row.kind === 'lookup'));
    const result = await call(en + 'analytics/generate-targeted-practice', { conceptIds: ['cat'], title: 'Cat quiz' });
    assert.equal(result.questionCount, 1);
    const bank = await (await fetch(origin + result.bankUrl)).json();
    assert.equal(bank.questions[0].stem, 'Which animal says meow?');
    assert.match(result.launchUrl, /bankId=/);
  });

  await t.test('provider settings, redaction and TTS bytes', async () => {
    const preview = 'settings/tts-preview', settings = 'settings/providers';
    await call(preview, { text: '' }, 400);
    await call(preview, { text: 'hello' }, 503);
    const apiKey = 'local-secret';
    const saved = await call(settings, { llm: { apiKey }, vision: { apiKey }, asr: { apiKey }, realtime: { apiKey },
      tts: { baseUrl, apiKey, provider: 'openai', voice: 'echo' } }, 200, 'PUT');
    for (const config of [saved, await call(settings)]) {
      assert.doesNotMatch(JSON.stringify(config), /local-secret|"apiKey":/);
      for (const kind of ['llm', 'vision', 'asr', 'realtime', 'tts']) assert.equal(config[kind].hasApiKey, true);
    }
    const speech = await fetch(api + preview, { method: 'POST', body: JSON.stringify({ text: 'Hello' }) });
    assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await speech.text(), 'preview');
    const seed = await call(settings, { tts: { provider: 'doubao', baseUrl, voice: 'voice', apiKey: 'seed-secret' } }, 200, 'PUT');
    assert.equal(seed.tts.resolvedProvider, 'doubao');
    assert.doesNotMatch(JSON.stringify(seed), /seed-secret/);
    assert.equal(await (await fetch(api + preview, { method: 'POST', body: JSON.stringify({ text: 'Hi' }) })).text(), 'seed');
  });
});
