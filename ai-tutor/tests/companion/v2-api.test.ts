import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { AtlasConceptSourcesResponse, AtlasNodeDetailResponse, AtlasOverviewResponse, KnowledgeGraphPackage } from '@education-software/contracts';
import { ENGLISH_CORE_VOCAB_THEMES, ENGLISH_GRAMMAR_STATIONS } from '@education-software/contracts';
import { knowledgeAtlas } from '../../mvp/knowledge-atlas-service.js';
import { DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { createPlannerDraftStore, runPlannerTool } from '../../mvp/planner-mcp.js';
import { lessons, paper, practice } from './exercise-fixture.js';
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
  for (const l of lessons) atoms.push({ ...atoms[0], workId: l.workId, atomId: l.primaryAtomId, title: l.title, order: l.order,
    atomType: l.order ? 'workbook_walkthrough' : 'lecture_segment', sourceAnchor: { assetId: 'movie' + l.order } });
  for (const i of paper.sections[0].items) atoms.push({ ...atoms[2], workId: paper.workId, atomId: i.atomId, order: i.order + 2 });
  return {
    lessons, exerciseSets: structuredClone([practice, paper]),
    schemaVersion: '1.0.0', generatedAt: date, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    resourceAssets: ['pdf', 'audio', 'movie0', 'movie1'].map(assetId => ({ assetId, collection: 'books', mediaKind: assetId.startsWith('movie') ? 'video' : assetId === 'pdf' ? 'pdf' : 'audio',
      localRelPath: assetId.startsWith('movie') ? assetId + '.mp4' : assetId === 'pdf' ? 'a.pdf' : 'a.mp3', trustStatus: 'human_verified' })),
    series: [{ seriesId, subjectId, title: 'RAZ', genre: 'graded_reader' },
      { seriesId: 'show', subjectId, title: 'Show', genre: 'authentic_video' }, { seriesId: 'pu1', subjectId, title: 'PU1', genre: 'structured_textbook' }],
    works: ['a', 'b', 'video', 'next', 'pu1_u7'].map((workId, order) => ({ workId, title: workId, order, seriesId: order < 2 ? seriesId : order === 4 ? 'pu1' : 'show',
      themeIds: [], skillDimensionIds: [], strategyIds: [] })),
    atoms, concepts: ['cat', 'dog'].map(conceptId => ({ conceptId, language: 'en', subtype: 'lexeme',
      prototype: conceptId, displayText: conceptId, meaningBrief: conceptId === 'cat' ? '猫' : '狗' })),
    appearances: atoms.map(({ atomId, sourceAnchor }) => ({ atomId, sourceAnchor, conceptId: ['read2', 'watch'].includes(atomId) ? 'dog' : 'cat',
      pedagogicalRole: 'systematic_teach', clarity: 1 })),
    conceptAliases: [], traps: [], edges: [],
  };
}

test('atlas family combines seasons and limits vocabulary to the selected source', async t => {
  const pkg = fixture();
  pkg.series[0].title = 'Reading A–Z · Level F';
  Object.assign(pkg.series[0], { familyKey: 'raz-books', familyTitle: 'RAZ', levelLabel: 'Level G' });
  pkg.series[2].title = 'Power Up 1';
  pkg.works.find(w => w.workId === 'video')!.title = 'S01E01 - Muddy Puddles';
  pkg.atoms.find(a => a.atomId === 'watch')!.sourceAnchor = { assetId: 'movie0', startMs: 33000, endMs: 40000 };
  for (const [i, workId] of ['video', 'next'].entries()) {
    const seriesId = 'series:peppa_s' + (i + 1);
    pkg.series.push({ seriesId, subjectId, title: 'Peppa Pig · Season ' + (i + 1), genre: 'authentic_video' });
    pkg.works.find(w => w.workId === workId)!.seriesId = seriesId;
  }
  const graph = new SqliteKnowledgeGraphClient(writeKnowledgeGraphSqlite(':memory:', pkg));
  const store = LocalDataStore.open(':memory:');
  t.after(() => { graph.close(); store.close(); });
  const { learnerId } = store.getOrCreateLocalLearner();
  const load = (id: string) => knowledgeAtlas(graph, store.learnerState, learnerId, subjectId, id);
  const family = await load('family:peppa_pig');
  const { activeScope, scopes, modules } = family.overview();
  assert.deepEqual(activeScope.seriesIds, ['series:peppa_s1', 'series:peppa_s2']);
  assert.equal(activeScope.subLabel, '全部季');
  assert.equal(modules[0].hiddenByGenre, true);
  assert.deepEqual(scopes.filter(o => o.seriesId === 'pu1' || o.seriesId === 'raz').map(o => [o.familyKey, o.familyLabel, o.subLabel, o.genre]),
    [['family:power_up', 'Power Up', 'Level 1', 'structured_textbook'], ['raz-books', 'RAZ', 'Level G', 'graded_reader']]);
  const node = modules[1].nodes[0].nodeId;
  assert.deepEqual((await family.getNodeDetail(node)).items.map(i => i.conceptId).sort(), ['cat', 'dog']);
  const first = await load('series:peppa_s1');
  assert.deepEqual((await first.getNodeDetail(node)).items.map(i => i.conceptId), ['dog']);
  assert.equal(first.getConceptSources('dog', 'series:peppa_s1').lockedCount, 1);
  await store.learnerState.markExposedWork({ learnerId, workId: 'video', exposedAt: date });
  const unlocked = (await load('series:peppa_s1')).getConceptSources('dog', 'series:peppa_s1');
  assert.equal(unlocked.lockedCount, 0);
  assert.equal(unlocked.entries[0].subtitle, '片段 00:33–00:40');
  assert.equal(unlocked.entries[0].replayAnchor!.conceptId, 'dog');
  const [clip] = (await (await load('series:peppa_s1')).getNodeDetail(node)).replayAnchors;
  assert.deepEqual([clip.startMs, clip.endMs, clip.label], [33000, 40000, '片段 00:33–00:40 · S01E01 - Muddy Puddles']);
});

