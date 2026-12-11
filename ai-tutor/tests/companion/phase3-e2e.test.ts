import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  validateContract, type BankData, type CadenceConfig, type CanonicalKnowledgeUnit, type MaterialCard,
  type LearnerLedgerResponse, type PracticeAttemptsSyncRequest, type PracticeAttemptsSyncResponse,
  type PracticeTodayResponse, type QuickLogObservationResponse, type ResourceAsset, type WeeklyPlan,
} from '@education-software/contracts';
import type { CompanionAlignmentPack, CompanionWrapUpResult } from '@education-software/contracts/companion';
import { writeUnitGraph } from '../fixtures/graph-fixture.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const execFileAsync = promisify(execFile);
const tutorRoot = fileURLToPath(new URL('../../', import.meta.url));
const pipelineRoot = new URL('../../../tools/content-pipeline/', import.meta.url);
const pipelineEntry = new URL('dist/index.js', pipelineRoot);
const tutorArgs = ['dist/mvp/server.js'];

async function tutorFixture(context: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-phase3-'));
  const banksDir = path.join(directory, 'banks');
  const database = path.join(directory, 'learner.sqlite');
  const env = {
    ...process.env, HOST: '', PORT: '0', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '', OPENAI_API_KEY: '',
    DOUBAO_ASR_API_KEY: '', DOUBAO_REALTIME_API_KEY: '', COURSE_ID: '', COURSE_LIBRARY_MODE: 'mock',
    COURSE_INDEX_FILE: path.join(directory, 'index.json'), COURSE_LIBRARY_ROOT: directory,
    COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'), COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'),
    TUTOR_PROFILE_FILE: path.join(tutorRoot, 'profiles/tutors/default.v1.json'),
    KNOWLEDGE_GRAPH_DB_PATH: '', LEARNER_DB_PATH: database, PRACTICE_BANKS_DIR: banksDir, PRACTICE_APP_ORIGIN: '',
  };
  let stop: (() => Promise<void>) | undefined;
  context.after(async () => {
    await stop?.();
    await rm(directory, { recursive: true, force: true });
  });

  async function start(overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, tutorArgs, { cwd: tutorRoot, env: { ...env, ...overrides } });
    const closed = once(child, 'close');
    stop = async () => { child.kill(); await closed; };
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    let stdout = '';
    const signal = AbortSignal.timeout(30_000);
    try {
      for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal })) {
        stdout += String(chunk);
        const origin = stdout.match(/https?:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (origin) {
          child.stdout.resume();
          return origin;
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    assert.fail(`Tutor did not start.\n${stdout}\n${stderr}`);
  }

  return { directory, banksDir, database, env, start };
}

test('compiled Tutor rejects either half of the HTTPS configuration', async context => {
  const { env } = await tutorFixture(context);
  for (const key of ['HTTPS_CERT_FILE', 'HTTPS_KEY_FILE']) {
    await assert.rejects(execFileAsync(process.execPath, tutorArgs, {
      cwd: tutorRoot, env: { ...env, [key]: 'unused.pem' }, timeout: 30_000,
    }), { code: 1, stderr: /Set both HTTPS_CERT_FILE and HTTPS_KEY_FILE/ });
  }
});

test('compiled Tutor starts with a trusted test PEM and uses the HTTPS request origin', async context => {
  const { directory, start } = await tutorFixture(context);
  const cert = path.join(directory, 'cert.pem');
  const key = path.join(directory, 'key.pem');
  try {
    await execFileAsync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:tutor.phase3.example', '-out', cert, '-keyout', key,
    ], { timeout: 10_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    context.skip('openssl is unavailable');
    return;
  }
  const origin = await start({ HOST: '127.0.0.1', HTTPS_CERT_FILE: cert, HTTPS_KEY_FILE: key });
  assert.match(origin, /^https:\/\/127\.0\.0\.1:[1-9]\d*$/);
  const ca = await readFile(cert);
  const url = `${origin}/api/practice/today?curriculumId=test`;
  for (const requestOrigin of ['https://tutor.phase3.example', 'https://192.168.1.20:5173']) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpsGet(url, {
        ca, headers: { Host: 'tutor.phase3.example', Origin: requestOrigin }, signal: AbortSignal.timeout(5000),
      }, resolve).on('error', reject);
    });
    assert.equal(response.statusCode, 200, JSON.stringify(await json(response)));
    assert.equal(response.headers['access-control-allow-origin'], requestOrigin);
  }
});

