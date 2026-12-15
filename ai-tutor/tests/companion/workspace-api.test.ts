import { createServer } from 'node:http';
import { DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { createWorkspaceApi } from '../../mvp/workspace-api.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BankData, CanonicalKnowledgeUnit, ResourceAsset, WeeklyPlan } from '@education-software/contracts';
import { writeUnitGraph } from '../fixtures/graph-fixture.js';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { openCompanionHistory } from '../../mvp/companion-history.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const bookAnchor = { assetId: 'book pdf', pdfPage: 2 };
const paperAnchor = { assetId: 'book pdf', originalItemNo: '5' };
const curricula = 'current-curriculum';
const makeUnit = (unitKey: string, displayText: string, fields: Partial<CanonicalKnowledgeUnit> = {}): CanonicalKnowledgeUnit => ({
  unitKey, displayText, subjectId: 'fixture', curriculumId: curricula, unitId: 'unit-1', unitType: 'phrase',
  tier: 'tier1_productive', expectedSkills: ['listening'], knownTraps: [], ...fields,
});
const units = [
  makeUnit('known', 'Find it', { unitId: 'read-book', meaningBrief: 'Locate an object', sourceAnchors: [bookAnchor, bookAnchor, bookAnchor, { assetId: 'missing' }] }),
  makeUnit('weak', 'Try again', { meaningBrief: 'Repeat' }),
  makeUnit('untested', 'On the shelf', { unitId: 'unit-2',
    sourceAnchors: [{ assetId: 'shelf-book' }, { assetId: 'lesson' }, { assetId: 'episode' }, { assetId: 'teacher' }] }),
  makeUnit('fresh', 'Look around', { unitId: 'read-book', tier: 'tier2_receptive', meaningBrief: 'Search nearby', sourceAnchors: [bookAnchor] }),
  makeUnit('window-extra', 'Open the box', { tier: 'tier2_receptive' }),
];
const makeAsset = (assetId: string, localRelPath: string, mediaKind: ResourceAsset['mediaKind'], collection: string): ResourceAsset =>
  ({ assetId, localRelPath, mediaKind, collection, trustStatus: 'human_verified' });
const assets = [
  makeAsset('book pdf', 'books/F25 - A Book.pdf', 'pdf', 'book-series'),
  makeAsset('book-audio', 'audio/F25 Narration.mp3', 'audio', 'book-series'),
  makeAsset('episode', 'video/S01E09 - The Box.mp4', 'video', 'video-series'),
  makeAsset('wrong-caption', 'captions/Show.S01E09.Other.Title.srt', 'subtitle', 'video-series'),
  makeAsset('caption', 'captions/Show.S01E15.The.Box.srt', 'subtitle', 'video-series'),
  makeAsset('missing', 'missing.mp4', 'video', 'fixtures'),
  makeAsset('lesson', 'RAZ/Lesson Plan.pdf', 'pdf', 'fixtures'),
  makeAsset('teacher', 'RAZ/教案.pdf', 'pdf', 'fixtures'),
  makeAsset('shelf-book', 'books/F26 - Shelf.pdf', 'pdf', 'book-series'),
  makeAsset('linked-outside', 'outside.mp3', 'audio', 'fixtures'),
];
const works = [
  { workId: 'read-book', seriesId: 'reading', title: 'A Book', durationMs: 8 * 60_000, themeIds: ['books'], assetId: 'book pdf' },
  { workId: 'watch-episode', seriesId: 'video', title: 'The Box', durationMs: 4 * 60_000, themeIds: ['play'], assetId: 'episode' },
].map(({ assetId, ...work }) => ({
  assetId, subjectId: 'fixture', work: { ...work, order: 0, skillDimensionIds: [], strategyIds: [] },
}));
const plan: WeeklyPlan = {
  planId: 'active-plan', curriculumId: curricula, weekLabel: '2026-W05', status: 'active',
  scheduledItems: [
    { slotId: 's2', dayIndex: 2, trackId: 'video', cardId: 'watch-episode', activityType: 'watch_lesson', rationale: 'Review' },
    { slotId: 's1', dayIndex: 1, trackId: 'reading', cardId: 'read-book', activityType: 'reading_session', rationale: 'Read' },
  ],
  activeKnowledgeWindow: {
    tier1FocusKeys: ['known', 'known', 'window-extra'], tier2FreshKeys: ['fresh'], rollingReviewKeys: [], referenceTrapIds: [],
  },
};
const paperTasks = [
  { id: 'paper-5', unitId: 'unit-2', canonicalUnitKeys: ['untested'], promptText: 'Write the phrase', sourceAnchor: paperAnchor },
  { id: 'paper-6', unitId: 'unit-2', canonicalUnitKeys: ['untested'], promptText: 'Read the phrase', sourceAnchor: { ...paperAnchor, originalItemNo: '6' } },
];
const bank: BankData = {
  bankId: 'weekly', version: 'v1', title: 'Weekly Practice', meta: { curriculumId: curricula },
  questions: ['a', 'b', 'c'].map((id, index) => ({
    id, revision: 1, displayNumber: String(index + 1), type: 'single', stem: `Question ${id}`,
    options: [{ id: 'x', label: 'A', text: 'Answer' }], correctOptionIds: ['x'],
  })),
};
bank.questions[0].canonicalUnitKeys = ['known'];
bank.questions[2].stemImage = 'images/item.webp';
bank.questions[2].audio = { question: 'audio/item.mp3' };
const image = 'synthetic zip image';
const media = '/api/assets/';
const workspace = '/api/workspace/';
const review = workspace + 'review-media/';
const date = '2024-01-01T00:00:00.000Z';

test('workspace routes serve local learning data, media and practice on one origin', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-workspace-'));
  const mediaRoot = path.join(directory, 'assets');
  const reviewMediaDir = path.join(directory, 'review');
  const practiceDist = path.join(directory, 'practice');
  const database = path.join(directory, 'learner.sqlite');
  const banks = path.join(directory, 'banks');
  const paperTasksFile = path.join(directory, 'paper-tasks.json');
  const write = async (file: string, data: string | Uint8Array) => {
    const filename = path.join(directory, file);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  };
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([
    write('assets/books/F25 - A Book.pdf', 'abcdefghij'),
    write('assets/audio/F25 Narration.mp3', 'sound'),
    write('assets/video/S01E09 - The Box.mp4', 'video'),
    write('assets/captions/Show.S01E15.The.Box.srt',
      '\uFEFF1\r\n00:00:01,250 --> 00:00:03,500\r\n<i>Look here.</i>\r\nSecond line.\r\n\r\n00:01:02,000 --> 00:01:04,125\r\n<b>Found it!</b>\r\n'),
    write('outside.mp3', 'private'),
    write('review/audio/item.mp3', 'disk audio'),
    write('paper-tasks.json', JSON.stringify(paperTasks)),
    write('banks/weekly.json', JSON.stringify(bank)),
    write('banks/a-other.json', JSON.stringify({
      ...bank, bankId: 'other', meta: { curriculumId: 'another-curriculum' }, questions: [bank.questions[0]],
    })),
    write('banks/invalid.json', '{'),
    write('banks/weekly-v1.zip', zipSync({
      'questions.json': strToU8(JSON.stringify(bank)),
      'bank-manifest.json': strToU8(JSON.stringify({ formatVersion: 1, name: 'Old Name', description: 'A test bank' })),
      'images/item.webp': strToU8(image),
      'audio/item.mp3': strToU8('zip audio'),
    })),
    write('practice/index.html', '<!doctype html><script type="module" src="./assets/main.js"></script>'),
    write('practice/assets/main.js', 'console.log("practice fixture")'),
    write('practice/manifest.webmanifest', '{}'),
  ]);
  await symlink(path.join(directory, 'outside.mp3'), path.join(mediaRoot, 'outside.mp3'));
  await symlink(path.join(directory, 'paper-tasks.json'), path.join(practiceDist, 'outside.json'));
  const store = LocalDataStore.open(database);
  const { learnerId } = store.getOrCreateLocalLearner();
  writeUnitGraph(path.join(directory, 'knowledge-graph.sqlite'), units, assets, works);
  store.learnerState.saveLegacyWeeklyPlan(plan);
  store.learnerState.saveLegacyWeeklyPlan({ ...plan, planId: 'newer-draft', curriculumId: 'another-curriculum', status: 'draft', weekLabel: '2026-W06' });
  for (const [unitKey, status, nextReviewAt] of [
    ['known', 'mastered', '2099-01-01T00:00:00.000Z'],
    ['weak', 'unstable', date],
  ] as const) {
    store.learnerState.upsertDimensionalMastery({
      learnerId, unitKey, skillDimension: 'listening', status, confidence: 0.5,
      repetition: { stabilityDays: 1, reviewCount: 1, lapseCount: 0, nextReviewAt },
      distinctSuccessQuestionIds: [], evidenceIds: [], updatedAt: date,
    });
  }
  store.learnerState.appendObservation({
    observationId: 'obs-original', learnerId, unitKey: 'weak', skillDimension: 'listening',
    channel: 'paper_homework', polarity: 'confirmed_gap', note: 'Needed a hint', createdAt: date,
  });
  store.learnerState.recordMisconception({
    misconceptionId: 'wrong-word', learnerId, unitKey: 'weak', patternSummary: 'Needed a hint', sourceAnchors: [bookAnchor, { assetId: 'teacher' }],
    lastOccurredAt: date,
  });
  store.close();
  const history = openCompanionHistory(database);
  history.save({
    sessionId: 'history-entry', title: works[1].work.title, inputKind: 'web_player', mode: 'adhoc', durationMs: 1000,
    summaryForParent: 'Finished the episode', discussedTopics: [], unresolvedQuestions: [], proposedObservations: [],
  });
  history.close();

  const ffmpeg = path.join(directory, 'ffmpeg');
  await writeFile(ffmpeg, `#!/usr/bin/env node
    const fs = require('node:fs');
    fs.appendFileSync(__filename + '.calls', '1');
    fs.writeFileSync(process.argv.at(-1), 'avc1 video');
  `, { mode: 0o755 });
  const child = spawn(process.execPath, ['dist/mvp/server.js'], {
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1', KNOWLEDGE_GRAPH_DB_PATH: '', LEARNER_DB_PATH: database, LOCAL_LEARNER_ID: learnerId,
      PIPELINE_CONFIG_PATH: path.join(directory, 'pipeline-config.json'), FFMPEG_PATH: ffmpeg,
      TTS_PROVIDER: 'auto', DOUBAO_ASR_API_KEY: 'synthetic-asr', DOUBAO_TTS_API_KEY: '',
      OPENAI_TTS_BASE_URL: '', OPENAI_TTS_API_KEY: '',
      LOCAL_MEDIA_ROOT: mediaRoot, PRACTICE_BANKS_DIR: banks, PAPER_TASKS_FILE: paperTasksFile, REVIEW_MEDIA_DIR: reviewMediaDir,
      PRACTICE_APP_DIST: practiceDist, COURSE_LIBRARY_ROOT: directory, COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'),
      COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'), COURSE_INDEX_FILE: path.join(directory, 'index.json'),
    },
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  let output = '';
  let stderr = '';
  let origin: string | undefined;
  child.stderr.on('data', chunk => { stderr += chunk; });
  for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: AbortSignal.timeout(15000) })) {
    output += String(chunk);
    origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) break;
  }
  assert.ok(origin, stderr);
  const request = (route: string, init?: RequestInit) => fetch(origin + route, { signal: AbortSignal.timeout(5000), ...init });
  const json = async (route: string, status = 200, body?: object) => {
    const response = await request(route, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };

  await t.test('TTS provider and mode changes reach capabilities and companion bootstrap without restarting', async () => {
    const route = '/api/pipeline/config';
    await json(route, 400, { tts: { mode: 'invalid' } });
    await json(route, 400, { tts: { provider: 'invalid' } });
    const initial = (await json(route)).tts;
    assert.equal(initial.provider, 'auto');
    assert.equal(initial.resolvedProvider, 'doubao');
    assert.equal(initial.hasEnvApiKey, true);
    assert.ok(!JSON.stringify(initial).includes('synthetic-asr'));
    await json(route, 400, { tts: { baseUrl: 'file:///tmp' } });
    const saved = await json(route, 200, { tts: { mode: 'browser', apiKey: 'secret-tts', baseUrl: 'https://tts.example/v1/' } });
    assert.equal(saved.tts.resolvedProvider, 'openai');
    assert.equal(saved.tts.hasInlineApiKey, true);
    assert.ok(!JSON.stringify(saved).includes('secret-tts'));
    for (const [provider, mode] of [['openai', 'browser'], ['doubao', 'remote'], ['openai', 'browser']]) {
      await json(route, 200, { tts: { provider, mode } });
      await json(route, 200, { semanticMode: 'rule' });
      const { tts } = await json(route);
      assert.equal(tts.mode, mode);
      assert.equal(tts.provider, provider);
      assert.equal(tts.resolvedProvider, provider);
      assert.equal(tts.apiKeyEnv, provider === 'doubao' ? 'DOUBAO_TTS_API_KEY' : 'OPENAI_TTS_API_KEY');
      assert.equal(tts.baseUrl, 'https://tts.example/v1');
      const speech = await json('/api/speech/capabilities');
      assert.equal(speech.ttsProvider, provider);
      assert.equal(speech.remoteTTS, mode === 'remote');
      assert.equal((await json('/api/live/capabilities')).ttsAvailable, mode === 'remote');
      assert.equal((await json('/api/companion/bootstrap')).speech.remoteTTS, mode === 'remote');
    }
  });

  await t.test('overview and materials enrich the plan, resources, focus units and paper tasks', async () => {
    const overview = await json(workspace + 'overview');
    assert.equal(overview.curriculumId, curricula);
    assert.equal(overview.plan.planId, plan.planId);
    assert.deepEqual(overview.curricula, ['another-curriculum', curricula]);
    assert.deepEqual(overview.unitIds, ['read-book', 'unit-1', 'unit-2']);
    assert.deepEqual(overview.days.map((day: { dayIndex: number }) => day.dayIndex), [1, 2]);
    const [video, book] = overview.plan.scheduledItems;
    assert.equal(video.completed, true);
    assert.equal(video.asset.subtitleUrl, media + 'caption/subtitles.vtt');
    assert.equal(video.asset.transcriptUrl, media + 'caption/transcript');
    assert.equal(book.completed, false);
    assert.equal(book.slotId, 's1');
    assert.deepEqual(book.asset, {
      assetId: 'book pdf', collection: 'book-series', mediaKind: 'pdf', localRelPath: assets[0].localRelPath,
      available: true, audioAssetId: 'book-audio', audioUrl: media + 'book-audio/media', mediaUrl: media + 'book%20pdf/media',
    });
    assert.deepEqual(book.focusUnits, [{
      unitKey: 'known', displayText: 'Find it', meaningBrief: 'Locate an object', unitType: 'phrase', tier: 'tier1_productive', hitCount: 4,
    }]);
    assert.deepEqual(book.freshPhrases, [{ unitKey: 'fresh', displayText: 'Look around', meaningBrief: 'Search nearby' }]);
    assert.equal(overview.focusUnits.length, 4);
    assert.equal(overview.focusUnits.find((unit: CanonicalKnowledgeUnit) => unit.unitKey === 'weak').observationCount, 1);
    assert.equal(overview.focusUnits.find((unit: CanonicalKnowledgeUnit) => unit.unitKey === 'known').mastery[0].status, 'mastered');
    assert.equal(overview.paperTasks[0].unitLabels[0].displayText, 'On the shelf');
    assert.equal(overview.paperTasks[0].completed, false);
    assert.equal(overview.practice.bankId, bank.bankId);
    assert.equal(overview.practice.questionCount, 3);
    assert.equal(overview.practice.reviewMediaPrefix, review);
    assert.equal(overview.practice.questions[0].unitLabels[0].displayText, 'Find it');
    assert.equal(overview.practice.zipPath, '/api/practice/banks/weekly-v1.zip');
    assert.deepEqual(overview.summary, {
      totalScheduled: 2, completedScheduled: 1, tier1Total: 4, masteredCount: 1, needsReviewCount: 1,
      learningCount: 0, activeMisconceptions: 1, observationCount: 1, dueReviewCount: 1,
    });
    assert.equal((await json(workspace + 'overview?curriculumId=another-curriculum')).practice.bankId, 'other');

    const materials = await json(workspace + 'materials?trackId=reading&q=BOOK');
    assert.equal(materials.materials.length, 1);
    assert.equal(materials.materials[0].asset.audioUrl, book.asset.audioUrl);
    assert.equal((await json(workspace + 'materials?trackId=video')).materials[0].asset.subtitleUrl, video.asset.subtitleUrl);
    assert.equal((await json(workspace + 'materials?cardId=watch-episode')).materials[0].cardId, 'watch-episode');
    const byAsset = new URLSearchParams({ assetId: book.assetId });
    assert.equal((await json(workspace + 'materials?' + byAsset)).materials[0].cardId, book.cardId);
    assert.deepEqual((await json(workspace + 'materials?q=missing')).materials, []);
  });

  await t.test('ledger filters and paginates units while preserving counts and playable anchors', async () => {
    const focused = await json(workspace + 'ledger?limit=1&offset=1');
    assert.equal(focused.total, 4);
    assert.equal(focused.items[0].unitKey, 'untested');
    assert.equal(focused.limit, 1);
    assert.equal(focused.offset, 1);
    assert.deepEqual(focused.availableUnits, ['read-book', 'unit-1', 'unit-2']);
    assert.deepEqual(focused.summary, {
      total: 5, masteredCount: 1, needsReviewCount: 1, learningCount: 0, untestedCount: 3,
      activeMisconceptions: 1, observationCount: 1, dueReviewCount: 1,
    });
    const needsReview = await json(workspace + 'ledger?scope=needs_review&unitId=unit-1&skillDimension=listening&status=unstable&q=repeat');
    assert.equal(needsReview.total, 1);
    assert.equal(needsReview.items[0].misconceptions[0].sourceAnchors[0].mediaUrl, media + 'book%20pdf/media');
    assert.equal(needsReview.items[0].misconceptions[0].sourceAnchors.length, 1);
    const shelf = await json(workspace + 'ledger?scope=all&unitId=unit-2');
    assert.deepEqual(shelf.items[0].sourceAnchors.map((anchor: ResourceAsset) => anchor.assetId), ['shelf-book', 'episode']);
    const mastered = await json(workspace + 'ledger?scope=all&status=mastered');
    assert.deepEqual(mastered.items[0].sourceAnchors, [{ ...bookAnchor, localRelPath: assets[0].localRelPath, mediaKind: 'pdf', mediaUrl: media + 'book%20pdf/media' }, { assetId: 'missing', localRelPath: 'missing.mp4', mediaKind: 'video' }]);
    const expansion = await json(workspace + 'ledger?scope=expansion&limit=1000');
    assert.equal(expansion.limit, 200);
    assert.equal(expansion.total, 1);
    assert.equal(expansion.items[0].unitKey, 'fresh');
    assert.deepEqual((await json(workspace + 'ledger?skillDimension=writing')).items, []);
    await json(workspace + 'ledger?offset=-1', 400);
    await json(workspace + 'ledger?scope=invalid', 400);
  });

  await t.test('asset media handles full files, byte ranges, missing files and traversal', async () => {
    const route = media + 'book%20pdf/media';
    const full = await request(route);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('Content-Type'), 'application/pdf');
    assert.equal(full.headers.get('Content-Disposition'), 'inline');
    assert.equal(full.headers.get('Content-Length'), '10');
    assert.equal(await full.text(), 'abcdefghij');
    const partial = await request(route, { headers: { Range: 'bytes=2-4' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 2-4/10');
    assert.equal(partial.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(await partial.text(), 'cde');
    const suffix = await request(route, { headers: { Range: 'bytes=-2' } });
    assert.equal(await suffix.text(), 'ij');
    const invalid = await request(route, { headers: { Range: 'bytes=10-12' } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('Content-Range'), 'bytes */10');
    await json(media + 'no-such-id/media', 404);
    await json(media + 'missing/media', 404);
    await json(media + 'outside/media', 404);
    await json(media + 'linked-outside/media', 403);
  });

  await t.test('video conversion detects trailing mp4v, shares the cache and preserves the original', async () => {
    const source = path.join(mediaRoot, assets[2].localRelPath);
    const route = media + 'episode/media';
    await writeFile(source, 'avc1 mp4v');
    assert.equal(await (await request(route)).text(), 'avc1 mp4v');
    const original = 'x'.repeat(600_000) + 'mp4v';
    await writeFile(source, original);
    const replies = await Promise.all([request(route), request(route)]);
    for (const reply of replies) assert.equal(await reply.text(), 'avc1 video');
    const partial = await request(route, { headers: { Range: 'bytes=0-3' } });
    assert.equal(await partial.text(), 'avc1');
    assert.equal(await readFile(ffmpeg + '.calls', 'utf8'), '1');
    assert.equal(await readFile(source, 'utf8'), original);
  });

  await t.test('subtitle media converts multi-line SRT to WebVTT and numeric transcript segments', async () => {
    const vtt = await request(media + 'caption/subtitles.vtt');
    assert.equal(vtt.status, 200);
    assert.equal(vtt.headers.get('Content-Type'), 'text/vtt; charset=utf-8');
    assert.equal(await vtt.text(), 'WEBVTT\n\n00:00:01.250 --> 00:00:03.500\nLook here.\nSecond line.\n\n00:01:02.000 --> 00:01:04.125\nFound it!\n');
    assert.deepEqual(await json(media + 'caption/transcript'), { segments: [
      { start: 1.25, end: 3.5, text: 'Look here.\nSecond line.' }, { start: 62, end: 64.125, text: 'Found it!' },
    ] });
    await json(media + 'episode/transcript', 404);
  });

  await t.test('review media prefers disk and falls back to the bank ZIP', async () => {
    const audio = await request(review + 'audio/item.mp3');
    assert.equal(audio.headers.get('Content-Type'), 'audio/mpeg');
    assert.equal(await audio.text(), 'disk audio');
    const png = await request(review + 'images/item.webp');
    assert.equal(png.status, 200);
    assert.equal(png.headers.get('Content-Type'), 'image/webp');
    assert.equal(await png.text(), image);
    await json(review + 'missing.jpg', 404);
    await json(review + 'audio/..%2F..%2Foutside.mp3', 403);
  });

  await t.test('bank publishing keeps the selected questions and updates both downloadable files', async () => {
    const publish = workspace + 'review/publish-bank';
    await json(publish, 400, { bankId: 'weekly', keepQuestionIds: [] });
    await json(publish, 400, { bankId: 'weekly', keepQuestionIds: ['unknown'] });
    const released = await json(publish, 200, { bankId: 'weekly', keepQuestionIds: ['c', 'b'] });
    assert.deepEqual(released, {
      ok: true, bankId: 'weekly', version: 'v1', questionCount: 2,
      dataPath: '/api/practice/banks/weekly.json', zipPath: '/api/practice/banks/weekly-v1.zip',
    });
    const saved = await json(released.dataPath);
    assert.deepEqual(saved.questions.map((q: BankData['questions'][number]) => [q.id, q.displayNumber]), [['b', '1'], ['c', '2']]);
    const zipResponse = await request(released.zipPath);
    assert.equal(zipResponse.headers.get('Content-Type'), 'application/zip');
    const zip = unzipSync(new Uint8Array(await zipResponse.arrayBuffer()));
    assert.deepEqual(JSON.parse(strFromU8(zip['questions.json'])), saved);
    assert.deepEqual(JSON.parse(strFromU8(zip['bank-manifest.json'])), {
      formatVersion: 1, name: bank.title, description: 'A test bank', bankId: 'weekly', version: 'v1', questionCount: 2,
      resources: ['questions.json', 'images/item.webp', 'audio/item.mp3'],
    });
    assert.equal(strFromU8(zip['images/item.webp']), image);
    const created = await json(publish, 200, { bankId: 'other', keepQuestionIds: ['a'] });
    assert.equal((await request(created.zipPath)).status, 200);
    assert.equal((await json(workspace + 'overview')).practice.questionCount, 2);
  });

  await t.test('task check-ins commit observations and mastery and complete only the checked task', async () => {
    const complete = workspace + 'tasks/complete';
    await json(complete, 400, { kind: 'card', cardId: 'read-book', polarity: 'wrong' });
    await json(complete, 404, { kind: 'paper_task', taskId: 'unknown' });
    const checkIn = { kind: 'card', cardId: 'read-book', note: 'Finished independently' };
    const saved = await json(complete, 201, checkIn);
    assert.equal(saved.observation.unitKey, 'known');
    assert.equal(saved.observation.anchor.assetId, 'book pdf');
    assert.equal((await json(complete, 201, checkIn)).observation.observationId, saved.observation.observationId);
    const paper = await json(complete, 201, { kind: 'paper_task', taskId: 'paper-5' });
    assert.equal(paper.observation.channel, 'paper_homework');
    assert.deepEqual(paper.observation.anchor, paperAnchor);
    const overview = await json(workspace + 'overview');
    assert.equal(overview.summary.completedScheduled, 2);
    assert.equal(overview.summary.observationCount, 3);
    assert.deepEqual(overview.paperTasks.map((task: { completed: boolean }) => task.completed), [true, false]);
    const reloaded = LocalDataStore.open(database);
    try {
      assert.equal(reloaded.learnerState.listObservations(learnerId, { unitKey: 'known' })[0].observationId, saved.observation.observationId);
      const snapshot = await reloaded.learnerState.queryLearnerSnapshot({ learnerId });
      assert.equal(snapshot.mastery.find(row => row.conceptId === 'untested' && row.skillDimension === 'listening')?.status, 'learning');
      assert.equal(snapshot.atomProgress.find(row => row.atomId === 'read-book:material')?.status, 'external_completed');
      assert.equal(snapshot.exposedWorks.find(row => row.workId === 'read-book')?.source, 'offline_checkin');
    } finally { reloaded.close(); }

    await json(complete, 201, { kind: 'paper_task', taskId: 'paper-5', status: 'not_started' });
    const undonePaper = await json(workspace + 'overview');
    assert.equal(undonePaper.paperTasks[0].completed, false);
    assert.equal(undonePaper.summary.completedScheduled, 2);
    await json(complete, 201, { ...checkIn, status: 'not_started' });
    const undoneCard = await json(workspace + 'overview');
    assert.equal(undoneCard.plan.scheduledItems[1].completed, false);
    assert.equal(undoneCard.summary.completedScheduled, 1);
    assert.equal(undoneCard.summary.observationCount, 1);
  });

  await t.test('practice redirects and serves same-origin static files while keeping the classroom alias', async () => {
    const redirect = await request('/practice', { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('Location'), '/practice/');
    const index = await request('/practice/');
    assert.equal(index.status, 200);
    assert.equal(index.headers.get('Content-Type'), 'text/html; charset=utf-8');
    assert.match(await index.text(), /\.\/assets\/main\.js/);
    const script = await request('/practice/assets/main.js?v=1');
    assert.equal(script.headers.get('Content-Type'), 'text/javascript; charset=utf-8');
    assert.equal(await script.text(), 'console.log("practice fixture")');
    const manifest = await request('/practice/manifest.webmanifest');
    assert.equal(manifest.headers.get('Content-Type'), 'application/manifest+json');
    await json('/practice/outside.json', 403);
    await json('/practice/..%2Fpaper-tasks.json', 403);
    const indexSource = await readFile('mvp/public/index.html', 'utf8');
    assert.match(await (await request('/')).text(), /id="app"/);
    const classroomRedirect = await request('/classroom', { redirect: 'manual' });
    assert.equal(classroomRedirect.status, 302);
    assert.equal(classroomRedirect.headers.get('Location'), '/#v04');
    assert.equal(await (await request('/legacy/index.html')).text(), indexSource);
    await rename(practiceDist, practiceDist + '-moved');
    assert.match((await json('/practice/', 404)).error, /npm run build:practice/);
  });
});

test('v6 stage pack groups exercises under study atoms and refreshes unlocks', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'stage-pack-'));
  const graphPath = path.join(dir, 'graph.sqlite');
  const store = LocalDataStore.open(path.join(dir, 'state.sqlite'));
  const { learnerId } = store.getOrCreateLocalLearner();
  const entries = [
    ['raz', 'book', 'reader_text', 'read'], ['raz', 'q1', 'quiz', 'quiz'], ['raz', 'q2', 'quiz', 'quiz'],
    ['raz', 'paper', 'worksheet', 'offline_task'], ['fly', 'chapter', 'chapter_reading', 'read'],
    ['fly', 'qa', 'chapter_qa', 'quiz'], ['fly', 'clip', 'review_clip', 'review_clip'],
  ] as const;
  writeKnowledgeGraphSqlite(graphPath, {
    schemaVersion: '1.0.0', generatedAt: date, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    resourceAssets: assets.slice(0, 1), conceptAliases: [], traps: [], edges: [],
    series: [{ seriesId: curricula, subjectId: 'english', title: 'Books', genre: 'graded_reader' }],
    works: ['raz', 'fly'].map((workId, order) => ({
      workId, order, seriesId: curricula, title: order ? 'Hi, Fly Guy!' : 'RAZ', themeIds: [], skillDimensionIds: [], strategyIds: [],
    })),
    atoms: entries.map(([workId, atomId, atomType], order) => ({
      workId, atomId, atomType, order, title: atomId === 'chapter' ? 'Chapter 1' : undefined,
      origin: 'native', sourceAnchor: bookAnchor, trustStatus: 'human_verified',
    })),
    concepts: [{ conceptId: 'known', language: 'en', subtype: 'phrase', prototype: 'Find it' }],
    appearances: [{ conceptId: 'known', atomId: 'book', sourceAnchor: bookAnchor, clarity: 1, pedagogicalRole: 'systematic_teach' }],
  });
  const graphClient = SqliteKnowledgeGraphClient.open(graphPath);
  t.after(async () => { graphClient.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  await store.learnerState.saveWeeklyDelivery(learnerId, {
    plan: {
      planId: 'stage', weekLabel: plan.weekLabel, curriculumId: curricula, status: 'active', generatedAt: date,
      slots: entries.map(([workId, atomId, , activityKind]) => ({
        slotId: 'slot-' + atomId, workId, atomId, activityKind, seriesId: curricula, estimatedMinutes: 5, rationale: 'Study',
        ...(atomId === 'clip' && { taskTier: 'conditional' as const, unlockAfterAtomIds: ['chapter'] }),
      })),
    },
    lessonBriefs: [],
    assessmentSet: {
      assessmentSetId: 'set', items: ['q1', 'q2', 'qa'].map(atomId => ({
        itemId: atomId, atomId, workId: atomId === 'qa' ? 'fly' : 'raz', conceptIds: ['known'],
        unlockAfterAtomIds: atomId === 'qa' ? ['chapter'] : undefined, skillDimension: 'listening',
        interactionFormId: 'quiz', prompt: 'Find it', sourceAnchor: bookAnchor,
      })),
    },
    offlineTaskCards: [{ taskId: 'worksheet', kind: 'paper', slotId: 'slot-paper', conceptIds: ['known'],
      instructions: 'Write', sourceAnchors: [bookAnchor] }],
  });
  let checkIn: Record<string, unknown> = { kind: 'atom', atomId: 'chapter' };
  const api = createWorkspaceApi({
    getStore: () => store, graphClient, practiceBanksDir: dir, reviewMediaDir: dir, paperTasksFile: path.join(dir, 'paper.json'),
    companionHistory: { list: () => [] }, jsonBody: async () => checkIn,
    send: (res, status, body) => res.writeHead(status).end(JSON.stringify(body)),
  });
  const server = createServer((req, res) => {
    api(req, res, new URL(req.url!, 'http://localhost')).catch(error => res.writeHead(500).end(String(error)));
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const get = async (route: string, method = 'GET') => {
    const res = await fetch(`http://127.0.0.1:${address.port}${workspace}${route}`, { method });
    const body = await res.text();
    assert.equal(res.status, method === 'GET' ? 200 : 201, body);
    return JSON.parse(body);
  };
  const overview = await get('overview');
  const { primary, conditional } = overview.stagePack;
  for (const group of overview.stagePack.groups) {
    assert.ok(!('items' in group));
    assert.deepEqual(group.itemTitles, primary.filter((item: { trackId: string }) => item.trackId === group.seriesId)
      .map((item: { title: string }) => item.title));
  }
  assert.deepEqual(primary.map((i: { title: string }) => i.title), ['RAZ', 'Hi, Fly Guy! · Chapter 1']);
  assert.deepEqual(primary.map(({ companion }: { companion: { quizCount: number; offlineCount: number } }) =>
    [companion.quizCount, companion.offlineCount]), [[2, 1], [1, 0]]);
  assert.equal(overview.plan.scheduledItems.length, 3);
  assert.equal(conditional[0].unlocked, false);
  assert.equal(conditional[0].companion.quizCount, 0);
  assert.ok(!('sourceAnchors' in overview.focusUnits[0]));
  assert.equal((await get('ledger')).items[0].sourceAnchors[0].assetId, bookAnchor.assetId);
  const nav = await get('nav');
  assert.deepEqual(Object.keys(nav).sort(), ['curriculumId', 'focusUnits', 'learnerId', 'plan', 'unitIds']);
  assert.deepEqual(nav.focusUnits, [{ unitKey: 'known', unitId: 'raz' }]);
  await get('tasks/complete', 'POST');
  assert.equal((await get('overview')).stagePack.conditional[0].unlocked, true);

  const card = { kind: 'card', cardId: 'raz', workId: 'raz' };
  checkIn = { ...card, atomId: 'book' };
  const { observation } = await get('tasks/complete', 'POST');
  checkIn = { ...card, atomId: 'q1' };
  await get('tasks/complete', 'POST');
  checkIn = { ...checkIn, status: 'not_started' };
  await get('tasks/complete', 'POST');
  assert.deepEqual(store.learnerState.listObservations(learnerId).map(row => row.observationId), [observation.observationId]);
});