test('atlas metro, layered vocabulary, history, question rotation and warm cache', async t => {
  const pkg = fixture();
  pkg.resourceAssets.push({ ...pkg.resourceAssets[0], assetId: 'exam', localRelPath: 'printable-pdfs/test.pdf' });
  pkg.atoms.find(a => a.atomId === 'test1')!.sourceAnchor = { assetId: 'exam', pdfPage: 3 };
  pkg.atoms.find(a => a.atomId === 'read')!.sourceAnchor.pdfPage = 5;
  pkg.atoms.push({ ...pkg.atoms.find(a => a.atomId === 'q')!, atomId: 'dog-question', order: 20 });
  pkg.appearances.push({ ...pkg.appearances[0], atomId: 'dog-question', conceptId: 'dog' });
  function add(prototype: string, subtype: string, atomId: string) {
    pkg.concepts.push({ language: 'en', conceptId: prototype, prototype, subtype });
    pkg.appearances.push({ ...pkg.appearances[0], atomId, conceptId: prototype });
  }
  for (const station of ENGLISH_GRAMMAR_STATIONS) for (const p of station.platforms)
    add(p.canonicalPrototype, 'grammar', station.zone === 1 ? 'test1' : 'read2');
  pkg.appearances.push({ ...pkg.appearances[0], conceptId: 'have_got_question', pedagogicalRole: 'clear_authentic_context' });
  add('capitalization', 'grammar', 'read2');
  add('suffixes', 'phonics', 'read2');
  add('short_a', 'phonics', 'test1');
  add('requests', 'pragmatics', 'read2');
  for (const [trapId, id] of [['first', 'have_got_affirmative'], ['second', 'have_got_question']]) {
    pkg.traps.push({ trapId, conceptIds: [id], description: trapId, evidenceAnchors: [{ assetId: 'pdf' }] });
  }
  for (const [i, theme] of ENGLISH_CORE_VOCAB_THEMES.entries()) {
    const id = i === 1 ? 'crayon' : 'word' + i;
    add(id, 'lexeme', 'test1');
    Object.assign(pkg.concepts.at(-1)!, { themeIds: [theme.themeIds[0]], syllabusTier: 'core', meaningBrief: '词' + i });
  }
  for (let i = 0; i < 33; i++) {
    add('extra' + i, 'lexeme', 'read2');
    Object.assign(pkg.concepts.at(-1)!, { themeIds: ['school_classroom'], syllabusTier: 'supporting', meaningBrief: '拓展' + i });
  }
  const graph = new SqliteKnowledgeGraphClient(writeKnowledgeGraphSqlite(':memory:', pkg));
  const store = LocalDataStore.open(':memory:');
  t.after(() => { graph.close(); store.close(); });
  const { learnerId } = store.getOrCreateLocalLearner();
  const state = store.learnerState;
  const load = () => knowledgeAtlas(graph, state, learnerId, subjectId);
  const atlas = await load();
  const [metro, grid, , sounds] = atlas.overview().modules;
  assert.deepEqual(atlas.overview().modules.map(m => m.moduleId), ['grammar', 'vocab_clusters', 'pragmatics', 'phonics']);
  assert.equal(metro.kind, 'metro_radial');
  assert.equal(metro.nodes.length, 15);
  assert.ok(metro.nodes.every(n => n.zone === 1 && n.tier === 'core' && n.coords && n.colorToken));
  const grammar = atlas.moduleDetail('grammar');
  assert.equal(new Set(grammar.nodes.map(n => n.title)).size, 19);
  assert.equal(grammar.nodes.length, 19);
  assert.equal(grammar.nodes.filter(n => n.zone === 2 && n.tier === 'extension').length, 4);
  assert.equal(grammar.lanes!.length, 6);
  assert.equal(grammar.edges!.length, 18);
  assert.ok(grammar.edges!.every(e => e.kind === 'progression'));
  assert.ok(grammar.overlays!.some(o => o.kind === 'pragmatic' && o.nodeIds.includes('grammar:have_got')));
  assert.equal(grammar.overlays!.find(o => o.label === 'PU1 U7')!.nodeIds.length, 15);
  assert.equal(atlas.search('capitalization').totalCount, 0);
  const raz = await knowledgeAtlas(graph, state, learnerId, subjectId, 'raz');
  assert.equal(raz.search('capitalization').totalCount, 0);
  assert.ok(raz.moduleDetail('grammar').overlays!.every(o => o.kind !== 'unit'));
  assert.equal(atlas.search('in front of').hits[0].platformId, 'prepositions_place:B');
  assert.equal(atlas.search('校园学习').hits[0].matchKind, 'node');
  assert.equal(atlas.search('CRAYON').hits[0].conceptId, 'crayon');
  assert.deepEqual(sounds.nodes.map(n => n.nodeId), ['phonics:short_a']);
  assert.equal(atlas.moduleDetail('phonics', 'word_work').nodes[0].tier, 'extension');
  assert.deepEqual(grid.nodes.map(n => n.title), ENGLISH_CORE_VOCAB_THEMES.map(c => c.title));
  const school = grid.nodes[1];
  assert.equal(school.progress.totalCount, 34);
  const words = await atlas.getNodeDetail(school.nodeId);
  assert.equal(words.vocabPagination!.tier, 'all');
  assert.equal(words.items.length, 30);
  const firstOnNextPage = school.conceptIds[30];
  assert.equal(atlas.search(firstOnNextPage).hits.find(h => h.conceptId === firstOnNextPage)!.wordIndex, 30);
  assert.equal(words.items[0].conceptId, 'crayon');
  assert.ok(words.items.slice(1).every(i => i.syllabusTier === 'extension'));
  assert.equal((await atlas.getNodeDetail(school.nodeId, { page: 2 })).items.length, 4);
  const core = await atlas.getNodeDetail(school.nodeId, { tier: 'core' });
  assert.equal(core.vocabPagination!.tier, 'core');
  assert.equal(core.vocabPagination!.extensionCount, 33);
  assert.deepEqual(core.items[0].trapIds, []);
  assert.equal((await atlas.getNodeDetail(school.nodeId, { tier: 'extension', page: 2 })).items.length, 3);
  assert.equal((await atlas.getNodeDetail(school.nodeId, { tier: 'all', q: '拓展32' })).items[0].conceptId, 'extra32');
  const nodeId = 'grammar:have_got';
  const delta = atlas.upsertMarks({ nodeId, marks: [{ conceptId: 'have_got_question', status: 'needs_work' }] });
  assert.equal(delta.platformProgress![2].status, 'needs_work');
  assert.equal(delta.moduleProgress!.needsWorkCount, 1);
  state.recordMisconception({ learnerId, misconceptionId: 'm', unitKey: 'have_got_question',
    patternSummary: 'question', sourceAnchors: [], lastOccurredAt: date });
  state.recordWordLookup({ learnerId, workId: 'b', surfaceText: 'extra1', conceptId: 'extra1' });
  const warm = await load();
  const station = await warm.getNodeDetail(nodeId);
  assert.deepEqual(station.platforms!.map(p => p.code), ['A', 'B', 'C']);
  assert.equal(station.platforms![2].sourceSeriesLabels.length, 2);
  assert.ok(station.relatedNodes!.some(n => n.nodeId === 'grammar:there_is_are'));
  assert.equal(station.traps[0].trapId, 'second');
  assert.equal(station.traps[0].triggeredHistorically, true);
  assert.ok(warm.moduleDetail('grammar').nodes.find(n => n.nodeId === nodeId)!.hasOrdinaryClue);
  assert.deepEqual(station.replayAnchors, []);
  assert.ok(station.platforms!.every(p => !p.replayAnchors.length));
  assert.equal(station.paperBookHint, undefined);
  const withPack = await knowledgeAtlas(graph, state, learnerId, subjectId, 'all', id => id === 'a');
  assert.deepEqual((await withPack.getNodeDetail(nodeId)).replayAnchors.map(r => r.workId), ['a']);
  const rotation = await warm.createAtlasQuiz({ conceptIds: ['cat', 'dog'], maxItems: 2 });
  assert.deepEqual(rotation.set!.conceptIds.sort(), ['cat', 'dog']);
  assert.equal((await warm.createAtlasQuiz({ moduleId: 'pragmatics' })).available, false);
  warm.upsertMarks({ marks: [{ conceptId: 'extra0', status: 'reviewed' }, { conceptId: 'extra3', status: 'needs_work' }] });
  const quiz = await warm.createAtlasQuiz({ conceptIds: ['extra0', 'extra2', 'extra1', 'extra3'] });
  assert.deepEqual(quiz.set!.sections[0].items.map(i => i.conceptIds[0]), ['extra3', 'extra1', 'extra2', 'extra0']);
  const mixed = await warm.createAtlasQuiz({ conceptIds: ['dog', 'extra1', 'extra3'], maxItems: 2 });
  assert.deepEqual(mixed.set!.conceptIds, ['extra3', 'dog']);
  const other = await knowledgeAtlas(graph, state, 'other', subjectId);
  assert.equal(other.overview().progress.needsWorkCount, 0);
  assert.equal((await other.getNodeDetail(nodeId)).traps[0].triggeredHistorically, false);
  const start = performance.now();
  const cached = await load();
  cached.overview();
  cached.moduleDetail('grammar');
  await cached.getNodeDetail(school.nodeId);
  cached.search('crayon');
  assert.ok(performance.now() - start < 30);
});

