import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { KnowledgeGraphPackage, TutorProfile } from '@education-software/contracts';
import { DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import { openCompanionHistory } from '../../mvp/companion-history.js';
import { companionRealtimeReadiness } from '../../mvp/companion-realtime-proxy.js';
import { createCompanionService } from '../../mvp/companion-service.js';
import { createOfflineCheckinApi } from '../../mvp/offline-checkin-api.js';
import { CourseCatalog } from '../../src/course-catalog/catalog.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const now = '2026-12-07T00:00:00.000Z';
const sourceAnchor = { assetId: 'book', quote: 'boots' };
const series: KnowledgeGraphPackage['series'] = [
  { seriesId: 'RAZ', title: 'RAZ', subjectId: 'english', genre: 'graded_reader' },
  { seriesId: 'Fly', title: 'Fly Guy', subjectId: 'english', genre: 'chapter_book' },
  { seriesId: 'TV', title: 'Video', subjectId: 'english', genre: 'authentic_video' },
];
const pkg: KnowledgeGraphPackage = {
  schemaVersion: '1.0.0', generatedAt: now, series, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
  works: series.map(({ seriesId, title }) => ({ workId: seriesId, seriesId, title, order: 1,
    themeIds: [], skillDimensionIds: [], strategyIds: [] })),
  atoms: [
    { workId: 'RAZ', atomId: 'a0', atomType: 'reader_text', order: 1, origin: 'native', trustStatus: 'human_verified', sourceAnchor },
    { workId: 'Fly', atomId: 'a1', atomType: 'chapter_reading', title: 'Chapter 1', order: 1, origin: 'native', trustStatus: 'human_verified', sourceAnchor },
    { workId: 'Fly', atomId: 'a1_qa', atomType: 'chapter_qa', order: 2, origin: 'native', trustStatus: 'human_verified', sourceAnchor },
    { workId: 'Fly', atomId: 'a1_retell', atomType: 'retell_scaffold', order: 3, origin: 'native', trustStatus: 'human_verified', sourceAnchor },
    { workId: 'Fly', atomId: 'a2', atomType: 'chapter_reading', title: 'Chapter 2', order: 4, origin: 'native', trustStatus: 'human_verified', sourceAnchor },
  ],
  concepts: [
    ...['boots', 'rain', 'coat'].map(conceptId => ({ conceptId, prototype: conceptId, subtype: 'lexeme' as const, language: 'en' })),
    { conceptId: 'en:grammar:quotation_marks', prototype: 'quotation_marks', subtype: 'grammar' as const, language: 'en' },
    { conceptId: 'en:phonics:vce_pattern', prototype: 'vce_pattern', subtype: 'phonics' as const, language: 'en' },
  ],
  conceptAliases: [{ aliasKey: 'boot', canonicalKey: 'boots' }], traps: [], edges: [], textChunks: [],
  resourceAssets: [{ assetId: 'book', collection: 'RAZ', localRelPath: 'book.pdf', mediaKind: 'pdf', trustStatus: 'human_verified' }],
  appearances: [
    { atomId: 'a0', conceptId: 'coat', pedagogicalRole: 'incidental', clarity: 1, sourceAnchor },
    { atomId: 'a0', conceptId: 'boots', pedagogicalRole: 'incidental', clarity: 1, sourceAnchor },
    { atomId: 'a0', conceptId: 'boots', pedagogicalRole: 'systematic_teach', clarity: 1, sourceAnchor },
    { atomId: 'a0', conceptId: 'rain', pedagogicalRole: 'incidental', evidenceOrigin: 'official_syllabus', clarity: 1, sourceAnchor },
    { atomId: 'a0', conceptId: 'rain', pedagogicalRole: 'systematic_teach', clarity: 1, sourceAnchor },
    { atomId: 'a0', conceptId: 'en:grammar:quotation_marks', pedagogicalRole: 'systematic_teach', evidenceOrigin: 'official_syllabus', clarity: 1, sourceAnchor },
    { atomId: 'a0', conceptId: 'en:phonics:vce_pattern', pedagogicalRole: 'systematic_teach', evidenceOrigin: 'official_syllabus', clarity: 1, sourceAnchor },
    { atomId: 'a1', conceptId: 'rain', pedagogicalRole: 'systematic_teach', clarity: 1, sourceAnchor },
    { atomId: 'a2', conceptId: 'boots', pedagogicalRole: 'systematic_teach', clarity: 1, sourceAnchor },
  ],
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'paper-checkin-'));
  const db = path.join(dir, 'learner.sqlite');
  const graphPath = path.join(dir, 'graph.sqlite');
  writeKnowledgeGraphSqlite(graphPath, pkg);
  const graph = SqliteKnowledgeGraphClient.open(graphPath);
  const store = LocalDataStore.open(db);
  const learner = store.getOrCreateLocalLearner();
  const { learnerId } = learner;
  const state = store.learnerState;
  t.after(async () => { store.close(); graph.close(); await rm(dir, { recursive: true, force: true }); });
  await state.saveWeeklyDelivery(learnerId, {
    plan: { planId: 'week', curriculumId: 'english', weekLabel: '2026-W50', generatedAt: now, status: 'active',
      slots: [{ slotId: 'reading', workId: 'RAZ', seriesId: 'RAZ', atomId: 'a0', estimatedMinutes: 5,
        activityKind: 'teach', rationale: 'Practice', taskTier: 'primary' }] },
    lessonBriefs: [], assessmentSet: { assessmentSetId: 'checks', items: [] }, offlineTaskCards: [],
  });
  const enqueueIfNeeded = t.mock.fn();
  const deps = { getStore: () => store, getGraph: () => graph };
  async function request(query: string, body?: Record<string, unknown>) {
    let result;
    const api = createOfflineCheckinApi({ ...deps, diagnosisDispatcher: { enqueueIfNeeded }, jsonBody: async () => body!,
      send: (_, status, data) => { assert.equal(status, body ? 201 : 200); result = JSON.stringify(data); } });
    const url = new URL('/api/offline/' + (body ? 'paper-read-checkin' : 'work-bubble-sheet?' + query), 'http://localhost');
    assert.ok(await api({ method: body ? 'POST' : 'GET' } as IncomingMessage, {} as ServerResponse, url));
    return JSON.parse(result!);
  }
  return { db, deps, learner, learnerId, state, enqueueIfNeeded, get: request, post: (body: Record<string, unknown>) => request('', body) };
}

