import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import {
  validateContract, type BankData, type CanonicalKnowledgeUnit, type ContractName, type DimensionalMasteryState,
  type LearnerLedgerResponse, type ResourceAsset, type WeeklyPlan,
} from '@education-software/contracts';
import { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import { writeUnitGraph } from '../fixtures/graph-fixture.js';
import { openCompanionHistory } from '../../mvp/companion-history.js';
import { companionRealtimeReadiness } from '../../mvp/companion-realtime-proxy.js';
import { createCompanionService } from '../../mvp/companion-service.js';
import { transcribeBufferedLiveAudio } from '../../mvp/live-asr-provider.js';
import { loadProfileRegistry } from '../../mvp/profile-registry.js';
import { CourseCatalog } from '../../src/course-catalog/catalog.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const profilesDir = fileURLToPath(new URL('../../profiles/', import.meta.url));
const defaultFile = path.join(profilesDir, 'tutors', 'primary-math-lower-grades.v1.json');
const english = 'english-early-native.v1';
const fixture = JSON.parse(await readFile(new URL('../fixtures/w1-english-unit7/unit7-e2e-fixture.json', import.meta.url), 'utf8')) as {
  learnerId: string;
  knowledgeUnits: CanonicalKnowledgeUnit[];
  resourceAssets: ResourceAsset[];
  weeklyPlan: WeeklyPlan;
  dimensionalMastery: DimensionalMasteryState[];
  bankData: BankData;
};
const { learnerId, knowledgeUnits, resourceAssets, weeklyPlan, dimensionalMastery, bankData } = fixture;
const otherUnit = { ...knowledgeUnits[0], unitKey: 'out-of-scope', unitId: 'other-work', curriculumId: 'another-curriculum' };
const { curriculumId } = weeklyPlan;
const putOn = 'en.chunk.put_on';
const phonics = 'en.phonics.sh';
const permission = 'en.grammar.can_permission';
const presentContinuous = 'en.grammar.present_continuous';
const alignRequest = { inputKind: 'camera', mode: 'adhoc' };
const audio = Buffer.from('synthetic audio');

function assertContract(name: ContractName, value: unknown) {
  const validation = validateContract(name, value);
  assert.ok(validation.ok, `${name}: ${validation.errors.join(', ')}`);
}

async function temporaryDirectory(context: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-w3-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('profile registry loads bundled profiles and a configured default outside the profiles directory', async context => {
  const registry = await loadProfileRegistry({ profilesDir, defaultTutorProfileFile: defaultFile });
  assert.deepEqual(registry.listTutorProfiles().map(({ slug }) => slug), [
    'adult-workplace-english.v1', 'default.v1', english, 'primary-math-lower-grades.v1',
  ]);
  assert.deepEqual(registry.listLanguagePolicies().map(({ policyId }) => policyId), [english]);
  const resolved = registry.resolve({ tutorProfileId: english });
  assert.equal(resolved.subjectId, 'english');
  assert.equal(resolved.subjectAdapter?.subjectId, 'english');
  assert.equal(resolved.languagePolicy?.asrLanguage, 'auto');
  assert.equal(registry.getTutorProfile('english-early-native'), resolved.tutorProfile);
  assert.equal(registry.getTutorProfile(resolved.tutorProfile.tutorProfileId), resolved.tutorProfile);
  assert.equal(registry.getLanguagePolicy(english), resolved.languagePolicy);
  assert.equal(registry.resolve({}).languagePolicy, undefined);
  assert.throws(() => registry.resolve({ tutorProfileId: 'missing' }), { statusCode: 404 });
  assert.throws(() => registry.resolve({ languagePolicyId: 'missing' }), { statusCode: 404 });

  const directory = await temporaryDirectory(context);
  const customDefault = path.join(directory, 'custom.json');
  await writeFile(customDefault, JSON.stringify({ ...resolved.tutorProfile, title: 'Configured tutor' }));
  const customRegistry = await loadProfileRegistry({ profilesDir, defaultTutorProfileFile: customDefault });
  assert.equal(customRegistry.resolve({}).tutorProfile.title, 'Configured tutor');
  assert.equal(customRegistry.resolve({}).languagePolicy, undefined);
});

test('buffered ASR accepts auto detection, base languages and bounded vocabulary prompts', async () => {
  for (const [language, expected, prompt] of [
    ['AuTo', null, '  boots, put on  '], ['en-GB', 'en', 'a'.repeat(900)], [undefined, 'zh', '  '],
  ] as const) {
    const req = Object.assign(Readable.from([audio]), { headers: { 'content-type': 'audio/wav' } }) as unknown as IncomingMessage;
    const result = await transcribeBufferedLiveAudio(req, {
      apiKey: 'fixture-key', baseUrl: 'https://provider.test', model: 'whisper-1', language, prompt,
      fetchImpl: async (_url, init) => {
        assert.ok(init?.body instanceof FormData);
        assert.equal(init.body.get('language'), expected);
        assert.equal(init.body.get('prompt'), prompt.trim().slice(0, 800) || null);
        return Response.json({ text: 'put on your boots' });
      },
    });
    assert.equal(result.text, 'put on your boots');
  }
});

async function companionFixture(context: TestContext) {
  const directory = await temporaryDirectory(context);
  const store = LocalDataStore.open(':memory:');
  const learner = store.getOrCreateLocalLearner();
  const history = openCompanionHistory(path.join(directory, 'learner.sqlite'));
  const graphFile = path.join(directory, 'knowledge-graph.sqlite');
  writeUnitGraph(graphFile, [...knowledgeUnits, otherUnit], resourceAssets);
  const graph = SqliteKnowledgeGraphClient.open(graphFile);
  context.after(() => { history.close(); store.close(); graph.close(); });
  store.learnerState.saveLegacyWeeklyPlan(weeklyPlan);
  const profileRegistry = await loadProfileRegistry({ profilesDir, defaultTutorProfileFile: defaultFile });
  const service = createCompanionService({
    controlPlane: createCompanionControlPlane({ getGraph: () => graph, getStore: () => store }),
    courseCatalog: new CourseCatalog(), tutorProfile: profileRegistry.defaultTutorProfile, profileRegistry,
    graphClient: graph, learnerState: store.learnerState, readLearner: () => learner, readStoredCourses: () => [],
    speech: { remoteTTS: false, remoteStreamingASR: false, remoteBufferedASR: false, browserFallback: true },
    realtime: companionRealtimeReadiness({}), history,
  });
  return { service, state: store.learnerState, graph };
}

test('companion alignment puts bilingual policy, weekly focus and traps in the cache prefix', async context => {
  const { service, state: learnerState } = await companionFixture(context);
  for (const state of dimensionalMastery) learnerState.upsertDimensionalMastery(state);
  learnerState.upsertDimensionalMastery({ ...dimensionalMastery[1], unitKey: otherUnit.unitKey });
  const request = { ...alignRequest, tutorProfileId: english, curriculumId };
  const aligned = await service.align({ ...request, parentNote: 'Give extra time' });
  assert.ok('staticPrefix' in aligned);
  assert.equal(aligned.languagePolicy?.policyId, english);
  for (const part of ['Start in en-GB.', 'clarification in zh-CN', 'put on', 'Leaves out the form of be']) {
    assert.ok(aligned.staticPrefix?.includes(part), part);
  }
  assert.ok(aligned.dynamicSuffix?.includes(`${phonics}: sh /ʃ/ (review_due) [mock-power-up-u7-guide]`));
  assert.doesNotMatch(aligned.dynamicSuffix ?? '', /out-of-scope|en\.word\.boots/);
  assert.equal(aligned.instructions, `${aligned.staticPrefix}\n${aligned.dynamicSuffix}`);
  const changedNote = await service.align({ ...request, parentNote: 'Try another example' });
  assert.ok('staticPrefix' in changedNote);
  assert.equal(changedNote.staticPrefix, aligned.staticPrefix);
  assert.notEqual(changedNote.dynamicSuffix, aligned.dynamicSuffix);
  const focused = await service.align({ ...alignRequest, activeFocusUnitKeys: [permission] });
  assert.ok('staticPrefix' in focused);
  assert.match(focused.staticPrefix ?? '', /Active focus terms: Can I \.\.\.\?/);

  const legacy = await service.align(alignRequest);
  assert.equal(legacy.instructions, [legacy.staticPrefix, legacy.dynamicSuffix].filter(Boolean).join('\n'));
  assert.equal(legacy.interactionPolicy.micModeDuringPlayback, 'open');
});

test('companion wrap-up isolates explicit observations from unrelated linked units', async context => {
  const { service, state, graph } = await companionFixture(context);
  const { alignment } = await service.align(alignRequest);
  const linkedOnly = 'en.chunk.take_off';
  const body = {
    sessionId: alignment.sessionId, alignment, durationMs: 5000,
    turns: [{ role: 'director', event: 'hint', questionId: 'puddle', text: 'Try the verb be.' }],
    linkedUnitKeys: [putOn, linkedOnly, linkedOnly],
    observations: [
      { unitKey: putOn, skillDimension: 'listening', polarity: 'positive_signal', note: 'Recognised the phrase.' },
      { unitKey: presentContinuous, skillDimension: 'oral_production', polarity: 'hesitation_or_hint',
        note: 'Needed a cue for the auxiliary.', trapId: 'missing-be' },
    ],
  };
  await assert.rejects(service.wrapUp({
    ...body, observations: [...body.observations, { unitKey: putOn, polarity: 'invalid' }],
  }), { statusCode: 400 });
  assert.equal(state.listObservations(learnerId).length, 0);
  const result = await service.wrapUp(body);
  assert.equal(result.candidateEvidenceIds.length, 2);
  const saved = state.listObservations(learnerId, { sessionId: alignment.sessionId, channel: 'companion_voice' });
  assert.deepEqual(new Set(result.candidateEvidenceIds), new Set(saved.map(({ observationId }) => observationId)));
  assert.ok(!saved.some(observation => observation.unitKey === linkedOnly));
  assert.equal(saved.find(observation => observation.unitKey === putOn)?.polarity, 'positive_signal');
  assert.equal(await graph.getConceptNeighborhood(linkedOnly), null);
  assert.equal((await graph.getConceptNeighborhood(putOn))?.concept.displayText, 'put on');
  const snapshot = await state.queryLearnerSnapshot({ learnerId });
  assert.equal(snapshot.mastery.find(row => row.conceptId === putOn && row.skillDimension === 'listening')?.status, 'learning');
  assert.equal(snapshot.misconceptions.some(row => row.conceptId === putOn), false);
  assert.equal(snapshot.misconceptions.find(row => row.conceptId === presentContinuous)?.trapId, 'missing-be');
});

test('W3 live routes share the profile, plan and learner ledger across clients and restarts', { timeout: 70000 }, async context => {
  const directory = await temporaryDirectory(context);
  const database = path.join(directory, 'learner.sqlite');
  const banksDir = path.join(directory, 'banks');
  const bankFile = 'unit 7.json';
  const bank = {
    ...bankData,
    questions: bankData.questions.map(question => question.canonicalUnitKeys?.includes(permission)
      ? { ...question, trapId: 'permission-vs-ability' } : question),
  };
  await mkdir(banksDir);
  await writeFile(path.join(banksDir, bankFile), JSON.stringify(bank));
  await writeFile(path.join(banksDir, 'unrelated.json'), JSON.stringify({
    ...bankData, bankId: 'unrelated-bank', meta: { curriculumId: 'other' },
  }));
  await writeFile(path.join(banksDir, 'invalid.json'), '{');
  const store = LocalDataStore.open(database);
  store.getOrCreateLocalLearner();
  writeUnitGraph(path.join(directory, 'knowledge-graph.sqlite'), knowledgeUnits.map(unit =>
    unit.unitKey === putOn ? { ...unit, unitId: 'peppa_s01e15' } : unit), resourceAssets);
  store.learnerState.saveLegacyWeeklyPlan(weeklyPlan);
  store.learnerState.upsertDimensionalMastery(dimensionalMastery[1]);
  store.close();

  const transcriptionForms: FormData[] = [];
  const explanationMessages: unknown[] = [];
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/audio/transcriptions') {
      const form = await new Response(bytes, { headers: { 'Content-Type': String(req.headers['content-type']) } }).formData();
      transcriptionForms.push(form);
      res.end(JSON.stringify({ text: 'put on your boots' }));
    } else {
      const { messages, response_format } = JSON.parse(bytes.toString());
      if (response_format?.type === 'json_object') {
        const content = JSON.stringify({ kind: 'weekly_override', patch: { carryOverUnfinished: false, focusConceptIds: [putOn] } });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      } else {
        explanationMessages.push(messages);
        res.end(JSON.stringify({ choices: [{ message: { content: 'Use Can I to ask permission.' } }] }));
      }
    }
  }).listen(0, '127.0.0.1');
  context.after(() => { provider.closeAllConnections(); provider.close(); });
  await once(provider, 'listening');
  const providerPort = (provider.address() as AddressInfo).port;

  async function startTutor() {
    const child = spawn(process.execPath, ['dist/mvp/server.js'], {
      env: {
        ...process.env, PORT: '0', OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: `http://127.0.0.1:${providerPort}`,
        KNOWLEDGE_GRAPH_DB_PATH: '', LEARNER_DB_PATH: database, LOCAL_LEARNER_ID: learnerId, COURSE_LIBRARY_ROOT: directory,
        COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'), COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'),
        COURSE_INDEX_FILE: path.join(directory, 'index.json'), TUTOR_PROFILE_FILE: defaultFile, PRACTICE_BANKS_DIR: banksDir,
        PRACTICE_APP_ORIGIN: 'https://fixture.example, https://second.example',
      },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    const stop = async () => { child.kill(); await closed; };
    context.after(stop);
    let stdout = '';
    const ready = AbortSignal.timeout(30000);
    try {
      for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: ready })) {
        stdout += String(chunk);
        const origin = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (origin) return { origin, stop };
      }
    } catch (error) {
      if (!ready.aborted) throw error;
    }
    assert.fail(`Tutor did not start: ${stdout}\n${stderr}`);
  }
  let server = await startTutor();
  const request = (route: string, init?: RequestInit) =>
    fetch(server.origin + route, { signal: AbortSignal.timeout(3500), ...init });
  const json = async (route: string, status = 200, body?: unknown) => {
    const response = await request(route, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };

  const profiles = await json('/api/profiles');
  assert.ok(profiles.tutorProfiles.some((profile: { id: string; slug: string }) => profile.id === profiles.defaultTutorProfileId));
  assert.deepEqual(profiles.languagePolicies.map(({ policyId }: { policyId: string }) => policyId), [english]);
  const bootstrap = await json('/api/companion/bootstrap');
  assert.deepEqual(bootstrap.tutorProfiles, profiles.tutorProfiles);
  assert.deepEqual(bootstrap.languagePolicies, profiles.languagePolicies);

  const quickLog = '/api/observations/quick-log';
  const { observation: mobile } = await json(quickLog, 201, {
    unitKey: putOn, displayText: 'put on', curriculumId, unitId: 'peppa_s01e15',
    channel: 'companion_voice', polarity: 'positive_signal', note: 'Recognised a phrase from the episode.',
  });
  assertContract('quickLogObservationResponse', { observation: mobile });
  assert.equal(mobile.learnerId, learnerId);
  const { observation: paper } = await json(quickLog, 201, {
    unitKey: presentContinuous, skillDimension: 'written_accuracy', displayText: 'Keep existing title',
    channel: 'paper_homework', polarity: 'confirmed_gap', note: 'Omitted the auxiliary.', trapId: 'missing-be',
  });
  await json(quickLog, 400, { unitKey: putOn, channel: 'invalid' });
  const chunks = await json(`/api/knowledge/units?subjectId=english&curriculumId=${curriculumId}&q=put%20o`);
  assert.equal(chunks.learnerId, learnerId);
  assert.deepEqual(chunks.units.map((unit: CanonicalKnowledgeUnit) => unit.unitKey), [putOn]);
  assert.equal(chunks.units[0].tier, 'tier2_receptive');
  assert.deepEqual(chunks.units[0].expectedSkills, ['listening']);

  const transcribe = (query: string, headers: Record<string, string> = {}) => request(`/api/transcribe?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'audio/wav', ...headers }, body: audio,
  });
  const transcript = await transcribe(`curriculumId=${curriculumId}`, { 'x-language-policy-id': english });
  assert.equal(transcript.status, 200);
  assert.equal((await transcript.json()).text, 'put on your boots');
  assert.equal(transcriptionForms[0].get('language'), null);
  assert.equal(transcriptionForms[0].get('prompt'), knowledgeUnits.map(unit => unit.displayText).join(', '));
  const overridden = await transcribe('language=zh-CN&prompt=boots', { 'x-asr-language': 'en-GB', 'x-asr-prompt': 'other' });
  assert.equal(overridden.status, 200);
  await overridden.json();
  assert.equal(transcriptionForms[1].get('language'), 'zh');
  assert.equal(transcriptionForms[1].get('prompt'), 'boots');

  const explanationInput = { question: bank.questions[1], selectedOptionIds: [], correctOptionIds: ['correct'], subjectId: 'english' };
  await json('/api/practice/explain', 200, { ...explanationInput, languagePolicyId: english });
  await json('/api/practice/explain', 404, { ...explanationInput, languagePolicyId: 'missing' });
  assert.match(JSON.stringify(explanationMessages[0]), /Explain briefly in zh-CN/);
  const translated = await json('/api/planner/translate', 200, {
    mode: 'llm', request: 'This week focus on put on.', weekLabel: weeklyPlan.weekLabel,
    standingPolicy: { policyId: 'household', kind: 'standing', curriculumId,
      carryOverUnfinished: true, seriesTargets: {}, skillWeights: {} },
  });
  assert.equal(translated.mode, 'llm');
  assert.deepEqual(translated.proposedPolicy.focusConceptIds, [putOn]);

  const sync = '/api/practice/attempts/sync';
  const wrong = {
    attemptId: 'wrong-permission', bankId: bank.bankId, questionId: bank.questions[1].id, revision: 1,
    submittedAt: '2026-12-07T09:00:00Z', selectedOptionIds: ['wrong'], isCorrect: false,
  };
  const bare = { ...wrong, attemptId: 'bare-attempt', bankId: 'offline', questionId: 'unlinked', isCorrect: true };
  const first = await json(sync, 200, { learnerId, attempts: [wrong, wrong, wrong, bare] });
  assertContract('practiceAttemptsSyncResponse', first);
  assert.deepEqual(first, { acceptedAttemptIds: [wrong.attemptId, bare.attemptId], duplicateAttemptIds: [wrong.attemptId] });

  const ledgerRoute = '/api/learner/ledger';
  const ledgerFor = (unitKey: string): Promise<LearnerLedgerResponse> => json(`${ledgerRoute}?unitKey=${unitKey}`);
  const wrongLedger = await ledgerFor(permission);
  assert.equal(wrongLedger.dimensionalMastery[0].status, 'unstable');
  assert.equal(wrongLedger.dimensionalMastery[0].repetition.lapseCount, 1);
  assert.equal(wrongLedger.misconceptions[0].trapId, 'permission-vs-ability');
  assert.equal(wrongLedger.misconceptions[0].occurrenceCount, 1);

  const todayRoute = `/api/practice/today?curriculumId=${curriculumId}`;
  const today = await json(`${todayRoute}&date=2026-12-08`);
  assertContract('practiceTodayResponse', today);
  assert.equal(today.planId, weeklyPlan.planId);
  assert.deepEqual(today.activeKnowledgeWindow, weeklyPlan.activeKnowledgeWindow);
  assert.deepEqual(today.dueReviewUnitKeys, [presentContinuous, permission, phonics, 'practice.offline.unlinked']);
  assert.deepEqual(today.banks, [{
    bankId: bank.bankId, version: bank.version, dataPath: '/api/practice/banks/unit%207.json', questionCount: bank.questions.length,
  }]);
  assert.deepEqual(await json(today.banks[0].dataPath), bank);
  await json('/api/practice/banks/nested%2funit%207.json', 400);
  await json('/api/practice/today', 400);

  await server.stop();
  server = await startTutor();
  assert.deepEqual(await json(sync, 200, { learnerId, attempts: [wrong, bare] }), {
    acceptedAttemptIds: [], duplicateAttemptIds: [wrong.attemptId, bare.attemptId],
  });
  assert.equal((await ledgerFor(permission)).dimensionalMastery[0].repetition.lapseCount, 1);
  await json(sync, 200, { learnerId, attempts: [{
    ...wrong, attemptId: 'hint', isCorrect: true, independence: 'hinted', interactionFormId: 'single_choice', verificationAspect: 'meaning',
  }] });
  assert.deepEqual((await ledgerFor(permission)).dimensionalMastery[0].distinctSuccessQuestionIds, []);
  const correct = { ...wrong, attemptId: 'right-1', isCorrect: true, submittedAt: '2026-12-08T09:00:00Z' };
  await json(sync, 200, { learnerId, attempts: [correct] });
  assert.equal((await ledgerFor(permission)).dimensionalMastery[0].status, 'learning');
  await json(sync, 200, { learnerId, attempts: [{
    ...correct, unitKeys: [permission], skillDimension: 'listening',
    attemptId: 'right-2', questionId: 'permission-transfer', submittedAt: '2026-12-09T09:00:00Z',
  }] });
  assert.equal((await ledgerFor(permission)).dimensionalMastery[0].status, 'mastered');

  const ledger = await json(`${ledgerRoute}?subjectId=english&curriculumId=${curriculumId}&unitId=pu1_u7`);
  assertContract('learnerLedgerResponse', ledger);
  assert.deepEqual(ledger.observations, [paper]);
  assert.equal(ledger.misconceptions.length, 2);
  assert.ok(ledger.knowledgeUnits.some((unit: CanonicalKnowledgeUnit) =>
    unit.unitKey === presentContinuous && unit.displayText === 'Present continuous: be + verb-ing'));
  assert.equal((await ledgerFor(putOn)).observations[0].observationId, mobile.observationId);
  assert.deepEqual((await json(`${ledgerRoute}?unitKey=${presentContinuous}&skillDimension=listening`)).observations, []);

  const multiUnitAttempt = {
    ...bare, attemptId: 'multi-unit', skillDimension: 'listening', unitKeys: [putOn, 'test.second-unit'],
  };
  const faultStore = new DatabaseSync(database);
  try {
    faultStore.exec(`CREATE TRIGGER test_mastery_failure BEFORE INSERT ON dimensional_mastery
      WHEN NEW.unit_key = 'test.second-unit' BEGIN SELECT RAISE(ABORT, 'Fixture write failure'); END;`);
    await json(sync, 500, { learnerId, attempts: [multiUnitAttempt] });
    assert.deepEqual((await ledgerFor('test.second-unit')).knowledgeUnits, []);
    assert.equal((await ledgerFor(putOn)).dimensionalMastery.length, 1);
  } finally {
    faultStore.exec('DROP TRIGGER IF EXISTS test_mastery_failure');
    faultStore.close();
  }
  assert.deepEqual(await json(sync, 200, { learnerId, attempts: [multiUnitAttempt] }), {
    acceptedAttemptIds: [multiUnitAttempt.attemptId], duplicateAttemptIds: [],
  });
  assert.deepEqual((await ledgerFor('test.second-unit')).dimensionalMastery[0].evidenceIds, [multiUnitAttempt.attemptId]);

  for (const origin of ['http://192.168.1.20:5173', 'https://second.example', 'https://evil.example']) {
    const response = await request(sync, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
    if (origin === 'https://evil.example') {
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    } else {
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'POST');
      assert.equal(response.headers.get('Access-Control-Allow-Headers'), 'Content-Type');
    }
  }
});