test('Phase 3 learner evidence loop using the synthetic Unit 7 fixture', async context => {
  // The common build compiles Tutor and the shared packages. Build the pipeline on a fresh checkout.
  if (!existsSync(pipelineEntry)) {
    await execFileAsync(process.execPath, [fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
      '-p', fileURLToPath(pipelineRoot)], { timeout: 60_000 });
  }
  const {
    buildKnowledgeGraph, scheduleWeeklyPlan, generatePlannedExercises, materializeBankMedia,
    packPracticeBankZip, verifyPracticeBankZip, readLearnerSignalsFromSqlite,
  } = await import(pipelineEntry.href);
  const fixture: {
    learnerId: string; bankData: BankData; weeklyPlan: WeeklyPlan; cadenceConfig: CadenceConfig;
    knowledgeUnits: CanonicalKnowledgeUnit[]; materialCards: MaterialCard[]; resourceAssets: ResourceAsset[];
  } = JSON.parse(await readFile(new URL('../fixtures/w1-english-unit7/unit7-e2e-fixture.json', import.meta.url), 'utf8'));
  const { learnerId, cadenceConfig: cadence, weeklyPlan, resourceAssets } = fixture;
  const { curriculumId } = cadence;
  const permission = 'en.grammar.can_permission';
  const phonics = 'en.phonics.sh';
  const putOn = 'en.chunk.put_on';
  const paperUnit = 'en.grammar.present_continuous';
  const paperTrap = 'trap_present_continuous_missing_be';
  const { directory, database, banksDir, start } = await tutorFixture(context);
  const spellingOptions = fixture.bankData.questions.find(question => question.canonicalUnitKeys?.includes(phonics))!.options;
  const { knowledgeUnits, materialCards } = buildKnowledgeGraph({
    backboneUnits: fixture.knowledgeUnits.map(unit => unit.unitKey === phonics
      ? { ...unit, canonicalExamples: spellingOptions.map(({ text }) => text) }
      : unit),
    materialCards: fixture.materialCards,
  });
  const schedule = { cadence, knowledgeUnits, materialCards };
  const { plan }: { plan: WeeklyPlan } = scheduleWeeklyPlan({
    ...schedule, planId: weeklyPlan.planId, weekLabel: weeklyPlan.weekLabel,
    currentBackboneUnitKeys: weeklyPlan.activeKnowledgeWindow.tier1FocusKeys, asOfIso: '2026-12-07T00:00:00Z',
  });
  const question = fixture.bankData.questions.find(question => question.canonicalUnitKeys?.includes(permission))!;
  const screenItem = {
    id: question.id, promptText: question.stem, options: question.options, correctOptionIds: question.correctOptionIds,
    canonicalUnitKeys: [permission], skillTags: question.skillTags, sourceAnchor: question.sourceAnchor,
  };
  const transferItem = {
    ...screenItem, id: 'permission-transfer', promptText: 'How do you ask permission to borrow a pencil?',
    options: [{ id: 'a', text: 'I can borrow a pencil.' }, { id: 'b', text: 'Can I borrow a pencil?' }],
  };
  const { bankData: bank, mediaTasks }: { bankData: BankData; mediaTasks: unknown[] } = generatePlannedExercises({
    bankId: fixture.bankData.bankId, version: fixture.bankData.version, title: fixture.bankData.title,
    meta: fixture.bankData.meta, plan, knowledgeUnits, screenItems: [screenItem, transferItem],
  });
  const optionAudio = question.options.flatMap(({ audio, text }) => audio ? [{ kind: 'tts', outputRelPath: audio, text }] : []);
  const mediaFiles = await materializeBankMedia({ mediaTasks: [...mediaTasks, ...optionAudio], mediaMode: 'synthetic' });
  assert.ok(mediaFiles.size > 0, 'the generated bank includes synthetic playback media');
  const { zipBytes } = packPracticeBankZip({ bankData: bank, mediaFiles });
  const zipFile = `${bank.bankId}-${bank.version}.zip`;
  await mkdir(banksDir);
  await Promise.all([
    writeFile(path.join(banksDir, 'unit 7.json'), JSON.stringify(bank)),
    writeFile(path.join(banksDir, zipFile), zipBytes),
  ]);
  writeUnitGraph(path.join(directory, 'knowledge-graph.sqlite'), knowledgeUnits, resourceAssets);
  const store = LocalDataStore.open(database);
  store.getOrCreateLocalLearner(learnerId);
  store.knowledge.saveWeeklyPlan({ ...plan, status: 'active' });
  store.close();
  const origin = await start({ LOCAL_LEARNER_ID: learnerId });
  assert.match(origin, /^http:\/\/127\.0\.0\.1:/);
  const request = (route: string, body?: unknown) => fetch(origin + route, {
    signal: AbortSignal.timeout(5000),
    ...(body !== undefined && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  async function api<T>(route: string, body?: unknown, status = 200): Promise<T> {
    const response = await request(route, body);
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const ledger = (unitKey: string) => api<LearnerLedgerResponse>(`/api/learner/ledger?unitKey=${unitKey}`);

  await context.test('E2E.1 publishes the Week 1 plan and a verifiable ZIP', async () => {
    type Today = PracticeTodayResponse & { banks: (PracticeTodayResponse['banks'][number] & { zipPath?: string })[] };
    const route = `/api/practice/today?curriculumId=${curriculumId}&date=2026-12-07`;
    const today = await api<Today>(route);
    const validation = validateContract('practiceTodayResponse', today);
    assert.ok(validation.ok, validation.errors.join('\n'));
    assert.equal(today.learnerId, learnerId);
    assert.equal(today.planId, plan.planId);
    assert.deepEqual(today.activeKnowledgeWindow, plan.activeKnowledgeWindow);
    assert.deepEqual(today.banks, [{
      bankId: bank.bankId, version: bank.version, questionCount: bank.questions.length,
      dataPath: '/api/practice/banks/unit%207.json', zipPath: `/api/practice/banks/${zipFile}`,
    }]);
    const archive = await request(today.banks[0].zipPath!);
    assert.equal(archive.status, 200);
    assert.equal(archive.headers.get('content-type'), 'application/zip');
    const verified = verifyPracticeBankZip(new Uint8Array(await archive.arrayBuffer()));
    assert.ok(verified.ok, verified.errors.join('\n'));
    assert.deepEqual(verified.bankData, await api<BankData>(today.banks[0].dataPath));

    await rename(path.join(banksDir, zipFile), path.join(banksDir, `${bank.bankId}.zip`));
    assert.equal((await api<Today>(route)).banks[0].zipPath, `/api/practice/banks/${bank.bankId}.zip`);
    await rename(path.join(banksDir, `${bank.bankId}.zip`), path.join(banksDir, 'unit 7.zip'));
    assert.equal((await api<Today>(route)).banks[0].zipPath, '/api/practice/banks/unit%207.zip');
  });

  await context.test('E2E.2 deduplicates attempts and promotes distinct, spaced successes', async () => {
    type Attempt = PracticeAttemptsSyncRequest['attempts'][number];
    const attempt = (attemptId: string, questionId: string, submittedAt: string, isCorrect: boolean): Attempt => {
      const item = bank.questions.find(item => item.id === questionId)!;
      const selectedOptionIds = isCorrect ? item.correctOptionIds : [item.options.find(({ id }) => !item.correctOptionIds.includes(id))!.id];
      return { attemptId, bankId: bank.bankId, questionId, submittedAt, revision: item.revision, selectedOptionIds, isCorrect };
    };
    const sync = (entry: Attempt) => api<PracticeAttemptsSyncResponse>('/api/practice/attempts/sync', { learnerId, attempts: [entry] });
    const wrong = attempt('wrong', screenItem.id, '2026-12-07T08:00:00Z', false);
    assert.deepEqual(await sync(wrong), { acceptedAttemptIds: ['wrong'], duplicateAttemptIds: [] });
    const unstable = await ledger(permission);
    assert.equal(unstable.dimensionalMastery[0].status, 'unstable');
    assert.equal(unstable.misconceptions[0].unitKey, permission);
    assert.equal(unstable.misconceptions[0].occurrenceCount, 1);
    assert.deepEqual(await sync(wrong), { acceptedAttemptIds: [], duplicateAttemptIds: ['wrong'] });
    assert.deepEqual(await ledger(permission), unstable);

    await sync(attempt('correct', screenItem.id, '2026-12-08T09:00:00Z', true));
    await sync(attempt('repeat', screenItem.id, '2026-12-09T10:00:00Z', true));
    assert.equal((await ledger(permission)).dimensionalMastery[0].status, 'learning');
    await sync(attempt('transfer', transferItem.id, '2026-12-10T11:00:00Z', true));
    const [mastery] = (await ledger(permission)).dimensionalMastery;
    assert.equal(mastery.status, 'mastered');
    assert.deepEqual(mastery.distinctSuccessQuestionIds, [screenItem.id, transferItem.id]);

    const phonicsQuestion = bank.questions.find(item => item.canonicalUnitKeys?.includes(phonics))!;
    await sync(attempt('phonics-gap', phonicsQuestion.id, '2026-12-10T11:05:00Z', false));
  });

  await context.test('E2E.3 aligns bilingual instructions and stores the wrap-up observation', async () => {
    const tutorProfileId = 'english-early-native.v1';
    const { alignment, staticPrefix, dynamicSuffix } = await api<{
      alignment: CompanionAlignmentPack; staticPrefix: string; dynamicSuffix: string;
    }>('/api/companion/align', { inputKind: 'camera', mode: 'adhoc', tutorProfileId, curriculumId });
    assert.match(staticPrefix, /Start in en-GB\./);
    assert.match(staticPrefix, /clarification in zh-CN/);
    assert.match(dynamicSuffix, /en\.phonics\.sh: sh \/ʃ\/ \(unstable\) \[mock-power-up-u7-guide\]/);
    const { sessionId } = alignment;
    const note = 'Recognised the chunk in conversation.';
    const wrapUp = await api<CompanionWrapUpResult>('/api/companion/wrap-up', {
      sessionId, alignment, durationMs: 5000, turns: [],
      observations: [{ unitKey: 'en.chunk.jump_in', skillDimension: 'listening', polarity: 'positive_signal', note }],
    });
    const store = LocalDataStore.open(database);
    try {
      const saved = store.learnerState.listObservations(learnerId, { sessionId, channel: 'companion_voice' });
      assert.equal(saved.length, 1);
      assert.deepEqual(wrapUp.candidateEvidenceIds, [saved[0].observationId]);
      assert.equal(saved[0].note, note);
    } finally {
      store.close();
    }
  });

  await context.test('E2E.4 carries quick-log evidence and the paper trap into Week 2 review', async () => {
    const log = (body: unknown) => api<QuickLogObservationResponse>('/api/observations/quick-log', body, 201);
    const spoken = await log({
      unitKey: putOn, channel: 'companion_voice', polarity: 'positive_signal',
      skillDimension: 'oral_production', note: 'Said “put on your boots”.',
    });
    const paper = await log({
      unitKey: paperUnit, channel: 'paper_homework', polarity: 'confirmed_gap',
      skillDimension: 'written_accuracy', note: 'Left out the auxiliary in the workbook.', trapId: paperTrap,
    });
    assert.deepEqual((await ledger(putOn)).observations, [spoken.observation]);
    assert.deepEqual((await ledger(paperUnit)).observations, [paper.observation]);
    const signals: Pick<LearnerLedgerResponse, 'learnerId' | 'misconceptions'> & {
      masteryStates: LearnerLedgerResponse['dimensionalMastery'];
    } = readLearnerSignalsFromSqlite(database);
    assert.equal(signals.learnerId, learnerId);
    assert.ok(signals.masteryStates.some(state => state.unitKey === putOn && state.evidenceIds.includes(spoken.observation.observationId)));
    assert.ok(signals.masteryStates.some(state => state.unitKey === paperUnit && state.status === 'unstable'
      && state.evidenceIds.includes(paper.observation.observationId)));
    assert.ok(signals.misconceptions.some(record => record.unitKey === paperUnit && record.trapId === paperTrap));

    const week2 = {
      ...schedule, planId: 'phase3-week-2', weekLabel: '2026-W51',
      currentBackboneUnitKeys: ['en.chunk.jump_in'], asOfIso: '2026-12-14T00:00:00Z',
    };
    const baseline: WeeklyPlan = scheduleWeeklyPlan(week2).plan;
    const replanned: WeeklyPlan = scheduleWeeklyPlan({ ...week2, ...signals }).plan;
    assert.ok(!baseline.activeKnowledgeWindow.rollingReviewKeys.includes(paperUnit));
    assert.ok(!baseline.activeKnowledgeWindow.referenceTrapIds.includes(paperTrap));
    assert.ok(replanned.activeKnowledgeWindow.rollingReviewKeys.includes(paperUnit));
    assert.ok(replanned.activeKnowledgeWindow.referenceTrapIds.includes(paperTrap));
  });
});