test('shelf prioritizes active paper works and filters by series and title', async t => {
  const { get } = await fixture(t);
  const { works, series } = await get('');
  assert.equal(series.length, 2);
  assert.deepEqual(works.map((w: GraphRow) => [w.title, w.inActiveStage]), [['RAZ', true], ['Fly Guy', false]]);
  assert.equal((await get('seriesId=Fly&q=GUY')).works[0].workId, 'Fly');
  assert.equal((await get('seriesId=RAZ&q=guy')).works.length, 0);
});

type GraphRow = { title: string; inActiveStage: boolean };

test('sheet ranks unique concepts, shows mastery and links to the selected chapter or slot', async t => {
  const { get, state, learnerId } = await fixture(t);
  state.upsertDimensionalMastery({ learnerId, unitKey: 'boots', skillDimension: 'decoding_reading', status: 'mastered',
    confidence: 1, repetition: { stabilityDays: 1, reviewCount: 1, lapseCount: 0, nextReviewAt: now },
    distinctSuccessQuestionIds: [], evidenceIds: [], updatedAt: now });
  const sheet = await get('workId=RAZ');
  assert.deepEqual(sheet.bubbles.map((b: { conceptId: string }) => b.conceptId), ['rain', 'boots', 'coat']);
  assert.equal(sheet.bubbles[0].source, 'official_syllabus');
  assert.equal(sheet.bubbles[0].pedagogicalRole, 'systematic_teach');
  assert.equal(sheet.bubbles[1].pedagogicalRole, 'systematic_teach');
  assert.equal(sheet.bubbles[1].masteryStatus, 'mastered');
  const url = new URL(sheet.companionQuickCheckUrl, 'http://localhost');
  assert.equal(url.pathname, '/companion.html');
  assert.deepEqual(Object.fromEntries(url.searchParams), { mode: 'planned', inputKind: 'camera', workId: 'RAZ',
    atomId: 'a0', slotId: 'reading', title: 'RAZ', seriesId: 'RAZ' });
  const flySheet = await get('workId=Fly');
  assert.deepEqual(flySheet.atoms.map((a: { atomId: string }) => a.atomId), ['a1', 'a2']);
  assert.equal(flySheet.bubbles[0].conceptId, 'rain');
  const chapter = await get('workId=Fly&atomId=a2');
  assert.equal(chapter.bubbles.length, 1);
  assert.equal(chapter.bubbles[0].conceptId, 'boots');
  assert.match(chapter.companionQuickCheckUrl, /atomId=a2/);
  await assert.rejects(get('workId=missing'), { statusCode: 404 });
  await assert.rejects(get('workId=Fly&atomId=a0'), { statusCode: 400 });
});

