import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { KnowledgeGraphPackage } from '@education-software/contracts';
import {
  DEFAULT_ENGLISH_TAXONOMIES,
  SqliteKnowledgeGraphClient,
  writeKnowledgeGraphSqlite,
} from '@education-software/knowledge-graph';
import {
  computeModalityCalibration,
  getStageCatalog,
  searchCurriculum,
} from '../../mvp/curriculum-catalog-service.js';
import { createV2Api } from '../../mvp/v2-api.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const DATE = '2026-01-01T00:00:00.000Z';

function buildEnglishFixture(): KnowledgeGraphPackage {
  const series: KnowledgeGraphPackage['series'] = [
    { seriesId: 'series:pu1', subjectId: 'english', title: 'Power Up 1', genre: 'structured_textbook' },
    { seriesId: 'series:raz_f', subjectId: 'english', title: 'Reading A-Z Level F', genre: 'graded_reader' },
    { seriesId: 'series:peppa_s1', subjectId: 'english', title: 'Peppa Pig Season 1', genre: 'authentic_video' },
    { seriesId: 'series:peppa_s2', subjectId: 'english', title: 'Peppa Pig Season 2', genre: 'authentic_video' },
    { seriesId: 'series:flyguy', subjectId: 'english', title: 'Fly Guy', genre: 'graded_reader' },
    { seriesId: 'series:math_g1', subjectId: 'math', title: '一年级数学', genre: 'structured_textbook' },
    { seriesId: 'series:poetry_1', subjectId: 'classical_poetry', title: '古诗启蒙', genre: 'graded_reader' },
  ];

  const works: KnowledgeGraphPackage['works'] = series.map((s, idx) => ({
    workId: `work_${idx}`,
    seriesId: s.seriesId,
    title: `${s.title} #1`,
    order: 1,
    themeIds: [],
    skillDimensionIds: [],
    strategyIds: [],
  }));

  const atoms: KnowledgeGraphPackage['atoms'] = works.map((w, idx) => ({
    atomId: `atom_${idx}`,
    workId: w.workId,
    atomType: 'reader_text',
    order: 1,
    origin: 'native',
    trustStatus: 'human_verified',
    skillDimensionIds: ['decoding_reading'],
    sourceAnchor: { assetId: 'asset_1', originalItemNo: '1' },
  }));

  return {
    schemaVersion: '1.0.0',
    generatedAt: DATE,
    taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    resourceAssets: [
      { assetId: 'asset_1', collection: 'books', mediaKind: 'pdf', localRelPath: 'a.pdf', trustStatus: 'human_verified' },
    ],
    series,
    works,
    atoms,
    concepts: [
      { conceptId: 'cat', language: 'en', subtype: 'lexeme', prototype: 'cat', displayText: 'cat', meaningBrief: '猫' },
    ],
    appearances: [
      { atomId: 'atom_0', conceptId: 'cat', pedagogicalRole: 'systematic_teach', clarity: 1, sourceAnchor: { assetId: 'asset_1' } },
    ],
    conceptAliases: [],
    traps: [],
    edges: [],
  };
}

function setupHarness(t: test.TestContext) {
  const pkg = buildEnglishFixture();
  const graph = new SqliteKnowledgeGraphClient(writeKnowledgeGraphSqlite(':memory:', pkg));
  const store = LocalDataStore.open(':memory:');
  t.after(() => {
    graph.close();
    store.close();
  });
  const { learnerId } = store.getOrCreateLocalLearner();
  return { graph, store, state: store.learnerState, learnerId };
}