test('v2 HTTP facade against compiled server and managed SQLite state', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-api-'));
  const db = join(dir, 'learner.sqlite'), graphFile = join(dir, 'knowledge-graph.sqlite');
  const packs = join(dir, 'reader-packs');
  const store = LocalDataStore.open(db);
  const { learnerId } = store.getOrCreateLocalLearner();
  const evidence = store.learnerState;
  const pkg = fixture();
  for (const set of pkg.exerciseSets!) Object.assign(set.sections[0].items[0], {
    sourceAnchor: { assetId: 'pdf', quote: 'Listen for cat.' },
    options: [{ optionId: 'A', text: 'cat' }, { optionId: 'B', text: 'dog' }], correctOptionIds: ['A'],
  });
  pkg.atoms.find(a => a.atomId === 'watch2')!.sourceAnchor = { assetId: 'movie1' };
  pkg.atoms.push({ ...pkg.atoms[1], atomId: 'clip', atomType: 'golden_audio_clip', workId: 'next', order: 6,
    sceneSummary: '小猪在跳泥坑', listeningFocusNote: '注意动词 jump', sourceAnchor: { assetId: 'movie1', quote: 'Jump!' } });
  pkg.atoms.find(a => a.atomId === 'read')!.sourceAnchor.pdfPage = 1;
  pkg.appearances.push({ ...pkg.appearances[0], pedagogicalRole: 'clear_authentic_context',
    sourceAnchor: { assetId: 'pdf', pdfPage: 4, quote: 'A cat.' } });
  for (const pedagogicalRole of ['unit_assessment', 'deliberate_practice'] as const)
    pkg.appearances.push({ ...pkg.appearances[0], pedagogicalRole, sourceAnchor: { assetId: 'pdf', pdfPage: 6, quote: 'Quiz' } });
  pkg.resourceAssets.push({ ...pkg.resourceAssets[0], assetId: 'sb', localRelPath: 'books/PU 1 SB.pdf', archivedOffline: true });
  pkg.atoms.find(a => a.atomId === 'test0')!.sourceAnchor = { assetId: 'sb', pdfPage: 24 };
  pkg.atoms.find(a => a.atomId === 'test1')!.sourceAnchor.quote = 'Visual stimulus: cat';
  pkg.atoms.find(a => a.atomId === 'test2')!.sourceAnchor.quote = 'It is a cat.';
  pkg.resourceAssets.find(a => a.assetId === 'movie0')!.localRelPath = 'series/pu1/videos/movie.mp4';
  for (const concept of pkg.concepts) concept.themeIds = ['pets_animals'];
  for (const concept of [
    { conceptId: 'bird', subtype: 'lexeme', prototype: 'bird', meaningBrief: '鸟',
      themeIds: [...ENGLISH_CORE_VOCAB_THEMES.filter(t => t.clusterId !== 'farm_animals').map(t => t.themeIds[0]), 'science_discovery'] },
    { conceptId: 'tense', subtype: 'grammar', prototype: 'simple_present', taxonomyRuleId: 'simple_present', taxonomyGroupId: 'tense_aspect' },
    { conceptId: 'sound', subtype: 'phonics', prototype: 'a_e', taxonomyRuleId: 'a_e', taxonomyGroupId: 'long_vowel_magic_e' },
  ]) {
    pkg.concepts.push({ ...concept, language: 'en' });
    pkg.appearances.push({ ...pkg.appearances[0], atomId: 'read2', conceptId: concept.conceptId });
  }
  for (const [subtype, atomId, surfaceForm] of [['lexeme', 'read2', 'looked'], ['sight_word', 'watch', 'look']] as const) {
    const conceptId = 'en:' + subtype + ':look';
    pkg.concepts.push({ conceptId, language: 'en', subtype, prototype: 'look', lemma: 'look', displayText: surfaceForm,
      meaningBrief: subtype === 'lexeme' ? '看' : undefined });
    pkg.appearances.push({ ...pkg.appearances[0], atomId, conceptId, surfaceForm });
  }
  writeKnowledgeGraphSqlite(graphFile, pkg);
  const graph = SqliteKnowledgeGraphClient.open(graphFile);
  await mkdir(packs);
  await writeFile(join(packs, 'a.json'), JSON.stringify({ workId: 'a', seriesId, title: 'A', audioAssetId: 'audio',
    pageCount: 2, generatedAt: date, pages: [
      { pageNumber: 1, pdfPage: 1, imageRelPath: 'one.png', text: 'Cat', tokens: [], sentences: [], wordGlosses: { cat: '猫咪' } },
      { pageNumber: 2, pdfPage: 2, text: 'I see a big cat.', tokens: [], sentences: [], wordGlosses: { cat: '小猫' },
        phraseGlosses: { 'big cat': '大猫', 'cat nap': '小睡', 'cat food': '猫粮', 'catch me': '抓住我' } },
    ] }));
  await writeFile(join(packs, 'one.png'), 'image');
  await writeFile(join(dir, 'a.mp3'), 'song');
  await writeFile(join(dir, 'a.pdf'), 'sheet');
  const coach = { phrase: 'big cat', simpleEnglishExplain: 'It is a cat that is very big.',
    examples: ['I see a big cat.', 'A big cat sleeps.'], kidPrompt: 'Can you say a sentence with big cat?', parentHintZh: '请孩子指一指大猫。' };
  let glossCalls = 0;
  const upstream = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    if (req.url === '/audio/transcriptions') return res.end(JSON.stringify({ text: 'it is a cat' }));
    const body = JSON.parse(payload);
    if (req.url === '/chat/completions' && req.headers.authorization === 'Bearer local-secret') {
      const content = body.messages[0].content;
      if (typeof content === 'string' && content.includes('meaningZh')) {
        glossCalls++;
        if (content.includes('offline')) return res.writeHead(503).end();
        const gloss = { lemma: 'leap', meaningZh: '跳跃' };
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(gloss) } }] }));
      }
      if (typeof content === 'string' && content.includes('simpleEnglishExplain')) {
        const reply = content.includes('I see a big cat.') && content.includes('Look here!') ? coach : { ...coach, examples: [] };
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
      }
      const result = typeof content === 'string'
        ? { score: 1, passed: true, feedbackZh: '表达清楚', matchedKeywords: ['cat'], missingPoints: [] }
        : { setId: 'test7', analyzedAt: date, photoRefs: [], summaryZh: content[1].type,
          items: paper.sections[0].items.map(({ itemKey }) => ({ itemKey, status: 'unanswered' })) };
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
    }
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
  const child = spawn(process.execPath, ['dist/mvp/server.js'], { cwd: join(import.meta.dirname, '../..'), env: {
    ...process.env, CONTENT_ROOT: dir, PORT: '0', HOST: '127.0.0.1', LEARNER_DB_PATH: db, LOCAL_LEARNER_ID: learnerId,
    KNOWLEDGE_GRAPH_DB_PATH: graphFile, LOCAL_MEDIA_ROOT: dir, PIPELINE_CONFIG_PATH: join(dir, 'config.json'),
    COURSE_LIBRARY_ROOT: dir, COURSE_LIBRARY_OUTPUT: join(dir, 'output'), COURSE_LIBRARY_DB: join(dir, 'library.sqlite'),
    COURSE_INDEX_FILE: join(dir, 'index.json'), PRACTICE_BANKS_DIR: join(dir, 'banks'), DSH_TUTOR_URL: baseUrl,
    OPENAI_API_KEY: '', OPENAI_BASE_URL: baseUrl, OPENAI_TTS_BASE_URL: baseUrl, DOUBAO_TTS_BASE_URL: baseUrl,
    OPENAI_TTS_API_KEY: '', DOUBAO_TTS_API_KEY: '', DOUBAO_ASR_API_KEY: '', TTS_MODE: 'auto',
  } });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill(); await closed; upstream.close(); graph.close(); store.close(); await rm(dir, { recursive: true });
  });
  let output = '', errors = '', origin = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: AbortSignal.timeout(30000) })) {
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
    assert.equal(subjects[0].activeMaterialCount, 3);
    assert.equal(subjects[0].tasks, undefined);
    assert.equal(subjects[0].pendingSpotCheckCount, 0);
    const { conceptMatrix, activeMaterialCount, independentAccuracy, insight } = await call(en + 'analytics');
    assert.equal(activeMaterialCount, 3);
    assert.equal(independentAccuracy, null);
    assert.equal(insight, null);
    assert.ok(conceptMatrix.dims.includes(skillDimension));
    assert.equal(conceptMatrix.rows.length, 6);
    for (const row of conceptMatrix.rows) {
      assert.deepEqual(Object.keys(row.dimStates), conceptMatrix.dims);
      assert.ok(Object.values(row.dimStates).every(value => value === 'unknown'));
      assert.equal(row.hasGap, false);
      assert.equal(row.lastUpdatedAt, null);
    }
  });

  const list = en + 'playlists/raz';
  await t.test('catalog, single-layer edits, optimistic concurrency and focus', async () => {
    assert.equal((await call(en + 'playlists?track=graded_reader')).active.length, 1);
    await call(list, { jumpToWorkId: 'video' }, 400, 'PATCH');
    assert.equal((await call(en + 'playlists/show')).playlist.version, 0);
    const result = await call(list, { addWorkIds: ['a'], nextPriority: { note: 'first' }, expectedVersion: 0,
      jumpToWorkId: 'a', jumpToAtomId: 'read', preferences: { showChineseGloss: true } }, 200, 'PATCH');
    assert.equal(result.playlist.version, 1);
    await call(list, { status: 'paused', expectedVersion: 0 }, 409, 'PATCH');
    assert.equal((await call(list)).catalogWorks.length, 2);
    assert.equal((await call(en + 'home')).focusMaterial.nextPriority.note, 'first');
    const { active } = await call(en + 'playlists');
    assert.equal(active.find((s: { seriesId: string }) => s.seriesId === 'show').remainingCount, 2);
    assert.equal(active.find((s: { seriesId: string }) => s.seriesId === 'pu1').remainingCount, lessons.length);
    assert.equal((await call(en + 'home')).activeMaterials.length, 3);
  });

  await t.test('first cursor edit keeps the default queue and explicit pause moves a sibling', async () => {
    const { learnerId } = await call('members', { displayName: 'Jo', enabledSubjects: ['english'] }, 201);
    const { playlist } = await call(list, { learnerId, jumpToWorkId: 'b' }, 200, 'PATCH');
    assert.deepEqual(playlist.items.map((i: { workId: string }) => i.workId), ['a', 'b']);
    await call(en + 'playlists/show', { learnerId, status: 'paused' }, 200, 'PATCH');
    const groups = await call(en + 'playlists?learnerId=' + learnerId);
    assert.deepEqual(groups.paused.map((s: { seriesId: string }) => s.seriesId), ['show']);
    assert.equal(groups.active.length, 2);
  });

  await t.test('work detail separates media and quizzes for a learner', async () => {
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
    assert.equal((await call('works/b')).hasReaderPack, false);
    const [clip] = (await call('works/next')).quizItems;
    assert.deepEqual(clip.conceptIds, []);
    assert.match(clip.explanation, /注意动词 jump.*小猪在跳泥坑.*Jump!/);
    await call('works/missing', undefined, 404);
  });

  await t.test('reader pages, safe media and progressive lookup levels', async () => {
    const reader = await call('readers/a');
    assert.deepEqual(reader.preferences, { autoPlayAudio: false, showChineseGloss: true });
    assert.equal(reader.quizItems[0].atomId, 'q');
    const image = await fetch(origin + reader.pack.pages[0].imageRelPath);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cache-control'), 'private, max-age=86400');
    const etag = image.headers.get('etag');
    assert.ok(etag);
    assert.equal(await image.text(), 'image');
    const cached = await fetch(image.url, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);
    assert.equal(await (await fetch(origin + reader.pack.audioUrl)).text(), 'song');
    await call('reader-packs/..%2Flearner.sqlite', undefined, 403);
    await call('reader-packs/missing.png', undefined, 404);
    for (const signalLevel of ['quick_lookup', 'lookup_weak_signal', 'explicit_stuck']) {
      const lookup = await call('readers/a/word-lookup', { surfaceText: 'Cat', sentenceText: 'A cat.', explicitStuck: signalLevel === 'explicit_stuck' });
      assert.equal(lookup.signalLevel, signalLevel);
      assert.equal(lookup.meaningBrief, '猫咪');
      if (signalLevel === 'quick_lookup') {
        assert.equal(lookup.inMemoryDeck, false);
        assert.ok(!(await call(en + 'analytics')).conceptMatrix.rows.some((r: { conceptId: string }) => r.conceptId === 'cat'));
      }
      if (signalLevel === 'explicit_stuck') {
        assert.equal(lookup.inMemoryDeck, true);
        assert.equal(lookup.deckCanonicalKey, 'cat');
        const [cat] = (await call(en + 'deck')).items;
        assert.equal(cat.forms[0].sentence, 'A cat.');
        assert.equal(cat.forms[0].source, 'reader_stuck');
        assert.equal((await call('home')).subjects[0].memoryDeck.dueCount, 1);
        assert.equal((await call(en + 'home')).memoryDeck.totalCount, 1);
      }
      if (signalLevel === 'lookup_weak_signal') {
        assert.equal((await call(en + 'review/batch')).batch[0].pool, 'pending_spot_check');
        assert.equal((await call(en + 'home')).reviewSummary.spotCheckCount, 1);
        assert.equal((await call('home')).subjects[0].pendingSpotCheckCount, 1);
      }
    }
    assert.equal((await call('readers/a')).stuckMarks.length, 1);
    const [stuck] = (await call(en + 'analytics')).conceptMatrix.rows;
    assert.equal(stuck.dimStates.decoding_reading, 'unstable');
    assert.equal(stuck.hasGap, true);
    await call('readers/a/word-lookup', { surfaceText: 'Cat', revokeStuck: true });
    assert.equal((await call('readers/a')).stuckMarks.length, 0);
  });

  await t.test('page glosses, whole-word phrase chips and graph fallback', async () => {
    const lookup = 'readers/a/word-lookup';
    const word = await call(lookup, { surfaceText: ' Cat ', pageNumber: 2 });
    assert.equal(word.meaningBrief, '小猫');
    assert.deepEqual(word.relatedPhrases, [{ phrase: 'big cat', glossZh: '大猫' },
      { phrase: 'cat nap', glossZh: '小睡' }, { phrase: 'cat food', glossZh: '猫粮' }]);
    const phrase = await call(lookup, { surfaceText: ' Big   cat ', pageNumber: 1 });
    assert.equal(phrase.surfaceText, 'Big cat');
    assert.equal(phrase.meaningBrief, '大猫');
    assert.equal((await call('readers/b/word-lookup', { surfaceText: 'dog' })).meaningBrief, '狗');
  });

  const explain = 'readers/a/explain-phrase';
  await t.test('phrase coach validates input and works offline with or without a pack', async () => {
    for (const phrase of ['', '   ', 'a'.repeat(121)]) await call(explain, { phrase }, 400);
    await call(explain, { phrase: 'cat', pageNumber: 1.5 }, 400);
    const result = await call(explain, { phrase: 'big cat', pageNumber: 2 });
    assert.equal(result.source, 'fallback');
    assert.match(result.parentHintZh, /大猫/);
    assert.ok(result.simpleEnglishExplain && result.kidPrompt && result.examples.length === 2);
    assert.equal((await call('readers/b/explain-phrase', { phrase: 'dog' })).source, 'fallback');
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
    assert.notEqual((await call(en + 'analytics')).conceptMatrix.rows[0].dimStates.decoding_reading, 'mastered');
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
    assert.equal(pass.conceptLabels.cat, 'cat · 猫');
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

  await t.test('single-item quizzes count answers without concept IDs', async () => {
    const { learnerId } = await call('members', { displayName: 'Kim', enabledSubjects: ['english'] }, 201);
    const first = { ...quiz, questionId: 'clip-1', conceptIds: [] };
    const second = { ...first, questionId: 'clip-2' };
    const wrong = await call('items/complete', { learnerId, workId: 'video', quizResults: [first, { ...second, isCorrect: false }] });
    assert.equal(wrong.outcome, 'needs_ai_coaching');
    assert.equal(wrong.aiInterventionNeeded, true);
    assert.deepEqual(wrong.coachingContext.wrongQuestionIds, ['clip-2']);
    const pass = await call('items/complete', { learnerId, workId: 'video', quizResults: [first, second] });
    assert.equal(pass.outcome, 'passed_silently');
    assert.equal(pass.aiInterventionNeeded, false);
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
    await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops: [{ seriesId: 'show', op: 'remove', count: 1 }] });
    const p = await call('advisor/proposal?subjectId=english&sessionId=plan1');
    assert.equal(p.preview.valid, true);
    assert.doesNotMatch(JSON.stringify(p), /draftId/);
    await call('advisor/apply', { ...key, expectedBaseVersions: { show: 5 } }, 409);
    assert.equal((await call('advisor/apply', { ...key, expectedBaseVersions: p.preview.basePlaylistVersions })).playlists.length, 1);
    await runPlannerTool(ctx, key, 'draft_playlist_changes', { ops: [{ seriesId: 'show', op: 'add', count: 1 }] });
    await call(en + 'playlists/show', { status: 'paused' }, 200, 'PATCH');
    await call('advisor/apply', key, 409);
  });

  await t.test('exposure-safe offline progress', async () => {
    await call(en + 'worksheets', undefined, 404);
    const paper = await call('offline/paper-checkin', { workId: 'a', stuckConceptIds: ['cat'] }, 201);
    assert.equal(paper.recordedStuckCount, 1);
    assert.match(paper.companionQuickCheckUrl, /checkinId=/);
    await call('offline/external-completed', { workId: 'video', atomIds: ['watch'], note: 'outside' });
    assert.equal(evidence.getAtomProgress(learnerId, 'watch')?.status, 'external_completed');
    assert.equal((await call(en + 'playlists/show')).playlist.items[0].status, 'external_completed');
    assert.ok(!(await evidence.queryLearnerSnapshot({ learnerId })).exposedWorks.some(w => w.workId === 'video'));
  });

  await t.test('atlas scopes, quota, ordinary clues and isolated quizzes and resets', async () => {
    const atlas = en + 'atlas';
    for (const id of ['math', 'classical_poetry']) {
      const empty: AtlasOverviewResponse = await call('subjects/' + id + '/atlas');
      assert.equal(empty.modules.length, 4);
      assert.ok(empty.modules.every(m => !m.nodes.length && m.emptyHint && !m.hasFullPage));
    }
    const before = await evidence.queryLearnerSnapshot({ learnerId });
    const attempts = evidence.listExerciseSetAttempts(learnerId, {});
    assert.ok(before.mastery.length);
    const overview: AtlasOverviewResponse = await call(atlas);
    assert.equal(overview.progress.reviewedCount, 0);
    const grid = overview.modules[1];
    assert.equal(grid.displayedNodeCount, 10);
    assert.equal(grid.overflowCount, 2);
    assert.equal(grid.hasFullPage, true);
    assert.ok(grid.nodes.every(n => !['cat', 'dog', 'bird'].includes(n.title)));
    assert.equal((await call(atlas + '?seriesId=raz')).modules[0].hiddenByGenre, true);
    assert.equal((await call(atlas + '/modules/vocab_clusters')).nodes.length, 12);
    const phonics = await call(atlas + '/modules/phonics?groupId=long_vowel_magic_e');
    assert.equal(phonics.nodes[0].shortSymbol, 'a_e');
    const pets = atlas + '/nodes/vocab_clusters:farm_animals';
    const hit = (await call(atlas + '/search?q=猫&seriesId=raz')).hits[0];
    assert.equal(hit.nodeId, 'vocab_clusters:farm_animals');
    assert.equal(hit.conceptId, 'cat');
    const page = await call(pets + '?tier=extension&pageSize=1&page=2');
    assert.equal(page.items.length, 1);
    assert.equal(page.vocabPagination.totalCount, 2);
    assert.equal((await call(pets + '?q=dog&pageSize=200')).vocabPagination.pageSize, 100);
    assert.equal((await call(pets + '?q=dog')).items[0].conceptId, 'dog');
    const detail: AtlasNodeDetailResponse = await call(pets);
    const sources = atlas + '/concepts/cat/sources';
    await call(sources, undefined, 400);
    await call(sources + '?seriesId=unknown', undefined, 404);
    await call(atlas + '/concepts/unknown/sources?seriesId=raz', undefined, 404);
    const badges = detail.items.find(i => i.conceptId === 'cat')!.sourceSeries!;
    assert.deepEqual(badges.find(s => s.seriesId === 'raz'), { seriesId: 'raz', title: 'RAZ', count: 1 });
    assert.equal(badges.find(s => s.seriesId === 'pu1')!.count, 3);
    const books = await call(sources + '?seriesId=raz');
    assert.equal(books.entries.length, 1);
    const anchor = books.entries[0].replayAnchor;
    assert.deepEqual([anchor.kind, anchor.workId, anchor.conceptId, anchor.pageNumber, anchor.quote],
      ['reader_page', 'a', 'cat', 4, 'A cat.']);
    const locked = await call(sources + '?seriesId=show');
    assert.equal(locked.lockedCount, 1);
    assert.deepEqual(locked.entries, []);
    const pu: AtlasConceptSourcesResponse = await call(sources + '?seriesId=pu1');
    assert.equal(pu.entries.length, 3);
    const videos = pu.entries.filter(e => e.lessonId);
    assert.deepEqual(videos.map(e => e.title), lessons.map(l => 'Unit 7 · ' + l.title));
    assert.equal(videos[0].replayAnchor!.unsegmented, true);
    const unit = pu.entries.find(e => !e.lessonId)!;
    assert.deepEqual([unit.title, unit.subtitle, unit.quote], ['Unit 7', '学生用书 第 24 页', 'It is a cat.']);
    assert.equal(unit.replayAnchor, undefined);
    assert.match(detail.items.find(i => i.conceptId === 'cat')!.ordinaryClue!, /平时曾查词/);
    assert.deepEqual(detail.replayAnchors.filter(a => a.kind === 'reader_page').map(a => [a.pageNumber, a.conceptId, a.quote]),
      [[4, 'cat', 'A cat.']]);
    assert.equal(detail.replayAnchors[0].kind, 'reader_page');
    const textbook: AtlasNodeDetailResponse = await call(pets + '?seriesId=pu1');
    assert.match(textbook.paperBookHint!, /Power Up 1 学生用书 第 24 页/);
    assert.ok(textbook.replayAnchors.every(a => a.kind !== 'reader_page'));
    assert.equal(textbook.replayAnchors[0].unsegmented, true);
    assert.match(textbook.replayAnchors[0].label, /^整节录播未分段 · /);
    assert.ok(detail.replayAnchors.every(a => a.seriesId !== 'show'));
    assert.deepEqual((await call(pets + '?seriesId=show')).replayAnchors, []);
    assert.ok(detail.quizAvailability.electronicItemCount > 1);
    const delta = await call(atlas + '/marks', { moduleId: 'vocab_clusters', nodeId: hit.nodeId, marks: [{ conceptId: 'dog', status: 'reviewed' },
      { conceptId: 'cat', status: 'needs_work', markSource: 'quick_scan' }] }, 200, 'PUT');
    const progress = (await call(pets)).progress;
    assert.deepEqual(delta.nodeProgress, progress);
    assert.equal(delta.nodeStatus, 'needs_work');
    assert.deepEqual(delta.scopeProgress, (await call(atlas)).progress);
    assert.deepEqual(delta.moduleProgress, (await call(atlas + '/modules/vocab_clusters')).progress);
    assert.equal(progress.reviewedRatio, 0.5);
    assert.equal(progress.needsWorkRatio, 0.5);
    for (const conceptId of ['tense', 'sound']) {
      const result = await call(atlas + '/quiz', { conceptIds: [conceptId] });
      assert.equal(result.available, false);
      assert.equal(result.set, null);
      assert.match(result.guidanceHint, /快速过卡.*AI 语音抽查/);
    }
    const fallback = (await call(atlas + '/quiz', { conceptIds: ['bird'] })).set;
    const item = fallback.sections[0].items[0];
    assert.equal(item.audioScript, 'bird');
    assert.equal(item.options.length, 4);
    assert.equal(item.options.find((o: { optionId: string }) => o.optionId === item.correctOptionIds[0]).text, '鸟');
    const mixed = await call(atlas + '/quiz', { conceptIds: ['dog', 'bird', 'cat'], maxItems: 7 });
    assert.deepEqual(mixed.set.sections[0].items.map((i: { conceptIds: string[] }) => i.conceptIds[0]),
      ['cat', 'cat', 'cat', 'cat', 'cat', 'bird', 'dog']);
    const { set } = await call(atlas + '/quiz', { conceptIds: ['cat'], maxItems: 5 });
    assert.match(set.setId, /^atlas-quiz:/);
    assert.equal(set.setKind, 'dynamic_practice');
    const path = 'exercise-sets/' + encodeURIComponent(set.setId);
    const loaded = await call(path);
    assert.equal(loaded.attempt, null);
    assert.ok(loaded.set.sections[0].items.some((i: { audioUrl?: string }) => i.audioUrl === '/api/assets/audio/media'));
    const submit = path + '/submit-online';
    const correct = { itemKey: '1', isCorrect: true };
    assert.equal((await call(submit, { outcomes: [correct] })).marks[0].status, 'reviewed');
    for (const result of [{ isCorrect: false }, { isCorrect: true, assisted: true }]) {
      const { marks } = await call(submit, { outcomes: [{ itemKey: '2', ...result }, correct] });
      assert.equal(marks[0].status, 'needs_work');
      assert.equal(marks[0].markSource, 'atlas_quiz');
    }
    assert.equal(evidence.getExerciseSetAttempt(learnerId, set.setId), null);
    const reset = await call(atlas + '/reset', { scope: 'series', seriesId: 'pu1' });
    assert.equal(reset.round.roundNumber, 2);
    assert.equal((await call(atlas + '?seriesId=pu1')).round.roundNumber, 2);
    assert.equal((await call(pets)).progress.reviewedCount, 1);
    assert.equal((await call(atlas + '/reset', { scope: 'subject' })).previousLitCount, 1);
    assert.equal((await call(atlas)).progress.reviewedCount, 0);
    assert.deepEqual(evidence.listExerciseSetAttempts(learnerId, {}), attempts);
    assert.deepEqual(await evidence.queryLearnerSnapshot({ learnerId }), before);
  });

  await t.test('horizontal metrics, tri-state evidence and downloadable targeted bank', async () => {
    const { window, decisionCards, seriesSummary, conceptMatrix, independentAccuracy, insight } = await call(en + 'analytics?window=all');
    assert.equal(window, 'all');
    assert.equal(independentAccuracy, 0.5);
    const [dog] = conceptMatrix.rows;
    assert.equal(dog.conceptId, 'dog');
    assert.equal(dog.seriesCount, 2);
    assert.equal(dog.dimStates.decoding_reading, 'mastered');
    assert.equal(insight.conceptId, 'dog');
    assert.equal(insight.masteredDim, skillDimension);
    assert.equal(insight.gapDim, 'listening_comprehension');
    assert.deepEqual(new Set([insight.masteredSeriesTitle, insight.gapSeriesTitle]), new Set(['RAZ', 'Show']));
    assert.equal(decisionCards.items[0].displayText, 'dog');
    assert.equal(decisionCards.items[0].inExposedPool, false);
    await call('items/complete', { workId: 'video', skippedQuiz: true });
    assert.equal((await call(en + 'analytics?window=30d')).decisionCards.items[0].inExposedPool, true);
    assert.equal(seriesSummary.find((s: { seriesId: string }) => s.seriesId === 'pu1').cursorTitle, lessons[0].title);
    const raz = seriesSummary.find((s: { seriesId: string }) => s.seriesId === 'raz');
    assert.equal(raz.independentAccuracy, 0.5);
    assert.equal(raz.quizCoverage, 0.5);
    const drill = await call(en + 'concepts/cat/tristate');
    assert.equal(drill.dimensions.length, 2);
    assert.equal(drill.inMemoryDeck, true);
    assert.ok(drill.dimensions.some((d: { teachingObjective: { requiredBySeriesTitles: string[] } }) =>
      d.teachingObjective.requiredBySeriesTitles.includes('RAZ')));
    const lookup = drill.timeline.find((e: { kind: string }) => e.kind === 'lookup');
    assert.equal(lookup.seriesTitle, 'RAZ');
    assert.equal(lookup.workTitle, 'a');
    assert.equal(lookup.surfaceForm, 'Cat');
    assert.ok(drill.timeline.some((row: { kind: string }) => row.kind === 'lookup'));
    const result = await call(en + 'analytics/generate-targeted-practice', { conceptIds: ['cat'], title: 'Cat quiz' });
    assert.equal(result.questionCount, 1);
    const bank = await (await fetch(origin + result.bankUrl)).json();
    assert.equal(bank.questions[0].stem, 'Which animal says meow?');
    assert.match(result.launchUrl, /bankId=/);
  });

  await t.test('lesson queues, section practice and merged unit paper', async () => {
    const library = await call(en + 'papers');
    assert.deepEqual(library.series.map((s: { seriesId: string }) => s.seriesId), ['pu1']);
    assert.equal(library.series[0].currentUnitId, 'u7');
    const [unit] = library.series[0].units;
    assert.equal(unit.unitId, 'u7');
    assert.equal(unit.papers.length, 1);
    assert.equal(unit.papers[0].attemptSummary.status, 'unstarted');
    const queue = en + 'playlists/pu1';
    const addItems = lessons.map(({ workId, primaryAtomId: atomId }) => ({ workId, atomId }));
    const [main, ab] = addItems;
    assert.equal((await call(queue, { addItems }, 200, 'PATCH')).catalogLessons.length, 2);
    const lesson = 'lessons/' + encodeURIComponent(main.atomId);
    assert.equal((await call(lesson)).mediaItem.assetId, 'movie0');
    const done = await call('items/complete', main);
    assert.ok(done.shouldPromptPractice);
    assert.deepEqual(done.nextItem, { ...ab, lessonId: ab.atomId, title: lessons[1].title });
    assert.equal((await call(queue)).playlist.cursorAtomId, ab.atomId);
    const focus = (await call(en + 'home')).focusMaterial;
    assert.equal(focus.currentLesson.lessonId, ab.atomId);
    assert.equal(focus.remainingCount, 1);
    assert.ok((await call('items/complete', ab)).shouldPromptPractice);
    await call('exercise-sets/practice/submit-online', { outcomes: [{ itemKey: '1', isCorrect: true }] });
    assert.ok((await call(lesson)).practiceSet.completed);
    assert.equal((await call('items/complete', ab)).shouldPromptPractice, false);
    const edited = await call(queue, { reorderItems: [ab, main], jumpToWorkId: main.workId, jumpToAtomId: ab.atomId });
    assert.equal(edited.playlist.items[0].atomId, ab.atomId);
    assert.equal((await call(queue, { removeItems: [ab] }, 200, 'PATCH')).playlist.cursorAtomId, undefined);
    await call(queue + '/extend', { batchSize: 1 });
    await call('offline/external-completed', { workId: ab.workId, atomIds: [ab.atomId] });
    const external = (await call(queue)).playlist.items;
    assert.deepEqual(external.map((i: { status: string }) => i.status), ['completed', 'external_completed']);
    const cleared = await call(`works/${ab.workId}/external-completion`, { completed: false });
    assert.equal(cleared.status, 'not_started');
    assert.equal(evidence.getAtomProgress(learnerId, main.atomId)?.status, 'completed');
    assert.equal(evidence.getAtomProgress(learnerId, ab.atomId)?.status, 'not_started');
    const restored = (await call(queue)).playlist;
    assert.deepEqual(restored.items.map((i: { status: string }) => i.status), ['completed', 'not_started']);
    assert.equal(restored.cursorAtomId, ab.atomId);
    const path = 'exercise-sets/test7';
    const { set, conceptLabels } = await call(path);
    assert.equal(conceptLabels.cat, 'cat · 猫');
    assert.equal(set.sections[0].items[0].explanation, 'Listen for cat.');
    assert.equal(set.sections[0].items[0].audioUrl, '/api/assets/audio/media');
    assert.equal(set.printableUrl, '/api/assets/pdf/media');
    const speech = path + '/evaluate-speech';
    assert.ok((await call(speech, { itemKey: '2', transcript: 'it is a cat!' })).passed);
    assert.ok((await call(speech, { itemKey: '3', transcript: 'The cat eats fish.' })).passed);
    const online = await call(path + '/submit-online', { outcomes: ['1', '2', '3'].map(itemKey => ({ itemKey, isCorrect: true })) });
    assert.equal(online.attempt.status, 'in_progress');
    assert.equal(online.conceptLabels.cat, 'cat · 猫');
    const photos = ['data:image/png;base64,' + 'YWJj'.repeat(270000), 'data:image/webp;base64,YWJj'];
    assert.equal((await call(path + '/photo-grade/analyze', { photos })).items.length, 4);
    await call(path + '/photo-grade/confirm', { items: [{ itemKey: '4', status: 'wrong' }] });
    const { attempt } = await call(path);
    assert.deepEqual(attempt.modesUsed, ['online', 'photo_grade']);
    assert.equal(attempt.itemOutcomes['3'].source, 'ai_oral_evaluated');
    assert.equal(attempt.answeredItems, 4);
    assert.ok(evidence.getDimensionalMastery(learnerId, 'cat', skillDimension)?.evidenceSources?.includes('offline_photo_graded'));
    const analytics = await call(en + 'analytics');
    assert.equal(analytics.independentAccuracy, 5 / 7); // Two reader answers, one practice answer and four paper answers.
    const summary = analytics.seriesSummary.find((s: { seriesId: string }) => s.seriesId === 'pu1');
    assert.equal(summary.completedPaperCount, 1);
    assert.equal(summary.paperAccuracy, 0.75);
    await call('offline/external-completed', { ...main, atomIds: [main.atomId], completed: false, resetCompleted: true });
    assert.equal(evidence.getAtomProgress(learnerId, main.atomId)?.status, 'not_started');
    const reset = (await call(queue)).playlist;
    assert.deepEqual(reset.items.map((i: { status: string }) => i.status), ['not_started', 'not_started']);
    assert.equal(reset.cursorAtomId, ab.atomId);
    await call('items/complete', main);
    await call('items/complete', ab);
    await call(`works/${main.workId}/external-completion`, { atomIds: [main.atomId], completed: false, resetCompleted: true });
    assert.equal((await call(queue)).playlist.cursorAtomId, main.atomId);
    assert.ok(!('ungradedWorksheetCount' in summary));
    assert.ok((await call(en + 'concepts/cat/tristate')).timeline.some((e: { kind: string }) => e.kind === 'exercise_set'));
  });

  await t.test('deck routes share a lemma with the matrix and sync reviews across linked concepts', async () => {
    const deck = en + 'deck', lexeme = 'en:lexeme:look', sight = 'en:sight_word:look';
    const first = await call(deck, { surfaceText: 'looked', workId: 'b', source: 'reader_add' }, 201);
    assert.equal(first.item.canonicalKey, 'look');
    assert.deepEqual(first.item.linkedConceptIds, [lexeme, sight]);
    assert.equal(first.item.meaningBrief, '看');
    assert.equal(first.item.forms[0].seriesTitle, 'RAZ');
    assert.equal(first.item.forms[0].workTitle, 'b');
    const merged = await call(deck, { surfaceText: 'looks', conceptId: sight });
    assert.equal(merged.created, false);
    assert.equal(merged.item.forms.length, 2);
    const list = await call(deck + '?q=LOOKED&dueOnly=true&status=new');
    assert.equal(list.config.subtitle, '生词本');
    assert.equal(list.items.length, 1);
    assert.ok((await call('readers/a')).deckKeys.includes('looks'));
    await call(deck + '/look/review', { rating: 'bad' }, 400);
    await call(deck + '/look/review', { rating: 'known' });
    const known = evidence.getDimensionalMastery(learnerId, lexeme, skillDimension)!;
    assert.deepEqual(known.evidenceSources, ['self_rating']);
    assert.equal(known.status, 'learning');
    await call(deck + '/look/review', { rating: 'fuzzy' });
    const fuzzy = evidence.getDimensionalMastery(learnerId, lexeme, skillDimension)!;
    assert.equal(fuzzy.status, 'unstable');
    assert.equal(fuzzy.repetition.lapseCount, 1);
    assert.equal(fuzzy.repetition.nextReviewAt, fuzzy.repetition.lastReviewAt);
    await call(en + 'review/submit', { conceptId: sight, skillDimension: 'oral_expression', kind: 'flashcard',
      isCorrect: false, evidenceSource: 'self_rating' });
    const rows = (await call(en + 'analytics')).conceptMatrix.rows.filter((r: { canonicalKey: string }) => r.canonicalKey === 'look');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].conceptId, lexeme);
    assert.equal(rows[0].displayText, 'look');
    assert.equal(rows[0].subtype, 'lexeme');
    assert.equal(rows[0].seriesCount, 2);
    assert.ok(rows[0].surfaceForms.includes('looked'));
    const drill = await call(en + 'concepts/' + sight + '/tristate');
    assert.equal(drill.inMemoryDeck, true);
    assert.equal(drill.displayText, 'look');
    assert.equal(drill.timeline.filter((e: { kind: string }) => e.kind === 'mastery').length, 2);
    assert.ok(drill.dimensions.some((d: { skillDimension: string }) => d.skillDimension === 'oral_expression'));
    const patch = await call(deck + '/look', { status: 'mastered', meaningBrief: '观看' }, 200, 'PATCH');
    assert.equal(patch.item.masteredBy, 'manual');
    assert.equal(patch.item.meaningBrief, '观看');
    assert.equal((await call(deck + '/look', {}, 200, 'DELETE')).deleted, true);
    assert.equal((await call(en + 'concepts/' + lexeme + '/tristate')).inMemoryDeck, false);
    await call(deck + '/look/review', { rating: 'unknown' }, 404);
    const batch = await call('subjects/math/deck/batch', { words: ['  A   + B ', 'looks'] }, 201);
    assert.equal(batch.items[0].canonicalKey, 'a + b');
    assert.equal(batch.items[0].headword, 'A   + B');
    assert.equal(batch.items[1].canonicalKey, 'looks');
    assert.equal((await call('subjects/classical_poetry/deck')).summary.totalCount, 0);
  });

  await t.test('human pass creates missing mastery while revoke requires an existing row', async () => {
    const human = en + 'mastery/human-pass';
    const target = { conceptId: 'cat', skillDimension: 'oral_expression' };
    await call(human, { ...target, action: 'revoke' }, 404);
    const { mastery } = await call(human, { ...target, confirmedBy: 'parent' }, 200);
    assert.equal(mastery.status, 'unknown');
    assert.deepEqual(mastery.evidenceIds, []);
    assert.equal(mastery.humanOverride.confirmedBy, 'parent');
    assert.equal(mastery.humanOverride.pauseReviewReminders, true);
    assert.deepEqual(evidence.getDimensionalMastery(learnerId, target.conceptId, target.skillDimension), mastery);
  });

  await t.test('provider settings, redaction and TTS bytes', async () => {
    const preview = 'settings/tts-preview', settings = 'settings/providers';
    await call(preview, { text: '' }, 400);
    await call(preview, { text: 'hello' }, 503);
    const apiKey = 'local-secret';
    const saved = await call(settings, { llm: { apiKey, baseUrl, model: 'mock' }, vision: { apiKey, baseUrl }, asr: { apiKey, baseUrl }, realtime: { apiKey },
      tts: { baseUrl, apiKey, provider: 'openai', voice: 'echo' } }, 200, 'PUT');
    for (const config of [saved, await call(settings)]) {
      assert.doesNotMatch(JSON.stringify(config), /local-secret|"apiKey":/);
      for (const kind of ['llm', 'vision', 'asr', 'realtime', 'tts']) assert.equal(config[kind].hasApiKey, true);
    }
    const evaluate = 'exercise-sets/test7/evaluate-speech';
    assert.ok((await call(evaluate, { itemKey: '2', audioBase64: 'YWJj' })).passed);
    assert.equal((await call(evaluate, { itemKey: '3', transcript: 'cat' })).feedbackZh, '表达清楚');
    const vision = await call('exercise-sets/test7/photo-grade/analyze', { photos: ['data:image/png;base64,YWJj'] });
    assert.equal(vision.summaryZh, 'image_url');
    const speech = await fetch(api + preview, { method: 'POST', body: JSON.stringify({ text: 'Hello' }) });
    assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await speech.text(), 'preview');
    const seed = await call(settings, { tts: { provider: 'doubao', baseUrl, voice: 'voice', apiKey: 'seed-secret' } }, 200, 'PUT');
    assert.equal(seed.tts.resolvedProvider, 'doubao');
    assert.doesNotMatch(JSON.stringify(seed), /seed-secret/);
    assert.equal(await (await fetch(api + preview, { method: 'POST', body: JSON.stringify({ text: 'Hi' }) })).text(), 'seed');
  });
  await t.test('deck uses one model call for missing English glosses and survives an outage', async () => {
    const deck = en + 'deck';
    const leap = await call(deck, { surfaceText: 'leapt' }, 201);
    assert.equal(leap.item.headword, 'leap');
    assert.equal(leap.item.meaningBrief, '跳跃');
    const lookup = await call('readers/a/word-lookup', { surfaceText: 'Leapt' });
    assert.equal(lookup.deckCanonicalKey, 'leap');
    assert.equal(lookup.meaningBrief, '跳跃');
    await call(deck, { surfaceText: 'looked' }, 201);
    await call(deck, { surfaceText: 'my phrase', meaningBrief: '我的短语' }, 201);
    assert.equal(glossCalls, 1);
    const offline = await call(deck, { surfaceText: 'offline' }, 201);
    assert.equal(offline.item.meaningBrief, null);
    assert.equal(glossCalls, 2);
  });

  await t.test('packaged catalog, readers and prepared media support streaming without a video cache', async () => {
    await call('catalog', undefined, 404);
    await writeFile(join(dir, 'catalog.json'), '{"series":["pu1"]}');
    assert.deepEqual(await call('catalog'), { series: ['pu1'] });
    const media = [
      ['pu1/cover.webp', '/api/v2/content/series/pu1/cover.webp'],
      ['pu1/videos/movie.mp4', '/api/assets/movie0/media'],
      ['raz/reader-packs/page one.png', '/api/v2/reader-packs/series/raz/page%20one.png'],
      ...['pu1', 'pu1-items', 'pu1-audio'].map(key =>
        ['pu1/prepared-media/' + key + '/a.mp3', '/api/companion/prepared-media/' + key + '/a.mp3']),
      ...['peppa_s1', 'peppa_s2'].map(key =>
        [key + '/prepared-media/a.webp', '/api/companion/prepared-media/peppa/' + key + '/a.webp']),
    ];
    for (const [path, url] of media) {
      const file = join(dir, 'series', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, 'mp4v');
      for (const method of ['HEAD', 'GET']) {
        const response = await fetch(origin + url, { method });
        assert.equal(response.status, 200, url);
        assert.equal(response.headers.get('content-length'), '4');
        if (url.endsWith('cover.webp')) assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
        assert.equal(await response.text(), method === 'GET' ? 'mp4v' : '');
      }
    }
    assert.equal(existsSync(join(dir, 'video-cache')), false);
    await writeFile(join(dir, 'series/raz/reader-packs/b.json'), JSON.stringify({
      workId: 'b', seriesId, pages: [{ pageNumber: 1, imageRelPath: 'page one.png' }],
    }));
    assert.equal((await call('works/b')).hasReaderPack, true);
    assert.equal((await call('readers/b')).pack.pages[0].imageRelPath, media[2][1]);
    await call('reader-packs/series/raz/..%2Fcover.webp', undefined, 403);
  });

  await t.test('live phrase coach uses page and sentence context and rejects invalid model output', async () => {
    const input = { phrase: 'big cat', pageNumber: 2, sentenceText: 'Look here!' };
    assert.deepEqual(await call(explain, input), { ...coach, source: 'live_llm' });
    await call(explain, { ...input, pageText: 'Another page.' }, 502);
  });
});