test('check-in validates before writing and dispatches only canonical stuck observations', async t => {
  const { post, get, state, learnerId, enqueueIfNeeded } = await fixture(t);
  await assert.rejects(post({ workId: 'missing' }), { statusCode: 404 });
  for (const invalid of [{ atomId: 'a2' }, { stuckConceptIds: ['boots', 'missing'] }, { stuckConceptIds: [''] },
    { completedAt: 'invalid' }, { note: 1 }, { stuckPolarity: 'positive_signal' }]) {
    await assert.rejects(post({ workId: 'RAZ', ...invalid }), { statusCode: 400 });
  }
  assert.equal((await state.queryLearnerSnapshot({ learnerId })).atomProgress.length, 0);
  const result = await post({ workId: 'RAZ', stuckConceptIds: ['boot', 'boots', 'boots'], completedAt: '2026-12-07T08:00:00+08:00' });
  assert.equal(result.recordedStuckCount, 1);
  const snapshot = await state.queryLearnerSnapshot({ learnerId });
  assert.equal(snapshot.atomProgress[0].status, 'completed');
  assert.equal(snapshot.atomProgress[0].atomId, 'a0');
  assert.equal(snapshot.exposedWorks[0].source, 'offline_checkin');
  assert.equal(snapshot.exposedWorks[0].exposedAt, now);
  const [obs] = state.listObservations(learnerId);
  assert.deepEqual(result.observationIds, [obs.observationId]);
  assert.deepEqual([obs.channel, obs.skillDimension, obs.verificationAspect, obs.independence],
    ['paper_homework', 'decoding_reading', 'decoding', 'hinted']);
  assert.deepEqual(enqueueIfNeeded.mock.calls[0].arguments, [learnerId, [{ conceptId: 'boots', atomId: 'a0',
    skillDimension: 'decoding_reading', polarity: 'hesitation_or_hint', independence: 'hinted', note: '纸书《RAZ》卡壳点选' }]]);
  assert.equal((await post({ workId: 'Fly', stuckConceptIds: [] })).recordedStuckCount, 0);
  assert.equal(state.listObservations(learnerId).length, 1);
  assert.equal(enqueueIfNeeded.mock.callCount(), 1);
  assert.equal((await get('workId=Fly')).selectedAtomId, 'a2');
  const fly = (await get('seriesId=Fly')).works[0];
  assert.ok(fly.exposed);
  assert.equal(fly.completedAtomCount, 1);
});

test('camera alignment builds a planned lesson and injects stuck words from paper check-in', async t => {
  const { post, db, deps, learner, state } = await fixture(t);
  const { workId, atomId, checkinId, companionQuickCheckUrl } = await post({ workId: 'Fly', atomId: 'a2', stuckConceptIds: ['boots'] });
  assert.ok(checkinId);
  assert.doesNotMatch(companionQuickCheckUrl, /slotId=/);
  assert.match(companionQuickCheckUrl, /checkinId=/);
  const history = openCompanionHistory(db);
  try {
    const tutorProfile: TutorProfile = JSON.parse(await readFile('profiles/tutors/primary-math-lower-grades.v1.json', 'utf8'));
    const service = createCompanionService({
      controlPlane: createCompanionControlPlane(deps), courseCatalog: new CourseCatalog(), tutorProfile,
      learnerState: state, readLearner: () => learner, readStoredCourses: () => [], graphClient: deps.getGraph(), history,
      speech: { remoteTTS: false, remoteStreamingASR: false, remoteBufferedASR: false, browserFallback: false },
      realtime: companionRealtimeReadiness({}),
    });
    const result = await service.align({ inputKind: 'camera', mode: 'planned', scenePreset: 'watch_lesson', workId, atomId, checkinId });
    assert.equal(result.workId, 'Fly');
    assert.equal(result.atomId, 'a2');
    assert.match(result.staticPrefix, /Fly Guy/);
    assert.match(result.staticPrefix, /boots/);
    assert.match(result.dynamicSuffix, /本次纸书刚标记卡壳词.*boots/);
  } finally {
    history.close();
  }
});