test('stage-catalog: 8 English stageGroups, defaultStageGroup, family grouping, and partial subUnits', async t => {
  const { graph, state, learnerId } = setupHarness(t);

  const catalog = await getStageCatalog({ graph, state, learnerId, subjectId: 'english' });
  assert.equal(catalog.supported, true);
  assert.deepEqual(
    catalog.stageGroups.map(sg => sg.id),
    ['stage_r1', 'stage_r2', 'stage_r3', 'stage_r4', 'stage_r5', 'stage_r6', 'stage_r7', 'stage_r8'],
  );
  assert.equal(catalog.stageGroups[0].label, 'Pre-A1 启蒙 · R1');
  assert.equal(catalog.stageGroups[0].subLabel, '0–160L');
  assert.equal(catalog.stageGroups[1].label, 'Pre-A1 进阶 · R2');
  assert.equal(catalog.stageGroups[4].label, 'B1 基础 · R5');
  assert.equal(catalog.stageGroups[5].label, 'B1 进阶 · R6');
  assert.equal(catalog.stageGroups[7].label, 'C1–C2 · R8');
  assert.equal(catalog.stageGroups[7].subLabel, '1320L+');

  // Default stage lands on stage_r2 for pu1 + raz_f + peppa_s1/s2 + flyguy
  assert.equal(catalog.defaultStageGroup, 'stage_r2');
  assert.equal(catalog.activeStageGroup, 'stage_r2');
  assert.equal(catalog.stageGroups[1].isCurrentFocus, true);
  assert.equal(catalog.stageGroups[1].localCount, 4); // pu1, raz_f, flyguy, peppa family

  const mainTrack = catalog.tracks.find(tr => tr.trackId === 'main_course')!;
  const readTrack = catalog.tracks.find(tr => tr.trackId === 'reading')!;
  const avTrack = catalog.tracks.find(tr => tr.trackId === 'audiovisual')!;

  // Track 1: single-level pu1 stays kind='series'
  assert.equal(mainTrack.localGroups.length, 1);
  assert.equal(mainTrack.localGroups[0].kind, 'series');
  assert.equal(mainTrack.localGroups[0].series.seriesId, 'series:pu1');
  assert.deepEqual(mainTrack.filterOptions, []);

  // Track 2: raz_f and flyguy are distinct kind='series' cards
  assert.deepEqual(
    readTrack.localGroups.map(g => (g.kind === 'series' ? g.series.seriesId : g.familyKey)).sort(),
    ['series:flyguy', 'series:raz_f'],
  );
  const flyGuyGroup = readTrack.localGroups.find(g => g.kind === 'series' && g.series.seriesId === 'series:flyguy')!;
  assert.deepEqual(flyGuyGroup.crossStageLabels, ['R2', 'R3']);

  // Track 3: peppa_s1 + peppa_s2 merge into 1 family card with 2 seasons
  assert.equal(avTrack.localGroups.length, 1);
  const peppaFamily = avTrack.localGroups[0];
  assert.equal(peppaFamily.kind, 'family');
  assert.equal(peppaFamily.referenceNodeId, 'ip_peppa_pig');
  assert.equal(peppaFamily.totalCount, 2);
  assert.deepEqual(peppaFamily.seasons.map(s => s.seriesId), ['series:peppa_s1', 'series:peppa_s2']);

  // Partial local coverage subUnits: raz_grade1_early keeps F=local and D/E/G=missing
  const razRef = readTrack.referenceItems.find(item => item.nodeId === 'raz_grade1_early');
  assert.ok(razRef);
  assert.deepEqual(razRef.localCoverage, { matched: 1, total: 4 });
  assert.deepEqual(
    razRef.subUnits?.map(u => [u.key, u.status, u.localSeriesId ?? null]),
    [
      ['D', 'missing', null],
      ['E', 'missing', null],
      ['F', 'local', 'series:raz_f'],
      ['G', 'missing', null],
    ],
  );

  // 1-to-1 standalone works already local are hidden from referenceItems
  assert.equal(avTrack.referenceItems.some(item => item.nodeId === 'ip_peppa_pig'), false);
  assert.equal(readTrack.referenceItems.some(item => item.nodeId === 'ip_fly_guy'), false);

  // Track 1 featured ordering: exam first
  assert.equal(mainTrack.referenceItems[0].category, 'exam');
  assert.equal(mainTrack.referenceItems[0].roleTag, '考级标尺');

  // Track 1 B1 tier filtering: R5 includes base/full (power_up_b1), R6 includes plus/full (think_b1_plus)
  const r5 = await getStageCatalog({ graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r5' });
  const r6 = await getStageCatalog({ graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r6' });
  const r5MainIds = new Set(r5.tracks[0].referenceItems.map(i => i.nodeId));
  const r6MainIds = new Set(r6.tracks[0].referenceItems.map(i => i.nodeId));
  assert.equal(r5MainIds.has('power_up_b1'), true);
  assert.equal(r5MainIds.has('think_b1_plus'), false);
  assert.equal(r6MainIds.has('think_b1_plus'), true);
  assert.equal(r6MainIds.has('power_up_b1'), false);
  assert.equal(r5MainIds.has('exam_pet'), true);
  assert.equal(r6MainIds.has('exam_pet'), true);
});

test('stage-catalog: modality shift toggle visibly moves audiovisual works across R2/R3/R4', async t => {
  const { graph, state, learnerId } = setupHarness(t);

  const r3On = await getStageCatalog({
    graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r3', applyModalityShift: true,
  });
  const r3Off = await getStageCatalog({
    graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r3', applyModalityShift: false,
  });

  const avR3On = r3On.tracks.find(tr => tr.trackId === 'audiovisual')!;
  const avR3Off = r3Off.tracks.find(tr => tr.trackId === 'audiovisual')!;

  // With modality shift ON (-100L), lf_5 & ip_magic_school_bus drop into R3; ip_peppa_pig stays solely in R2
  assert.equal(avR3On.referenceItems.some(i => i.nodeId === 'lf_5'), true);
  assert.equal(avR3On.referenceItems.some(i => i.nodeId === 'ip_magic_school_bus'), true);
  assert.equal(avR3On.localGroups.some(g => g.kind === 'family' && g.referenceNodeId === 'ip_peppa_pig'), false);

  // With modality shift OFF (objective Lexile), lf_5 & ip_magic_school_bus move out of R3 to R4, while Peppa enters R3
  assert.equal(avR3Off.referenceItems.some(i => i.nodeId === 'lf_5'), false);
  assert.equal(avR3Off.referenceItems.some(i => i.nodeId === 'ip_magic_school_bus'), false);
  assert.equal(avR3Off.localGroups.some(g => g.kind === 'family' && g.referenceNodeId === 'ip_peppa_pig'), true);

  const r4Off = await getStageCatalog({
    graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r4', applyModalityShift: false,
  });
  const avR4Off = r4Off.tracks.find(tr => tr.trackId === 'audiovisual')!;
  assert.equal(avR4Off.referenceItems.some(i => i.nodeId === 'lf_5'), true);
  assert.equal(avR4Off.referenceItems.some(i => i.nodeId === 'ip_magic_school_bus'), true);
});

test('stage-catalog: includeNext deduplicates cross-stage items and separates local vs reference', async t => {
  const { graph, state, learnerId } = setupHarness(t);

  const catalog = await getStageCatalog({
    graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r2', includeNext: true,
  });
  assert.equal(catalog.nextStageGroupId, 'stage_r3');

  const readTrack = catalog.tracks.find(tr => tr.trackId === 'reading')!;
  const avTrack = catalog.tracks.find(tr => tr.trackId === 'audiovisual')!;

  // flyguy is already in stage_r2 localGroups -> deduplicated out of nextStageLocalGroups
  assert.equal(readTrack.localGroups.some(g => g.kind === 'series' && g.series.seriesId === 'series:flyguy'), true);
  assert.equal(readTrack.nextStageLocalGroups.some(g => g.kind === 'series' && g.series.seriesId === 'series:flyguy'), false);

  // lf_4 spans R2 & R3 -> already in stage_r2 referenceItems, deduplicated out of nextStageReferenceItems
  assert.equal(avTrack.referenceItems.some(i => i.nodeId === 'lf_4'), true);
  assert.equal(avTrack.nextStageReferenceItems.some(i => i.nodeId === 'lf_4'), false);
  // lf_5 is new in R3 -> present in nextStageReferenceItems
  assert.equal(avTrack.nextStageReferenceItems.some(i => i.nodeId === 'lf_5'), true);
  // Reading nextStageReferenceItems includes R3-only works like ip_mercy_watson
  assert.equal(readTrack.nextStageReferenceItems.some(i => i.nodeId === 'ip_mercy_watson'), true);

  // localOnly=true hides referenceItems & nextStageReferenceItems
  const localOnly = await getStageCatalog({
    graph, state, learnerId, subjectId: 'english', stageGroup: 'stage_r2', includeNext: true, localOnly: true,
  });
  assert.ok(localOnly.tracks.every(tr => tr.referenceItems.length === 0 && tr.nextStageReferenceItems.length === 0));

  // stageGroup='all' returns all local groups with empty referenceItems
  const all = await getStageCatalog({ graph, state, learnerId, subjectId: 'english', stageGroup: 'all' });
  assert.equal(all.activeStageGroup, 'all');
  assert.ok(all.tracks.every(tr => tr.referenceItems.length === 0 && tr.nextStageReferenceItems.length === 0));
  const totalAllLocal = all.tracks.reduce((sum, tr) => sum + tr.localGroups.length, 0);
  assert.equal(totalAllLocal, 4);
});

test('searchCurriculum: fuzzy Chinese/English queries and series+level combo parsing', async t => {
  const { graph } = setupHarness(t);

  const jttw = await searchCurriculum({ graph, subjectId: 'english', q: '西游', applyModalityShift: true });
  assert.equal(jttw.results[0].nodeId, 'lf_journey_to_the_west');
  assert.equal(jttw.results[0].parentNodeId, 'lf_5');
  assert.equal(jttw.results[0].primaryStageGroup, 'stage_r3');
  assert.equal(jttw.results[0].trackId, 'audiovisual');

  const jttwObj = await searchCurriculum({ graph, subjectId: 'english', q: '西游', applyModalityShift: false });
  assert.equal(jttwObj.results[0].primaryStageGroup, 'stage_r4');

  const treehouse = await searchCurriculum({ graph, subjectId: 'english', q: '树屋' });
  assert.equal(treehouse.results[0].nodeId, 'ip_magic_tree_house');
  assert.equal(treehouse.results[0].primaryStageGroup, 'stage_r3');
  assert.deepEqual(treehouse.results[0].matchedStageGroups, ['stage_r3', 'stage_r4']);

  const razK = await searchCurriculum({ graph, subjectId: 'english', q: 'RAZ K' });
  assert.equal(razK.results[0].nodeId, 'raz_grade2');
  assert.equal(razK.results[0].targetLevel, 'K');
  assert.equal(razK.results[0].primaryStageGroup, 'stage_r4');

  const pu2 = await searchCurriculum({ graph, subjectId: 'english', q: 'PU 2' });
  assert.equal(pu2.results[0].nodeId, 'power_up_a1');
  assert.equal(pu2.results[0].targetLevel, '2');
  assert.equal(pu2.results[0].primaryStageGroup, 'stage_r3');
  assert.equal(pu2.results[0].trackId, 'main_course');

  const mercy = await searchCurriculum({ graph, subjectId: 'english', q: '小猪梅西' });
  assert.equal(mercy.results[0].nodeId, 'ip_mercy_watson');
  assert.equal(mercy.results[0].primaryStageGroup, 'stage_r3');
  assert.equal(mercy.results[0].trackId, 'reading');

  const lf5 = await searchCurriculum({ graph, subjectId: 'english', q: '小狐狸 5' });
  assert.equal(lf5.results[0].nodeId, 'lf_5');
  assert.equal(lf5.results[0].targetLevel, '5');
  assert.equal(lf5.results[0].primaryStageGroup, 'stage_r3');
});

test('non-configured subjects (math, classical_poetry) return supported=false cleanly', async t => {
  const { graph, state, learnerId } = setupHarness(t);

  for (const subjectId of ['math', 'classical_poetry']) {
    const catalog = await getStageCatalog({ graph, state, learnerId, subjectId });
    assert.equal(catalog.supported, false);
    assert.equal(catalog.defaultStageGroup, 'all');
    assert.equal(catalog.activeStageGroup, 'all');
    assert.deepEqual(catalog.stageGroups, []);
    assert.deepEqual(catalog.tracks, []);
    assert.equal(catalog.unmappedLocal.length, 1);

    const search = await searchCurriculum({ graph, subjectId, q: '数学' });
    assert.equal(search.supported, false);
    assert.deepEqual(search.results, []);
  }
});

test('HTTP v2-api routes: stage-catalog, search, home & playlists referenceAlignmentSummary', async t => {
  const { graph, store } = setupHarness(t);
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const v2Api = createV2Api({
    getGraph: () => graph,
    getStore: () => store,
    getCompanionService: () => { throw new Error('unused'); },
    jsonBody: async () => ({}),
    send,
    pipelineApi: { providers: () => ({ llm: { ready: false }, vision: { ready: false } }) } as never,
    offlineCheckinApi: (async () => {}) as never,
    advisorChat: async () => {},
    speak: async () => {},
    transcribe: async () => '',
    practiceBanksDir: '/tmp',
    readerPacksDir: '/tmp',
  });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    try {
      await v2Api(req, res, url);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      send(res, code, { error: (err as Error).message });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const get = async (path: string, expectedStatus = 200) => {
    const res = await fetch(origin + path);
    assert.equal(res.status, expectedStatus, path);
    return res.json();
  };

  const stageRes = await get('/api/v2/curriculum/stage-catalog?subjectId=english&stage=stage_r2&includeNext=1');
  assert.equal(stageRes.supported, true);
  assert.equal(stageRes.activeStageGroup, 'stage_r2');
  assert.equal(stageRes.nextStageGroupId, 'stage_r3');

  const searchRes = await get('/api/v2/curriculum/search?subjectId=english&q=' + encodeURIComponent('神奇校车') + '&applyModalityShift=true');
  assert.equal(searchRes.results[0].nodeId, 'ip_magic_school_bus');
  assert.equal(searchRes.results[0].primaryStageGroup, 'stage_r3');

  const home = await get('/api/v2/subjects/english/home');
  const playlists = await get('/api/v2/subjects/english/playlists');
  const allCards = [...playlists.active, ...playlists.paused, ...playlists.available];

  const razCard = allCards.find((c: { seriesId: string }) => c.seriesId === 'series:raz_f');
  assert.ok(razCard?.referenceAlignmentSummary);
  assert.equal(razCard.referenceAlignmentSummary.stageGroupId, 'stage_r2');
  assert.equal(razCard.referenceAlignmentSummary.matchedSpecificLevel, 'F');
  assert.equal(razCard.referenceAlignmentSummary.nextStageGroupId, 'stage_r2');
  assert.equal(razCard.referenceAlignmentSummary.nextNodeLabel, 'Reading A-Z G');

  const pu1Card = home.activeMaterials.find((c: { seriesId: string }) => c.seriesId === 'series:pu1');
  assert.ok(pu1Card?.referenceAlignmentSummary);
  assert.equal(pu1Card.referenceAlignmentSummary.stageGroupId, 'stage_r2');
  assert.equal(pu1Card.referenceAlignmentSummary.matchedSpecificLevel, '1');
  assert.equal(pu1Card.referenceAlignmentSummary.bandPosition, 'high');
  assert.equal(pu1Card.referenceAlignmentSummary.nextStageGroupId, 'stage_r3');
  assert.equal(pu1Card.referenceAlignmentSummary.nextNodeId, 'power_up_a1');
});

test('computeModalityCalibration enforces >=5 evaluated samples and >=20% gap', () => {
  const row = (read: 'mastered' | 'unstable' | 'unknown' | 'na', listen: 'mastered' | 'unstable' | 'unknown' | 'na') => ({
    dimStates: { decoding_reading: read, listening_comprehension: listen },
  });

  // <5 samples -> false even with 100% gap
  const small = computeModalityCalibration({
    conceptMatrix: {
      rows: [
        row('mastered', 'unstable'),
        row('mastered', 'unstable'),
        row('mastered', 'unstable'),
        row('mastered', 'unstable'),
        row('mastered', 'unknown'), // excluded
      ],
    },
  });
  assert.equal(small.calibrated, false);
  assert.equal(small.sampleCount, 4);
  assert.equal(small.suggestedOverride, undefined);

  // >=5 samples with exact 20% gap (3/5=60% vs 2/5=40%) -> true
  const exactThreshold = computeModalityCalibration({
    conceptMatrix: {
      rows: [
        row('mastered', 'mastered'),
        row('mastered', 'mastered'),
        row('mastered', 'unstable'),
        row('unstable', 'unstable'),
        row('unstable', 'unstable'),
      ],
    },
  });
  assert.equal(exactThreshold.calibrated, true);
  assert.equal(exactThreshold.sampleCount, 5);
  assert.deepEqual(exactThreshold.suggestedOverride, { audiovisual: 0, audio_only: 0 });
  assert.ok(exactThreshold.calibrationReason && exactThreshold.calibrationReason.includes('0L'));

  // >=5 samples with <20% gap (3/6=50% vs 2/6=33.3% -> 16.7%) -> false
  const belowGap = computeModalityCalibration({
    conceptMatrix: {
      rows: [
        row('mastered', 'mastered'),
        row('mastered', 'mastered'),
        row('mastered', 'unstable'),
        row('unstable', 'unstable'),
        row('unstable', 'unstable'),
        row('unstable', 'unstable'),
      ],
    },
  });
  assert.equal(belowGap.calibrated, false);
  assert.equal(belowGap.sampleCount, 6);
});

function buildMultiWorkFixture(spec: Array<{
  seriesId: string;
  title: string;
  genre: KnowledgeGraphPackage['series'][number]['genre'];
  workIds: string[];
  lessonIds?: string[];
}>): KnowledgeGraphPackage {
  const series: KnowledgeGraphPackage['series'] = spec.map(({ seriesId, title, genre }) => ({
    seriesId,
    subjectId: 'english',
    title,
    genre,
  }));
  const works: KnowledgeGraphPackage['works'] = [];
  const atoms: KnowledgeGraphPackage['atoms'] = [];
  const lessons: NonNullable<KnowledgeGraphPackage['lessons']> = [];

  for (const s of spec) {
    s.workIds.forEach((workId, idx) => {
      works.push({
        workId,
        seriesId: s.seriesId,
        title: `${s.title} #${idx + 1}`,
        order: idx + 1,
        themeIds: [],
        skillDimensionIds: [],
        strategyIds: [],
      });
      if (s.lessonIds?.length) {
        s.lessonIds.forEach((lessonId, lIdx) => {
          const atomId = `atom_${lessonId}`;
          atoms.push({
            atomId,
            workId,
            atomType: 'lecture_segment',
            order: lIdx + 1,
            origin: 'native',
            trustStatus: 'human_verified',
            skillDimensionIds: ['decoding_reading'],
            sourceAnchor: { assetId: 'asset_1', originalItemNo: String(lIdx + 1) },
          });
          lessons.push({
            lessonId,
            seriesId: s.seriesId,
            workId,
            unitId: workId,
            unitTitle: `${s.title} Unit ${idx + 1}`,
            sectionGroupId: `${workId}_sec`,
            lessonRole: 'main_lecture',
            title: `Lesson ${lIdx + 1}`,
            order: lIdx + 1,
            primaryAtomId: atomId,
            conceptIds: ['cat'],
          });
        });
      } else {
        atoms.push({
          atomId: `atom_${workId}`,
          workId,
          atomType: 'reader_text',
          order: 1,
          origin: 'native',
          trustStatus: 'human_verified',
          skillDimensionIds: ['decoding_reading'],
          sourceAnchor: { assetId: 'asset_1', originalItemNo: '1' },
        });
      }
    });
  }

  return {
    schemaVersion: '1.0.0',
    generatedAt: DATE,
    taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    resourceAssets: [
      { assetId: 'asset_1', collection: 'books', mediaKind: 'pdf', localRelPath: 'a.pdf', trustStatus: 'human_verified' },
    ],
    series,
    works,
    atoms,
    lessons,
    concepts: [
      { conceptId: 'cat', language: 'en', subtype: 'lexeme', prototype: 'cat', displayText: 'cat', meaningBrief: '猫' },
    ],
    appearances: atoms[0]
      ? [{ atomId: atoms[0].atomId, conceptId: 'cat', pedagogicalRole: 'systematic_teach', clarity: 1, sourceAnchor: { assetId: 'asset_1' } }]
      : [],
    conceptAliases: [],
    traps: [],
    edges: [],
  };
}

async function setupApiHarness(t: test.TestContext, pkg: KnowledgeGraphPackage) {
  const graph = new SqliteKnowledgeGraphClient(writeKnowledgeGraphSqlite(':memory:', pkg));
  const store = LocalDataStore.open(':memory:');
  const { learnerId } = store.getOrCreateLocalLearner();
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const jsonBody = async (req: IncomingMessage) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };
  const v2Api = createV2Api({
    getGraph: () => graph,
    getStore: () => store,
    getCompanionService: () => { throw new Error('unused'); },
    jsonBody,
    send,
    pipelineApi: { providers: () => ({ llm: { ready: false }, vision: { ready: false } }) } as never,
    offlineCheckinApi: (async () => {}) as never,
    advisorChat: async () => {},
    speak: async () => {},
    transcribe: async () => '',
    practiceBanksDir: '/tmp',
    readerPacksDir: '/tmp',
  });
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    try {
      await v2Api(req, res, url);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      send(res, code, { error: (err as Error).message });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    graph.close();
    store.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reqJson = async (path: string, init?: { method?: string; body?: unknown }, expectedStatus = 200) => {
    const res = await fetch(origin + path, {
      method: init?.method ?? 'GET',
      headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    assert.equal(res.status, expectedStatus, `${init?.method ?? 'GET'} ${path}: ${text}`);
    return JSON.parse(text);
  };
  return { graph, store, state: store.learnerState, learnerId, reqJson };
}

test('full-catalog real progress, completed archiving, and referenceItems non-leakage', async t => {
  const pkg = buildMultiWorkFixture([
    { seriesId: 'series:pu1', title: 'Power Up 1', genre: 'structured_textbook', workIds: ['pu1_u1'], lessonIds: ['pu1_l1', 'pu1_l2'] },
    { seriesId: 'series:raz_f', title: 'Reading A-Z Level F', genre: 'graded_reader', workIds: ['raz_f_1', 'raz_f_2', 'raz_f_3'] },
    { seriesId: 'series:flyguy', title: 'Fly Guy', genre: 'graded_reader', workIds: ['fg_1', 'fg_2'] },
    { seriesId: 'series:peppa_s1', title: 'Peppa Pig Season 1', genre: 'authentic_video', workIds: ['p1_1'] },
    { seriesId: 'series:peppa_s2', title: 'Peppa Pig Season 2', genre: 'authentic_video', workIds: ['p2_1'] },
  ]);
  const { state, learnerId, reqJson } = await setupApiHarness(t, pkg);

  // Queue only 1 of 3 works in raz_f and complete it -> partial real progress (1/3), NOT archived
  await reqJson('/api/v2/subjects/english/playlists/series:raz_f', {
    method: 'PATCH',
    body: { addWorkIds: ['raz_f_1'], status: 'active', expectedVersion: 0 },
  });
  await state.recordCompletion(
    { learnerId, seriesId: 'series:raz_f', workId: 'raz_f_1', atomId: 'atom_raz_f_1', status: 'completed', updatedAt: DATE },
    { learnerId, seriesId: 'series:raz_f', workId: 'raz_f_1', exposedAt: DATE },
  );

  const partialPlaylists = await reqJson('/api/v2/subjects/english/playlists');
  const razPartial = partialPlaylists.active.find((c: { seriesId: string }) => c.seriesId === 'series:raz_f');
  assert.ok(razPartial);
  assert.equal(razPartial.catalogTotalCount, 3);
  assert.equal(razPartial.catalogCompletedCount, 1);
  assert.ok(Math.abs(razPartial.catalogProgressRatio - 1 / 3) < 1e-9);
  assert.equal(razPartial.isCatalogCompleted, false);
  assert.equal(razPartial.isArchivedCompleted, false);
  assert.deepEqual(razPartial.extensionSuggestion?.suggestedWorkIds, ['raz_f_2', 'raz_f_3']);
  assert.equal(partialPlaylists.completed.length, 0);

  const partialHome = await reqJson('/api/v2/subjects/english/home');
  assert.equal(partialHome.activeMaterials.some((c: { seriesId: string }) => c.seriesId === 'series:raz_f'), true);

  // Complete all remaining works in raz_f, flyguy, and both peppa seasons
  for (const [seriesId, workId] of [
    ['series:raz_f', 'raz_f_2'],
    ['series:raz_f', 'raz_f_3'],
    ['series:flyguy', 'fg_1'],
    ['series:flyguy', 'fg_2'],
    ['series:peppa_s1', 'p1_1'],
    ['series:peppa_s2', 'p2_1'],
  ]) {
    await state.recordCompletion(
      { learnerId, seriesId, workId, atomId: `atom_${workId}`, status: 'completed', updatedAt: DATE },
      { learnerId, seriesId, workId, exposedAt: DATE },
    );
  }

  const playlists = await reqJson('/api/v2/subjects/english/playlists');
  const home = await reqJson('/api/v2/subjects/english/home');
  const completedIds = playlists.completed.map((c: { seriesId: string }) => c.seriesId).sort();
  assert.deepEqual(completedIds, ['series:flyguy', 'series:peppa_s1', 'series:peppa_s2', 'series:raz_f']);
  assert.deepEqual(playlists.active.map((c: { seriesId: string }) => c.seriesId), ['series:pu1']);
  assert.deepEqual(playlists.library.map((c: { seriesId: string }) => c.seriesId), ['series:pu1']);
  assert.deepEqual(home.activeMaterials.map((c: { seriesId: string }) => c.seriesId), ['series:pu1']);

  const razDone = playlists.completed.find((c: { seriesId: string }) => c.seriesId === 'series:raz_f');
  assert.equal(razDone.catalogCompletedCount, 3);
  assert.equal(razDone.catalogTotalCount, 3);
  assert.equal(razDone.catalogProgressRatio, 1);
  assert.equal(razDone.isCatalogCompleted, true);
  assert.equal(razDone.isArchivedCompleted, true);

  // stageGroup=all excludes archived-completed series
  const allCatalog = await reqJson('/api/v2/curriculum/stage-catalog?subjectId=english&stageGroup=all');
  const allLocalIds = allCatalog.tracks.flatMap((tr: { localGroups: Array<{ kind: string; series?: { seriesId: string }; familyKey?: string }> }) =>
    tr.localGroups.map(g => (g.kind === 'series' ? g.series!.seriesId : g.familyKey!)),
  );
  assert.deepEqual(allLocalIds, ['series:pu1']);

  // Specific stage keeps completed series, sinks them, aggregates family completion, and NEVER leaks into referenceItems
  const r2 = await reqJson('/api/v2/curriculum/stage-catalog?subjectId=english&stageGroup=stage_r2');
  const readTrack = r2.tracks.find((tr: { trackId: string }) => tr.trackId === 'reading');
  const avTrack = r2.tracks.find((tr: { trackId: string }) => tr.trackId === 'audiovisual');

  assert.equal(readTrack.localGroups.length, 2);
  assert.equal(readTrack.referenceItems.some((i: { nodeId: string }) => i.nodeId === 'ip_fly_guy'), false);
  const razRef = readTrack.referenceItems.find((i: { nodeId: string }) => i.nodeId === 'raz_grade1_early');
  assert.equal(razRef.subUnits.find((u: { key: string }) => u.key === 'F').status, 'local');

  assert.equal(avTrack.localGroups.length, 1);
  assert.equal(avTrack.localGroups[0].kind, 'family');
  assert.equal(avTrack.localGroups[0].catalogTotalCount, 2);
  assert.equal(avTrack.localGroups[0].catalogCompletedCount, 2);
  assert.equal(avTrack.localGroups[0].catalogProgressRatio, 1);
  assert.equal(avTrack.localGroups[0].isAllCompleted, true);
  assert.equal(avTrack.localGroups[0].activeCount, 0);
  assert.equal(avTrack.referenceItems.some((i: { nodeId: string }) => i.nodeId === 'ip_peppa_pig'), false);
});

test('progress descending sort in playlists.library, stageGroup=all, and specific stage with completed sunk to end', async t => {
  const pkg = buildMultiWorkFixture([
    { seriesId: 'series:raz_d', title: 'Reading A-Z Level D', genre: 'graded_reader', workIds: ['d1', 'd2'] },
    { seriesId: 'series:raz_e', title: 'Reading A-Z Level E', genre: 'graded_reader', workIds: ['e1', 'e2', 'e3', 'e4', 'e5'] },
    { seriesId: 'series:raz_f', title: 'Reading A-Z Level F', genre: 'graded_reader', workIds: ['f1', 'f2'] },
    { seriesId: 'series:raz_g', title: 'Reading A-Z Level G', genre: 'graded_reader', workIds: ['g1', 'g2'] },
    { seriesId: 'series:custom_0', title: 'Custom Unmapped Zero', genre: 'graded_reader', workIds: ['c0_1', 'c0_2'] },
    { seriesId: 'series:custom_50', title: 'Custom Unmapped Half', genre: 'graded_reader', workIds: ['c50_1', 'c50_2'] },
    { seriesId: 'series:custom_100', title: 'Custom Unmapped Done', genre: 'graded_reader', workIds: ['c100_1'] },
  ]);
  const { state, learnerId, reqJson } = await setupApiHarness(t, pkg);

  // Progress: raz_d=0%, raz_e=20% (1/5), raz_f=50% (1/2), raz_g=100% (2/2)
  // Unmapped: custom_0=0%, custom_50=50%, custom_100=100%
  for (const [seriesId, workId] of [
    ['series:raz_e', 'e1'],
    ['series:raz_f', 'f1'],
    ['series:raz_g', 'g1'],
    ['series:raz_g', 'g2'],
    ['series:custom_50', 'c50_1'],
    ['series:custom_100', 'c100_1'],
  ]) {
    await state.recordCompletion(
      { learnerId, seriesId, workId, atomId: `atom_${workId}`, status: 'completed', updatedAt: DATE },
      { learnerId, seriesId, workId, exposedAt: DATE },
    );
  }

  const playlists = await reqJson('/api/v2/subjects/english/playlists');
  // graph.listSeries() orders by series_id, so ties preserve original order: custom_50 before raz_f, custom_0 before raz_d
  assert.deepEqual(
    playlists.library.map((c: { seriesId: string }) => c.seriesId),
    ['series:custom_50', 'series:raz_f', 'series:raz_e', 'series:custom_0', 'series:raz_d'],
  );
  assert.deepEqual(
    playlists.completed.map((c: { seriesId: string }) => c.seriesId).sort(),
    ['series:custom_100', 'series:raz_g'],
  );

  // stageGroup=all: excludes archived-completed, sorts by progress DESC
  const all = await reqJson('/api/v2/curriculum/stage-catalog?subjectId=english&stageGroup=all');
  const allRead = all.tracks.find((tr: { trackId: string }) => tr.trackId === 'reading');
  assert.deepEqual(
    allRead.localGroups.map((g: { series: { seriesId: string } }) => g.series.seriesId),
    ['series:raz_f', 'series:raz_e', 'series:raz_d'],
  );
  assert.deepEqual(
    all.unmappedLocal.map((c: { seriesId: string }) => c.seriesId),
    ['series:custom_50', 'series:custom_0'],
  );

  // Specific stage (stage_r2): 50% > 20% > 0%, then 100% completed sunk to end
  const r2 = await reqJson('/api/v2/curriculum/stage-catalog?subjectId=english&stageGroup=stage_r2');
  const r2Read = r2.tracks.find((tr: { trackId: string }) => tr.trackId === 'reading');
  assert.deepEqual(
    r2Read.localGroups.map((g: { series: { seriesId: string } }) => g.series.seriesId),
    ['series:raz_f', 'series:raz_e', 'series:raz_d', 'series:raz_g'],
  );
  assert.deepEqual(
    r2.unmappedLocal.map((c: { seriesId: string }) => c.seriesId),
    ['series:custom_50', 'series:custom_0', 'series:custom_100'],
  );
});

test('quick-join PATCH { status: "active" } seeds default uncompleted items or preserves paused queue', async t => {
  // 6+ series so the 6th series (series:raz_f) starts as 'available' (no DB row) even after initial sibling seeding
  const pkg = buildMultiWorkFixture([
    { seriesId: 'series:a_pad1', title: 'Pad 1', genre: 'graded_reader', workIds: ['p1'] },
    { seriesId: 'series:a_pad2', title: 'Pad 2', genre: 'graded_reader', workIds: ['p2'] },
    { seriesId: 'series:a_pad3', title: 'Pad 3', genre: 'graded_reader', workIds: ['p3'] },
    { seriesId: 'series:flyguy', title: 'Fly Guy', genre: 'graded_reader', workIds: ['fg1', 'fg2', 'fg3'] },
    { seriesId: 'series:pu1', title: 'Power Up 1', genre: 'structured_textbook', workIds: ['pu1_u1'], lessonIds: ['pu1_l1', 'pu1_l2'] },
    { seriesId: 'series:raz_f', title: 'Reading A-Z Level F', genre: 'graded_reader', workIds: ['f1', 'f2', 'f3'] },
  ]);
  const { state, learnerId, reqJson } = await setupApiHarness(t, pkg);

  // Pause pu1 first (empty queue, version 1); raz_f remains 'available' with no DB row (version 0)
  await reqJson('/api/v2/subjects/english/playlists/series:pu1', {
    method: 'PATCH',
    body: { status: 'paused', expectedVersion: 0 },
  });
  // Mark f1 & pu1_l1 completed offline before quick-join
  state.recordExternalCompletion(learnerId, { workId: 'f1', seriesId: 'series:raz_f' }, ['atom_f1']);
  state.recordExternalCompletion(learnerId, { workId: 'pu1_u1', seriesId: 'series:pu1' }, ['atom_pu1_l1']);

  // Confirm raz_f starts as 'available' with no DB row
  const beforeLists = await reqJson('/api/v2/subjects/english/playlists');
  assert.equal(beforeLists.available.some((c: { seriesId: string }) => c.seriesId === 'series:raz_f'), true);
  assert.equal(state.getMaterialPlaylist(learnerId, 'series:raz_f'), null);

  // 1. Quick-join available series (no DB row) -> seeds uncompleted works [f2, f3]
  const joinedAvail = await reqJson('/api/v2/subjects/english/playlists/series:raz_f', {
    method: 'PATCH',
    body: { status: 'active', expectedVersion: 0 },
  });
  assert.equal(joinedAvail.playlist.status, 'active');
  assert.deepEqual(joinedAvail.playlist.items.map((i: { workId: string }) => i.workId), ['f2', 'f3']);
  assert.equal(joinedAvail.playlist.cursorWorkId, 'f2');

  // 2. Quick-join paused series with empty queue -> seeds uncompleted items (textbook lessons [pu1_l2])
  const joinedPausedEmpty = await reqJson('/api/v2/subjects/english/playlists/series:pu1', {
    method: 'PATCH',
    body: { status: 'active', expectedVersion: 1 },
  });
  assert.equal(joinedPausedEmpty.playlist.status, 'active');
  assert.deepEqual(
    joinedPausedEmpty.playlist.items.map((i: { workId: string; atomId?: string }) => [i.workId, i.atomId]),
    [['pu1_u1', 'atom_pu1_l2']],
  );
  assert.equal(joinedPausedEmpty.playlist.cursorAtomId, 'atom_pu1_l2');

  // 3. Quick-join paused series with existing pending queue -> preserves queue intact
  const flyCurrent = state.getMaterialPlaylist(learnerId, 'series:flyguy')!;
  const customPaused = await reqJson('/api/v2/subjects/english/playlists/series:flyguy', {
    method: 'PATCH',
    body: { removeWorkIds: ['fg1', 'fg2'], status: 'paused', expectedVersion: flyCurrent.version },
  });
  const resumed = await reqJson('/api/v2/subjects/english/playlists/series:flyguy', {
    method: 'PATCH',
    body: { status: 'active', expectedVersion: customPaused.playlist.version },
  });
  assert.equal(resumed.playlist.status, 'active');
  assert.deepEqual(resumed.playlist.items.map((i: { workId: string }) => i.workId), ['fg3']);
});

test('re-read ("再刷一轮") re-queues completed items without touching atomProgress or mastery', async t => {
  const pkg = buildMultiWorkFixture([
    { seriesId: 'series:pu1', title: 'Power Up 1', genre: 'structured_textbook', workIds: ['pu1_u1'], lessonIds: ['pu1_l1', 'pu1_l2'] },
    { seriesId: 'series:raz_f', title: 'Reading A-Z Level F', genre: 'graded_reader', workIds: ['f1', 'f2'] },
  ]);
  const { state, learnerId, reqJson } = await setupApiHarness(t, pkg);

  // Seed active playlists and complete every work/lesson + record mastery
  await reqJson('/api/v2/subjects/english/playlists/series:raz_f', {
    method: 'PATCH',
    body: { addWorkIds: ['f1', 'f2'], status: 'active', expectedVersion: 0 },
  });
  for (const workId of ['f1', 'f2']) {
    await state.recordCompletion(
      { learnerId, seriesId: 'series:raz_f', workId, atomId: `atom_${workId}`, status: 'completed', updatedAt: DATE },
      { learnerId, seriesId: 'series:raz_f', workId, exposedAt: DATE },
    );
  }
  for (const atomId of ['atom_pu1_l1', 'atom_pu1_l2']) {
    await state.recordCompletion(
      { learnerId, seriesId: 'series:pu1', workId: 'pu1_u1', atomId, status: 'completed', updatedAt: DATE },
      { learnerId, seriesId: 'series:pu1', workId: 'pu1_u1', exposedAt: DATE },
    );
  }
  state.upsertDimensionalMastery({
    learnerId,
    unitKey: 'cat',
    skillDimension: 'decoding_reading',
    status: 'mastered',
    confidence: 0.95,
    repetition: { stabilityDays: 14, reviewCount: 3, lapseCount: 0 },
    evidenceSources: ['validated_quiz'],
    distinctSuccessWorkIds: ['f1'],
    distinctSuccessQuestionIds: ['q1'],
    evidenceIds: ['e1'],
    updatedAt: DATE,
  });

  // Both are archived in completed before re-read
  const beforePlaylists = await reqJson('/api/v2/subjects/english/playlists');
  assert.deepEqual(
    beforePlaylists.completed.map((c: { seriesId: string }) => c.seriesId).sort(),
    ['series:pu1', 'series:raz_f'],
  );
  assert.equal((await reqJson('/api/v2/subjects/english/home')).activeMaterials.length, 0);

  // Re-read raz_f: re-add completed work f1
  const razBefore = beforePlaylists.completed.find((c: { seriesId: string }) => c.seriesId === 'series:raz_f');
  const rereadRaz = await reqJson('/api/v2/subjects/english/playlists/series:raz_f', {
    method: 'PATCH',
    body: { addWorkIds: ['f1'], status: 'active', expectedVersion: razBefore.version },
  });
  assert.equal(rereadRaz.playlist.items.find((i: { workId: string }) => i.workId === 'f1').status, 'pending');
  assert.equal(rereadRaz.playlist.items.find((i: { workId: string }) => i.workId === 'f2').status, 'completed');
  assert.equal(rereadRaz.playlist.cursorWorkId, 'f1');

  // Re-read textbook pu1: re-add completed lesson pu1_l1
  const puBefore = beforePlaylists.completed.find((c: { seriesId: string }) => c.seriesId === 'series:pu1');
  const rereadPu = await reqJson('/api/v2/subjects/english/playlists/series:pu1', {
    method: 'PATCH',
    body: { addItems: [{ workId: 'pu1_u1', atomId: 'atom_pu1_l1' }], status: 'active', expectedVersion: puBefore.version },
  });
  assert.equal(rereadPu.playlist.items.find((i: { atomId?: string }) => i.atomId === 'atom_pu1_l1').status, 'pending');
  assert.equal(rereadPu.playlist.cursorAtomId, 'atom_pu1_l1');

  // Both return to playlists.active and home.activeMaterials with preserved 100% historical catalog progress
  const afterPlaylists = await reqJson('/api/v2/subjects/english/playlists');
  const afterHome = await reqJson('/api/v2/subjects/english/home');
  assert.deepEqual(
    afterPlaylists.active.map((c: { seriesId: string }) => c.seriesId).sort(),
    ['series:pu1', 'series:raz_f'],
  );
  assert.equal(afterPlaylists.completed.length, 0);
  assert.deepEqual(
    afterHome.activeMaterials.map((c: { seriesId: string }) => c.seriesId).sort(),
    ['series:pu1', 'series:raz_f'],
  );
  const razCard = afterPlaylists.active.find((c: { seriesId: string }) => c.seriesId === 'series:raz_f');
  assert.equal(razCard.remainingCount, 1);
  assert.equal(razCard.catalogTotalCount, 2);
  assert.equal(razCard.catalogCompletedCount, 2);
  assert.equal(razCard.catalogProgressRatio, 1);
  assert.equal(razCard.isCatalogCompleted, true);
  assert.equal(razCard.isArchivedCompleted, false);

  // Historical atomProgress & mastery remain intact
  assert.equal(state.getAtomProgress(learnerId, 'atom_f1')?.status, 'completed');
  assert.equal(state.getAtomProgress(learnerId, 'atom_pu1_l1')?.status, 'completed');
  const mastery = state.getDimensionalMastery(learnerId, 'cat', 'decoding_reading');
  assert.equal(mastery?.status, 'mastered');
  assert.equal(mastery?.repetition.stabilityDays, 14);
});
