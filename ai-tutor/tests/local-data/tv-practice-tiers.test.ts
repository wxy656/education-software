import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { validateContract, type GraphProtocolClient, type PracticeTodayResponse } from '@education-software/contracts';
import { createKnowledgeApi } from '../../mvp/knowledge-api.js';
import { createProtocolApi } from '../../mvp/protocol-api.js';
import { LocalDataStore } from '../../src/local-data/index.js';

test('weekly TV export and today use elapsed hours and active interventions without changing ordinary banks', async t => {
  const now = '2026-12-08T09:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const dir = mkdtempSync(join(tmpdir(), 'tv-tiers-'));
  const practiceBanksDir = join(dir, 'banks');
  const store = LocalDataStore.open(join(dir, 'learner.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { learnerId } = store.getOrCreateLocalLearner();
  const weekLabel = '2026-W50';
  const curriculumId = 'english';
  const planId = 'week';
  const skillDimension = 'listening_comprehension';
  const conceptId = 'boots';
  const graph = {
    resolveConceptId: async (id: string) => id,
    getConceptNeighborhood: async () => undefined,
    listSeries: async () => [],
    getWorkDetail: async () => ({
      work: { workId: 'book' }, appearances: [],
      atoms: [{ atomId: 'a', workId: 'book', atomType: 'reader_text' }],
    }),
  } as unknown as GraphProtocolClient;
  const preparedMediaDir = join(dir, 'prepared-media');
  mkdirSync(join(preparedMediaDir, 'peppa'), { recursive: true });
  writeFileSync(join(preparedMediaDir, 'peppa', 'boots.mp3'), 'audio');
  writeFileSync(join(preparedMediaDir, 'boots.webp'), 'image');
  const items = ['primary', 'conditional', 'reserve'].map(taskTier => ({
    itemId: taskTier, taskTier, workId: 'book', atomId: 'a', conceptIds: [conceptId], skillDimension,
    interactionFormId: 'single_choice', verificationAspect: 'meaning', prompt: 'Choose',
    sourceAnchor: { assetId: 'book' }, audioRelPath: 'prepared-media/peppa/boots.mp3', imageRelPath: 'boots.webp',
    options: [{ optionId: 'a', text: 'boots' }, { optionId: 'b', text: 'coat' }], correctOptionIds: ['a'],
    ...(taskTier === 'conditional' && { unlockAfterEvidence: { conceptId, skillDimension, minElapsedHours: 24 } }),
  }));
  const body = {
    effectivePolicy: { curriculumProfile: { curriculumId, mainSeriesId: 'books', tierByPedagogicalRole: {} },
      weekLabel, skillWeights: {}, seriesTargets: {}, carryOverUnfinished: true },
    delivery: { plan: { planId, curriculumId, weekLabel, status: 'draft', slots: [], generatedAt: now },
      lessonBriefs: [], offlineTaskCards: [], assessmentSet: { assessmentSetId: 'set', items } },
  };
  let result = '';
  const deps = {
    practiceBanksDir, getStore: () => store, getGraph: () => graph, jsonBody: async () => body,
    send: (_res: ServerResponse, status: number, data: unknown) => {
      result = JSON.stringify(data);
      assert.equal(status, 200, result);
    },
  };
  const publish = createProtocolApi({ ...deps, preparedMediaDir, getSemanticMode: () => 'rule',
    getLlm: () => { throw new Error('unexpected LLM request'); } });
  const res = { setHeader() { return this; } } as unknown as ServerResponse;
  await publish({ method: 'POST', headers: {} } as IncomingMessage, res, new URL('http://localhost/api/planner/publish'));
  const bankId = 'weekly-2026-W50';
  const dataFile = bankId + '.json';
  const zipFile = bankId + '.zip';
  assert.deepEqual(JSON.parse(result).exportedPracticeBank, { bankId, version: now, questionCount: 3, dataFile, zipFile });
  const bank = JSON.parse(readFileSync(join(practiceBanksDir, dataFile), 'utf8'));
  const files = unzipSync(readFileSync(join(practiceBanksDir, zipFile)));
  assert.deepEqual(JSON.parse(strFromU8(files['questions.json'])), bank);
  const q = bank.questions[0];
  assert.deepEqual(JSON.parse(strFromU8(files['bank-manifest.json'])), {
    bankId, version: now, formatVersion: 1, name: '本周互动练习 · ' + weekLabel, questionCount: 3,
    resources: ['questions.json', q.audio.question, q.stemImage],
  });
  assert.equal(strFromU8(files[q.audio.question]), 'audio');
  assert.equal(strFromU8(files[q.stemImage]), 'image');
  assert.equal(q.taskTier, 'primary');
  assert.equal(q.interactionFormId, 'single_choice');
  assert.equal(q.verificationAspect, 'meaning');
  writeFileSync(join(practiceBanksDir, 'weekly-2026-W49.json'), JSON.stringify({
    bankId: 'weekly-2026-W49', title: '上周旧题包', version: '2026-12-01T00:00:00.000Z',
    meta: { curriculumId, planId: 'old-week' },
    questions: [{ ...q, id: 'stale', taskTier: 'primary' }],
  }));
  writeFileSync(join(practiceBanksDir, 'poetry.json'), JSON.stringify({
    bankId: 'poetry', title: '古诗词', version: '1', questions: [{ ...q, id: 'poem', taskTier: undefined }],
  }));
  assert.equal(bank.meta?.planId, planId);
  const knowledge = createKnowledgeApi(deps);
  async function today(date = '') {
    const url = new URL('http://localhost/api/practice/today?curriculumId=english' + date);
    await knowledge({ method: 'GET', headers: {} } as IncomingMessage, res, url);
    const response: PracticeTodayResponse = JSON.parse(result);
    assert.ok(validateContract('practiceTodayResponse', response).ok);
    assert.equal(response.banks.some(b => b.bankId === 'weekly-2026-W49'), false);
    assert.deepEqual(response.banks.find(b => b.bankId === 'poetry'), {
      bankId: 'poetry', version: '1', dataPath: '/api/practice/banks/poetry.json', questionCount: 1,
    });
    return response.banks.find(b => b.bankId === bankId)!;
  }
  await store.learnerState.recordEvidence(learnerId, {
    kind: 'practice_attempt', bankId, questionId: 'primary', attemptId: 'success', conceptIds: [conceptId],
    skillDimension, isCorrect: true, independence: 'independent', submittedAt: '2026-12-07T10:00:00.000Z',
  });
  const initial = await today();
  assert.equal(initial.zipPath, '/api/practice/banks/' + zipFile);
  assert.deepEqual(initial.activeQuestionIds, ['primary']);
  assert.deepEqual(initial.reserveQuestionIdsByConcept, { boots: ['reserve'] });
  assert.deepEqual((await today('&date=2026-12-08')).activeQuestionIds, ['primary', 'conditional']);
  await store.learnerState.saveStageIntervention({
    learnerId, planId, interventionId: 'help', conceptId, action: 'activate_reserve', status: 'active',
    activatedItemIds: ['reserve', 'conditional'], createdAt: now, updatedAt: now,
  });
  const active = await today();
  assert.deepEqual(active.activeQuestionIds, ['primary', 'conditional', 'reserve']);
  assert.deepEqual(active.reserveQuestionIdsByConcept, {});
  await publish({ method: 'POST', headers: {} } as IncomingMessage, res, new URL('http://localhost/api/planner/export-practice-bank'));
  assert.equal(JSON.parse(result).exportedPracticeBank.bankId, bankId);
});
