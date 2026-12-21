import assert from 'node:assert/strict';
import { createCompanionControlPlane } from '../../mvp/companion-control-plane.js';
import { spawn } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { GraphWork, KnowledgeGraphPackage, LearningAtom, StandingPolicy } from '@education-software/contracts';
import { DEFAULT_PU1_CURRICULUM_PROFILE } from '@education-software/curriculum-planner';
import { DEFAULT_ENGLISH_TAXONOMIES, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';
import { strToU8, zipSync } from 'fflate';
import { WebSocket, WebSocketServer } from 'ws';
import { createCompanionRealtimeProxy } from '../../mvp/companion-realtime-proxy.js';
import { LocalDataStore } from '../../src/local-data/index.js';

const tutorRoot = fileURLToPath(new URL('../../', import.meta.url));
const learnerId = 'learner_44444444-4444-4444-8444-444444444401';
const timestamp = '2026-12-07T00:00:00.000Z';
const weekLabel = '2026-W50';
const seriesId = 'series:aj';
const sideSeries = 'series:stories';
const conceptId = 'en:chunk:put_on';
const alias = 'en:chunk:putting_on';
const trapId = 'trap:put-on';
const skillDimension = 'listening_comprehension';

function work(workId: string, seriesId: string, order: number, title: string): GraphWork {
  return { workId, seriesId, order, title, themeIds: ['clothing'], skillDimensionIds: [skillDimension], strategyIds: [] };
}
function lecture(workId: string): LearningAtom {
  return {
    atomId: `${workId}:video`, workId, order: 0, atomType: 'lecture_segment', durationMs: 120_000,
    interactionFormId: 'video_lesson_watch', origin: 'native', trustStatus: 'human_verified',
    sourceAnchor: { assetId: `asset:${workId}`, printedPage: '5' },
  };
}
const previous = work('previous', seriesId, 1, 'The Missing Boots');
const current = {
  ...work('current', seriesId, 2, 'Rainy Day'), storyUniverse: 'Robin’s street', characters: ['Robin', 'Kit'],
  synopsis: 'Robin puts on boots before going outside.',
};
const side = work('side', sideSeries, 1, 'A Walk in the Rain');
const works = [previous, current, side];
const practice: LearningAtom = {
  ...lecture(current.workId), atomId: 'current:practice', order: 1, atomType: 'paper_task', durationMs: 60_000,
  interactionFormId: 'sentence_writing', prompt: 'Write an instruction using “put on”.',
};
const atoms = [...works.map(row => lecture(row.workId)), practice];
const graph: KnowledgeGraphPackage = {
  schemaVersion: '1.0.0', generatedAt: timestamp, taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
  series: [
    { seriesId, title: 'AJ Lessons', subjectId: 'english', genre: 'structured_textbook' },
    { seriesId: sideSeries, title: 'Street Stories', subjectId: 'english', genre: 'graded_reader' },
  ],
  works, atoms,
  resourceAssets: works.map(row => ({
    assetId: `asset:${row.workId}`, collection: row.seriesId, localRelPath: `${row.workId}.mp4`,
    mediaKind: 'video', trustStatus: 'human_verified',
  })),
  concepts: [{ conceptId, language: 'en', subtype: 'chunk', prototype: 'put on', displayText: 'put on', meaningBrief: '穿上' }],
  conceptAliases: [{ aliasKey: alias, canonicalKey: conceptId }],
  appearances: atoms.map(atom => ({
    atomId: atom.atomId, conceptId, sourceAnchor: atom.sourceAnchor, clarity: 1,
    pedagogicalRole: atom === practice ? 'deliberate_practice'
      : atom.workId === side.workId ? 'clear_authentic_context' : 'systematic_teach',
  })),
  traps: [{ trapId, conceptIds: [conceptId], description: 'Confuses “put on” with “take off”.', evidenceAnchors: [atoms[1].sourceAnchor] }],
  edges: [
    { type: 'precedes', fromId: previous.workId, toId: current.workId },
    { type: 'continues_story', fromId: previous.workId, toId: current.workId, note: 'Remember who found the boots.' },
  ],
};

test('realtime Protocol A lookups deliver graph context before continuing without changing the prompt', { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-v6-realtime-'));
  const graphPath = path.join(directory, 'graph.sqlite');
  writeKnowledgeGraphSqlite(graphPath, graph);
  const client = SqliteKnowledgeGraphClient.open(graphPath);
  t.after(async () => { client.close(); await rm(directory, { recursive: true, force: true }); });

  for (const provider of ['openai', 'doubao'] as const) await t.test(provider, async t => {
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const connection = once(upstream, 'connection');
    await once(upstream, 'listening');
    const url = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let graphRequests = 0;
    const sync = new EventEmitter();
    const lookupStarted = once(sync, 'lookup');
    const releaseLookup = once(sync, 'release');
    const getWorkDetail = client.getWorkDetail.bind(client);
    const store = LocalDataStore.open(path.join(directory, provider + '.sqlite'));
    t.after(() => store.close());
    for (const { workId } of works) await store.learnerState.markExposedWork({ learnerId, workId, exposedAt: timestamp, source: 'planned_session' });
    const controlPlane = createCompanionControlPlane({ getGraph: () => { graphRequests++; return client; }, getStore: () => store });
    const proxy = createCompanionRealtimeProxy(provider === 'openai' ? {
      OPENAI_API_KEY: 'test-key', OPENAI_REALTIME_WS_URL: url, COMPANION_REALTIME_PROVIDER: provider,
    } : { DOUBAO_REALTIME_API_KEY: 'test-key', DOUBAO_REALTIME_WS_URL: url, COMPANION_REALTIME_PROVIDER: provider }, {
      controlPlane,
    });
    client.getWorkDetail = async id => {
      sync.emit('lookup');
      await releaseLookup;
      return getWorkDetail(id);
    };
    const server = createServer();
    server.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head, ws => proxy.emit('connection', ws)));
    server.listen(0, '127.0.0.1');
    t.after(() => {
      client.getWorkDetail = getWorkDetail;
      sync.emit('release');
      for (const socket of [...proxy.clients, ...upstream.clients]) socket.terminate();
      proxy.close();
      upstream.close();
      server.close();
    });
    await once(server, 'listening');
    const browser = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await once(browser, 'open');
    const staticPrefix = 'Begin the lesson in English.';
    browser.send(JSON.stringify({ type: 'start', alignment: { sessionId: 'unregistered', learnerBrief: { learnerId }, proactiveSpeaking: 'off' }, staticPrefix }));
    const [model] = await connection as [WebSocket];
    const events = on(model, 'message', { signal: AbortSignal.timeout(5000) });
    t.after(async () => { await events.return?.(); });
    const next = async () => JSON.parse(String((await events.next()).value[0]));
    const send = (event: object) => model.send(JSON.stringify(event));
    const session = await next();
    assert.equal(session.type, provider === 'openai' ? 'session.update' : 'session.create');
    assert.ok(session.session.instructions.startsWith(staticPrefix));
    const parameters = session.session.tools.find((tool: { name: string }) => tool.name === 'lookup_graph_or_fts').parameters;
    assert.deepEqual(Object.keys(parameters.properties), ['conceptId', 'workId', 'query', 'ftsQuery']);
    assert.equal(parameters.additionalProperties, false);
    assert.equal(graphRequests, 0);
    const call = { type: 'function_call', name: 'lookup_graph_or_fts', call_id: 'graph-call',
      arguments: JSON.stringify({ conceptId: alias, workId: current.workId, query: 'put on' }) };
    send({ ...call, type: 'response.function_call_arguments.done', ...(provider === 'doubao' && { items: [call] }) });
    send({ type: 'response.done', response: { status: 'completed', output: [call] } });
    await lookupStarted;
    const doneReceived = once(model, 'pong');
    model.ping();
    await doneReceived;
    sync.emit('release');
    const tool = await next();
    assert.equal(tool.type, 'conversation.item.create');
    const item = provider === 'openai' ? tool.item : tool.items[0];
    if (provider === 'openai') assert.equal(item.type, 'function_call_output');
    else assert.equal(item.role, 'tool');
    assert.equal(item.call_id, call.call_id);
    const result = JSON.parse(item.output ?? item.content[0].text);
    assert.equal(result.concept.conceptId, conceptId);
    assert.equal(result.concept.displayText, 'put on');
    assert.equal(result.concept.meaningBrief, '穿上');
    assert.deepEqual(result.concept.aliases, [alias]);
    assert.deepEqual(result.concept.traps, [graph.traps[0].description]);
    assert.ok(result.concept.appearances.some((item: { atomId: string }) => item.atomId === practice.atomId));
    assert.equal(result.work.title, current.title);
    assert.equal(result.work.synopsis, current.synopsis);
    assert.deepEqual(result.work.characters, current.characters);
    assert.deepEqual(result.work.storyContinuations, [{ fromId: previous.workId, toId: current.workId, note: graph.edges[1].note }]);
    assert.deepEqual(result.work.crossSeriesMatches.conceptMatches, [{ workId: side.workId, title: side.title }]);
    assert.equal(result.results[0].conceptId, conceptId);
    const followUp = await next();
    assert.equal(followUp.type, 'response.create');
    assert.equal(followUp.response, undefined);
    assert.equal(graphRequests, 1);
  });
});

test('parent planning studio keeps engineering IDs out of form markup', async () => {
  const html = await readFile(new URL('../../mvp/public/parent.html', import.meta.url), 'utf8');
  assert.match(html, /<section id="plan"[^>]*>\s*<section id="advisorStudio" class="ws-card ws-stack" aria-labelledby="advisorTitle">/);
  assert.match(html, /<form id="advisorForm"[^>]*>[\s\S]*?<\/form>\s*<\/section>\s*<section id="plannerStudio" class="ws-card ws-stack" aria-labelledby="plannerTitle">/);
  assert.doesNotMatch(html, /name="(?:unitKey|curriculumId|trapId)"/);
  assert.match(html, /<a href="\/parent\?tab=import" data-tab="import">书架导入与图谱构建<\/a>/);
});

test('compiled Tutor connects Protocol A, Protocol B and Module 3 across separate databases', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tutor-v6-protocols-'));
  const database = path.join(directory, 'learner.sqlite');
  const graphPath = path.join(directory, 'knowledge-graph.sqlite');
  const banks = path.join(directory, 'banks');
  const configPath = path.join(directory, 'settings', 'pipeline-config.json');
  const preparedDir = path.join(directory, 'prepared');
  const child = spawn(process.execPath, ['dist/mvp/server.js'], {
    cwd: tutorRoot,
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1', HTTPS_CERT_FILE: '', HTTPS_KEY_FILE: '', OPENAI_API_KEY: '',
      COURSE_INDEX_FILE: path.join(directory, 'index.json'), COURSE_LIBRARY_ROOT: directory,
      COURSE_LIBRARY_OUTPUT: path.join(directory, 'output'), COURSE_LIBRARY_DB: path.join(directory, 'library.sqlite'),
      LEARNER_DB_PATH: database, KNOWLEDGE_GRAPH_DB_PATH: graphPath, LOCAL_LEARNER_ID: learnerId,
      PIPELINE_CONFIG_PATH: configPath, PIPELINE_SEMANTIC_MODE: '', PREPARED_ENGLISH_DIR: preparedDir,
      TUTOR_PIPELINE_TEST_KEY: 'fixture-env-key',
      PRACTICE_BANKS_DIR: banks,
    },
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; await rm(directory, { recursive: true, force: true }); });
  let stderr = '';
  let stdout = '';
  let origin: string | undefined;
  child.stderr.on('data', chunk => { stderr += chunk; });
  for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: AbortSignal.timeout(15_000) })) {
    stdout += String(chunk);
    origin = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) break;
  }
  assert.ok(origin, stderr);
  child.stdout.resume();
  async function request(route: string, body?: unknown, status = 200, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(origin + '/api/' + route, {
      method, signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }

  await request('graph/taxonomies', undefined, 503);
  const unmountedPolicies = await request('planner/policies');
  assert.deepEqual(unmountedPolicies, { learnerId, policies: [], defaultCurriculumProfile: DEFAULT_PU1_CURRICULUM_PROFILE, series: [] });
  writeKnowledgeGraphSqlite(graphPath, graph);
  const originalGraph = await readFile(graphPath);
  const params = (values: Record<string, string>) => new URLSearchParams(values).toString();
  const canonicalQuery = params({ conceptIds: conceptId, learnerId });

  await t.test('Protocol A queries the mounted graph and resolves aliases', async () => {
    assert.deepEqual(await request('graph/taxonomies'), graph.taxonomies);
    assert.deepEqual(await request('graph/series'), graph.series);
    const progression = await request(`graph/series/${seriesId}/progression?fromWorkId=current&limit=1`);
    assert.deepEqual(progression, [current]);
    assert.equal((await request('graph/works/current')).work.storyUniverse, current.storyUniverse);
    await request('graph/works/missing', undefined, 404);
    const neighborhood = await request(`graph/concepts/${alias}/neighborhood`);
    assert.equal(neighborhood.concept.conceptId, conceptId);
    assert.deepEqual(neighborhood.aliases, graph.conceptAliases);
    assert.deepEqual((await request('graph/concepts/search?q=put+on&subtypes=chunk&limit=1')), graph.concepts);
    for (const query of [params({ workId: 'current' }), params({ conceptIds: alias, excludeSeriesId: seriesId })]) {
      assert.equal((await request('graph/matches?' + query)).conceptMatches[0].work.workId, 'side');
    }
    const found = await request('graph/atoms/find', { conceptIds: [alias], seriesIds: [seriesId] });
    assert.equal(found.length, 3);
    assert.ok(found.every((row: { appearances: { conceptId: string }[] }) => row.appearances[0].conceptId === conceptId));
    await request('graph/atoms/find', { limit: 0 }, 400);
  });

  await t.test('Protocol B validates writes and reads filtered snapshots', async () => {
    await request('learner/progress', {
      learnerId, atomId: atoms[0].atomId, workId: 'previous', seriesId, status: 'external_completed', updatedAt: timestamp,
    });
    await request('learner/series-cursor', { learnerId, seriesId, nextWorkId: 'current', updatedAt: timestamp });
    await request('learner/exposed-works', { learnerId, workId: 'side', seriesId: sideSeries, exposedAt: timestamp });
    await request('learner/custom-concepts', { learnerId, conceptId: 'custom:boots', displayText: 'muddy boots', createdAt: timestamp });
    await request('learner/evidence', {
      learnerId, report: { kind: 'observation', conceptId, skillDimension, channel: 'paper_homework',
        polarity: 'confirmed_gap', note: 'Review clothes verbs.', trapId, createdAt: timestamp },
    });
    await request('learner/evidence', { learnerId, report: { kind: 'invalid' } }, 400);
    const snapshot = await request('learner/snapshot?' + params({
      learnerId, seriesIds: seriesId, skillDimensions: skillDimension, reviewDueBy: timestamp,
    }));
    assert.equal(snapshot.atomProgress[0].status, 'external_completed');
    assert.equal(snapshot.seriesCursors[0].nextWorkId, 'current');
    assert.deepEqual(snapshot.exposedWorks, []);
    assert.equal(snapshot.mastery[0].conceptId, conceptId);
    assert.equal(snapshot.misconceptions[0].trapId, trapId);
    assert.equal(snapshot.customConcepts[0].conceptId, 'custom:boots');

    await request('observations/quick-log', {
      unitKey: 'custom:raincoat', displayText: 'raincoat', channel: 'external_app_log',
      polarity: 'positive_signal', note: 'Recognised a new word.',
    }, 201);
    assert.equal((await request('knowledge/units?q=raincoat')).units[0].unitKey, 'custom:raincoat');
    const ledger = await request('learner/ledger?' + params({ unitKey: alias }));
    assert.equal(ledger.knowledgeUnits[0].unitKey, conceptId);
    assert.equal(ledger.observations[0].unitKey, conceptId);
  });

  let plannedSlot: { slotId: string; workId: string; atomId: string } | undefined;
  await t.test('Module 3 translates, solves, validates and publishes atomically', async () => {
    const standingPolicy: StandingPolicy = {
      policyId: 'family', kind: 'standing', curriculumId: 'english-aj',
      seriesTargets: { [seriesId]: 1 }, carryOverUnfinished: true, skillWeights: { [skillDimension]: 1 },
    };
    const policyStore = LocalDataStore.open(database);
    try { await policyStore.learnerState.savePolicy(learnerId, standingPolicy); }
    finally { policyStore.close(); }
    assert.deepEqual(await request('planner/policies'), {
      learnerId, policies: [standingPolicy], defaultCurriculumProfile: DEFAULT_PU1_CURRICULUM_PROFILE, series: graph.series,
    });
    const curriculumProfile = {
      curriculumId: standingPolicy.curriculumId, mainSeriesId: seriesId,
      tierByPedagogicalRole: { systematic_teach: 'tier1_productive' },
    };
    const translation = {
      learnerId, standingPolicy, weekLabel, request: 'This week: no carry.',
      patch: { carryOverUnfinished: false, focusConceptIds: [alias] },
    };
    assert.match((await request('planner/translate', { ...translation, mode: 'llm' }, 400)).error, /semanticMode.*rule/);
    const approvedProposal = await request('planner/translate', { ...translation, mode: 'direct' });
    assert.equal(approvedProposal.mode, 'direct');
    assert.deepEqual(approvedProposal.proposedPolicy.focusConceptIds, [conceptId]);
    const solve = {
      learnerId, standingPolicy, curriculumProfile, weekLabel, weeklyOverride: approvedProposal.proposedPolicy,
      generatedAt: timestamp, planId: 'week-aj',
    };
    await request('planner/solve', { ...solve, mode: 'llm' }, 400);
    const solved = await request('planner/solve', solve);
    assert.deepEqual(Object.keys(solved.quickReview).sort(),
      ['remediationAndDiagnosis', 'stageChecklist', 'unitCoverage', 'validationSummary']);
    assert.equal(await request('planner/coverage'), null);
    assert.equal(solved.effectivePolicy.carryOverUnfinished, false);
    assert.equal(solved.validation.valid, true, JSON.stringify(solved.validation));
    plannedSlot = solved.delivery.plan.slots.find((slot: { atomId: string }) => slot.atomId === 'current:video');
    assert.ok(plannedSlot);
    assert.ok(!solved.delivery.plan.slots.some((slot: { workId: string }) => slot.workId === 'previous'));
    const publish = { learnerId, delivery: solved.delivery, effectivePolicy: solved.effectivePolicy, approvedProposal };
    const invalid = structuredClone(solved.delivery);
    invalid.lessonBriefs[0].conceptIds.push('unknown:concept');
    const rejected = await request('planner/publish', { ...publish, delivery: invalid }, 422);
    assert.equal(rejected.ok, false);
    assert.equal(await request('planner/delivery/active'), null);

    const injector = new DatabaseSync(database);
    try {
      injector.exec(`CREATE TRIGGER fixture_publish_failure BEFORE INSERT ON weekly_plans
        BEGIN SELECT RAISE(ABORT, 'Fixture publication failure'); END;`);
      await request('planner/publish', publish, 500);
      const store = LocalDataStore.open(database);
      try {
        assert.equal(await store.learnerState.getPolicy(learnerId, approvedProposal.proposedPolicy.policyId), null);
        assert.deepEqual(await store.learnerState.listWeeklyDeliveries(learnerId), []);
      } finally { store.close(); }
    } finally {
      injector.exec('DROP TRIGGER fixture_publish_failure');
      injector.close();
    }
    const result = await request('planner/publish', publish);
    assert.equal(result.ok, true);
    assert.equal(result.delivery.plan.status, 'active');
    assert.deepEqual(await request('planner/delivery/active'), result.delivery);
    assert.deepEqual(await request('planner/deliveries'), [result.delivery]);
    assert.deepEqual((await request('planner/unlocks')).unlockedOfflineTaskIds, []);
    const { policies } = await request('planner/policies');
    assert.deepEqual(policies.find((policy: StandingPolicy) => policy.kind === 'standing'), standingPolicy);
    assert.deepEqual(policies.find((policy: { kind: string }) => policy.kind === 'weekly_override'), approvedProposal.proposedPolicy);
    const store = LocalDataStore.open(database);
    try {
      assert.deepEqual(await store.learnerState.getPolicy(learnerId, approvedProposal.proposedPolicy.policyId),
        approvedProposal.proposedPolicy);
    } finally { store.close(); }
    const today = await request('practice/today?curriculumId=english-aj');
    assert.equal(today.planId, 'week-aj');
    const overview = await request('workspace/overview?curriculumId=english-aj');
    assert.equal(overview.delivery.plan.planId, 'week-aj');
    assert.equal(overview.plan.scheduledItems.find((slot: { atomId: string }) => slot.atomId === 'current:video').asset.assetId,
      'asset:current');
  });

  await t.test('companion caches the session brief and queries the graph on demand', async () => {
    assert.ok(plannedSlot);
    const input = { mode: 'planned', inputKind: 'web_player', slotId: plannedSlot.slotId };
    const planned = await request('companion/align', input);
    for (const part of ['Rainy Day', 'Lesson brief', 'Objectives:', 'Focus concepts: put on', 'Confuses “put on”',
      'L2 story continuity: The Missing Boots', 'Remember who found the boots.', 'L3 cross-series hooks: A Walk in the Rain',
      'page_or_chapter_manual', 'pause manually']) assert.ok(planned.staticPrefix.includes(part), part);
    const adhoc = await request('companion/align', { mode: 'adhoc', inputKind: 'camera', workId: 'current' });
    for (const text of [current.storyUniverse, 'Robin, Kit']) assert.ok(adhoc.staticPrefix.includes(text));
    assert.equal(adhoc.staticPrefix.includes(current.synopsis), false);
    const lookup = await request('companion/graph-lookup?' + params({ sessionId: planned.alignment.sessionId, conceptId: alias, workId: 'current' }));
    assert.equal(lookup.concept.conceptId, conceptId);
    assert.equal(lookup.work.workId, 'current');
    const bootstrap = await request('companion/bootstrap');
    assert.ok(bootstrap.stageSlots.some((slot: { slotId: string }) => slot.slotId === plannedSlot!.slotId));
    const again = await request('companion/align', { ...input, parentNote: 'Pause for questions.' });
    assert.equal(again.staticPrefix, planned.staticPrefix);
    assert.notEqual(again.dynamicSuffix, planned.dynamicSuffix);

    const wrap = {
      alignment: planned.alignment, sessionId: planned.alignment.sessionId, durationMs: 5000, turns: [],
      workId: planned.workId, atomId: planned.atomId, observations: [
        { unitKey: alias, skillDimension, polarity: 'positive_signal', note: 'Used the phrase in context.' },
      ],
    };
    await request('companion/wrap-up', { ...wrap, positionMs: 10000, durationTotalMs: 120000 });
    const early = await request('learner/snapshot?' + canonicalQuery);
    const progress = early.atomProgress.find((row: { atomId: string }) => row.atomId === planned.atomId);
    assert.equal(progress.status, 'in_progress');
    assert.equal(progress.positionMs, 10000);
    assert.ok(!early.exposedWorks.some((row: { workId: string }) => row.workId === planned.workId));
    const complete = { ...wrap, completed: true };
    const result = await request('companion/wrap-up', complete);
    assert.equal(result.candidateEvidenceIds.length, 1);
    assert.deepEqual((await request('companion/wrap-up', complete)).candidateEvidenceIds, result.candidateEvidenceIds);
    const finished = await request('learner/snapshot?' + canonicalQuery);
    assert.equal(finished.atomProgress.find((row: { atomId: string }) => row.atomId === planned.atomId).status, 'completed');
    assert.equal(finished.exposedWorks.filter((row: { workId: string }) => row.workId === planned.workId).length, 1);
    const ledger = await request(`learner/ledger?unitKey=${conceptId}`);
    assert.ok(ledger.observations.some((row: { observationId: string }) => row.observationId === result.candidateEvidenceIds[0]));
    await request('workspace/tasks/complete', {
      kind: 'atom', atomId: practice.atomId, status: 'external_completed',
    }, 201);
    await request('companion/wrap-up', { ...wrap, completed: false });
    await request('companion/wrap-up', { alignment: adhoc.alignment, sessionId: adhoc.alignment.sessionId,
      atomId: practice.atomId, durationMs: 5000, turns: [], completed: false });
    const snapshot = await request('learner/snapshot?' + canonicalQuery);
    assert.ok(snapshot.atomProgress.some((row: { atomId: string; status: string }) =>
      row.atomId === 'current:video' && row.status === 'completed'));
    assert.ok(snapshot.atomProgress.some((row: { atomId: string; status: string }) =>
      row.atomId === practice.atomId && row.status === 'external_completed'));
    assert.ok(snapshot.exposedWorks.some((row: { workId: string }) => row.workId === 'current'));
  });

  await t.test('a saved practice attempt syncs once after both bank files are deleted', async () => {
    await mkdir(banks);
    const dataPath = path.join(banks, 'weekly.json');
    const zipPath = path.join(banks, 'weekly.zip');
    const bank = JSON.stringify({ bankId: 'weekly', version: '1', questions: [] });
    await Promise.all([writeFile(dataPath, bank), writeFile(zipPath, zipSync({ 'questions.json': strToU8(bank) }))]);
    assert.equal((await request('practice/today?curriculumId=english-aj')).banks[0].zipPath, '/api/practice/banks/weekly.zip');
    const files = [dataPath, zipPath];
    await Promise.all(files.map(file => rm(file)));
    const attempt = {
      attemptId: 'offline-attempt', bankId: 'weekly', questionId: 'q1', revision: 1, submittedAt: timestamp,
      selectedOptionIds: ['wrong'], isCorrect: false, conceptIds: [alias, conceptId], atomId: practice.atomId,
      trapIds: [trapId], skillDimension,
    };
    assert.deepEqual(await request('practice/attempts/sync', { learnerId, attempts: [attempt] }), {
      acceptedAttemptIds: [attempt.attemptId], duplicateAttemptIds: [],
    });
    assert.deepEqual(await request('practice/attempts/sync', { learnerId, attempts: [attempt] }), {
      acceptedAttemptIds: [], duplicateAttemptIds: [attempt.attemptId],
    });
    const snapshot = await request('learner/snapshot?' + canonicalQuery);
    assert.equal(snapshot.mastery.length, 1);
    assert.equal(snapshot.mastery[0].skillDimension, skillDimension);
    assert.equal(snapshot.mastery[0].evidenceIds.filter((id: string) => id === attempt.attemptId).length, 1);
    assert.equal(snapshot.misconceptions.find((row: { trapId: string }) => row.trapId === trapId).occurrenceCount, 2);
    const interventions = await request('planner/interventions');
    assert.equal(interventions.length, 1);
    assert.equal(interventions[0].conceptId, conceptId);
    assert.equal(interventions[0].diagnosis.weakSkillAspect, skillDimension);
  });

  await t.test('Module 3 evaluates live coverage and unlocks, overlays notes and escalates to parents', async () => {
    const [sealed] = await request('planner/deliveries');
    const { planId } = sealed.plan;
    const coverage = await request('planner/coverage');
    assert.equal(coverage.workId, current.workId);
    assert.equal(coverage.cells[0].conceptId, conceptId);
    assert.equal((await request('planner/coverage?workId=previous')).workId, previous.workId);
    const conditional = sealed.offlineTaskCards.find((card: { taskTier: string }) => card.taskTier === 'conditional');
    assert.ok(conditional);
    assert.deepEqual((await request('planner/unlocks?nowIso=' + timestamp)).unlockedOfflineTaskIds, [conditional.taskId]);

    const triggerEvent = { conceptId, skillDimension: 'oral_expression', isCorrect: false };
    const diagnosis = { mode: 'rule', triggerEvent, nowIso: timestamp };
    await request('planner/diagnose', { ...diagnosis, mode: 'direct' }, 400);
    const { intervention } = await request('planner/diagnose', diagnosis);
    assert.ok(intervention.nextLessonNote);
    assert.equal(intervention.diagnosis.weakSkillAspect, triggerEvent.skillDimension);
    const activeRecords = await request('planner/interventions?' + params({ planId, status: 'active' }));
    assert.equal(activeRecords.length, 2);
    assert.ok(activeRecords.some((r: { interventionId: string }) => r.interventionId === intervention.interventionId));
    await request('planner/diagnose', { ...diagnosis, planId });
    const active = await request('planner/delivery/active');
    const brief = active.lessonBriefs.find((b: { atomId: string }) => b.atomId === 'current:video');
    assert.deepEqual(brief.dynamicInterventionNotes, [intervention.nextLessonNote]);
    const store = LocalDataStore.open(database);
    try {
      assert.deepEqual(await store.learnerState.getWeeklyDelivery(learnerId, planId), sealed);
      await store.learnerState.updateMisconceptionRemediation(learnerId, intervention.misconceptionId,
        { triedApproach: '看图复述', remediationRound: 1 });
    } finally { store.close(); }
    assert.equal((await request('planner/diagnose', diagnosis)).intervention.action, 'advance_remediation_round');
    assert.equal((await request('planner/diagnose', diagnosis)).intervention.action, 'escalate_to_parent');
    const [card] = await request('planner/diagnosis-cards?status=pending');
    assert.equal(card.triedRounds.length, 2);
    const route = 'planner/diagnosis-cards/' + card.cardId + '/acknowledge';
    assert.equal((await request(route, {})).card.status, 'acknowledged');
    assert.deepEqual(await request('planner/diagnosis-cards?status=pending'), []);
    assert.equal((await request(route, { status: 'resolved' })).card.status, 'resolved');
    await request('planner/diagnosis-cards/missing/acknowledge', {}, 404);
  });

  await t.test('evidence, quick log and companion gaps each trigger a canonical diagnosis', async () => {
    const count = (await request('planner/interventions')).length;
    const observation = { skillDimension, polarity: 'confirmed_gap', note: 'Needs another example.' };
    await request('learner/evidence', { learnerId, report: { kind: 'observation', ...observation, conceptId, channel: 'paper_homework' } });
    assert.equal((await request('planner/interventions')).length, count + 1);
    await request('observations/quick-log', { ...observation, unitKey: alias, channel: 'external_app_log' }, 201);
    assert.equal((await request('planner/interventions')).length, count + 2);
    const { alignment } = await request('companion/align', { mode: 'adhoc', inputKind: 'camera', workId: 'current' });
    await request('companion/wrap-up', { alignment, sessionId: alignment.sessionId, durationMs: 5000, turns: [],
      observations: [{ ...observation, unitKey: alias }] });
    const records = await request('planner/interventions');
    assert.equal(records.length, count + 3);
    assert.ok(records.every((r: { conceptId: string }) => r.conceptId === conceptId));
  });

  assert.deepEqual(await readFile(graphPath), originalGraph);

  await t.test('pipeline config persists OpenAI settings and only exposes key availability', async () => {
    const initial = await request('pipeline/config');
    assert.equal(initial.semanticMode, 'rule');
    assert.equal(initial.configPath, configPath);
    assert.equal(initial.concurrency, 4);
    assert.equal(initial.maxConcurrency, 16);
    for (const concurrency of [0, 17, 1.5, '4']) {
      await request('pipeline/config', { semanticMode: 'rule', concurrency }, 400, 'PUT');
    }
    assert.equal(initial.preparedDir, preparedDir);
    assert.equal(initial.graphDbPath, graphPath);
    assert.equal(initial.buildMeta, null);
    const config = {
      semanticMode: 'llm',
      llm: { baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model', apiKey: 'fixture-inline-key',
        apiKeyEnv: 'TUTOR_PIPELINE_TEST_KEY', timeoutMs: 3000 },
    };
    await request('pipeline/config', { semanticMode: 'auto' }, 400, 'PUT');
    const saved = await request('pipeline/config', config, 200, 'PUT');
    assert.equal(saved.semanticMode, 'llm');
    assert.deepEqual(saved.llm, {
      baseUrl: config.llm.baseUrl, model: config.llm.model, apiKeyEnv: config.llm.apiKeyEnv, timeoutMs: 3000,
      hasApiKey: true, hasInlineApiKey: true, hasEnvApiKey: true,
    });
    assert.deepEqual((await request('pipeline/config')).llm, saved.llm);
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), config);
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    await request('pipeline/config', { semanticMode: 'rule', concurrency: 6, llm: { model: 'other-model' } }, 200, 'PUT');
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).llm.apiKey, config.llm.apiKey);
    const cleared = await request('pipeline/config', { semanticMode: 'rule', llm: { clearApiKey: true } }, 200, 'PUT');
    assert.equal(cleared.concurrency, 6);
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).concurrency, 6);
    assert.equal(cleared.llm.hasInlineApiKey, false);
    assert.equal(cleared.llm.hasApiKey, true);
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).llm.apiKey, undefined);
  });

  await t.test('OpenAI connection checks and planner calls fail with actionable HTTP errors', async () => {
    const model = 'fixture-model';
    const upstreamRequests: Array<[string | undefined, string | undefined, string | undefined]> = [];
    let completion: object | undefined;
    const upstream = createServer((req, res) => {
      upstreamRequests.push([req.method, req.url, req.headers.authorization]);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [{ id: model }] }));
      } else if (completion) {
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(completion) } }] }));
      } else {
        res.writeHead(429);
        res.end(JSON.stringify({ error: 'provider response' }));
      }
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    t.after(() => upstream.close());
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const llm = { baseUrl, model, apiKeyEnv: 'TUTOR_PIPELINE_TEST_KEY' };
    assert.deepEqual(await request('pipeline/config/test', { llm }), { ok: true, models: [model] });
    assert.equal((await request('pipeline/config')).llm.model, 'other-model');
    await request('pipeline/config', { semanticMode: 'llm', llm }, 200, 'PUT');
    assert.deepEqual(await request('pipeline/config/test', {}), { ok: true, models: [model] });
    const standingPolicy = (await request('planner/policies')).policies.find((entry: StandingPolicy) => entry.kind === 'standing');
    const translation = { standingPolicy, weekLabel, request: 'This week: no carry.' };
    assert.match((await request('planner/translate', translation, 503)).error, /OpenAI.*semanticMode.*rule/);
    assert.deepEqual(upstreamRequests, [
      ['GET', '/v1/models', 'Bearer fixture-env-key'], ['GET', '/v1/models', 'Bearer fixture-env-key'],
      ['POST', '/v1/chat/completions', 'Bearer fixture-env-key'],
    ]);
    completion = { summary: 'Missing patch' };
    await request('planner/translate', translation, 503);
    completion = { patch: { carryOverUnfinished: false } };
    const translated = await request('planner/translate', translation);
    assert.equal(translated.mode, 'llm');
    assert.equal(translated.proposedPolicy.carryOverUnfinished, false);
    const solve = {
      standingPolicy, weekLabel, curriculumProfile: {
        curriculumId: standingPolicy.curriculumId, mainSeriesId: seriesId,
        tierByPedagogicalRole: { systematic_teach: 'tier1_productive' },
      },
    };
    await request('pipeline/config', { semanticMode: 'llm', llm: { baseUrl: 'http://127.0.0.1:1/v1' } }, 200, 'PUT');
    assert.match((await request('pipeline/config/test', {}, 503)).error, /OpenAI.*semanticMode.*rule/);
    await request('planner/solve', solve, 503);
    assert.match((await request('pipeline/import', {}, 503)).error, /OpenAI.*semanticMode.*rule/);
    await request('pipeline/config', { semanticMode: 'llm', llm: { apiKeyEnv: 'TUTOR_PIPELINE_MISSING_KEY' } }, 200, 'PUT');
    assert.match((await request('pipeline/config/test', {}, 400)).error, /baseUrl.*model.*apiKey.*rule/);
    await request('planner/translate', translation, 400);
    await request('planner/solve', solve, 400);
    await request('planner/solve', { ...solve, mode: 'rule' });
    assert.match((await request('pipeline/import', {}, 400)).error, /baseUrl.*model.*apiKey.*rule/);
    assert.deepEqual(await request('pipeline/jobs'), { jobs: [] });
  });

  await t.test('rule import builds and hot-reloads a synthetic series', async () => {
    const mediaRoot = path.join(directory, 'source-media');
    const importSeriesId = 'series:peppa_s1';
    const workId = 'peppa_s01e01';
    const video = {
      assetId: 'fixture-video', localRelPath: 'episode.mp4', collection: 'fixture',
      mediaKind: 'video', trustStatus: 'human_verified', durationMs: 60_000,
    };
    const sourceFiles = {
      '01-inventory/resource-assets.json': { assets: [video] },
      '03-peppa/peppa-s1-manifest.json': { episodes: [{
        episodeId: workId, episodeNum: 1, videoAssetId: video.assetId, videoLocalRelPath: video.localRelPath,
      }] },
      [`03-peppa/s1-transcripts/${workId}.json`]: {
        title: 'A Day Outside', cleanedCues: [
          'Can we go to the park this morning?', 'First you should put on your rain boots.',
          'The garden gate is open today.', 'My red umbrella is by the door.',
          'There are three ducks in the pond.', 'Let us look for an empty bench.',
          'We found a small leaf under the tree.', 'We can come back here after lunch.',
        ].map((text, i) => ({ index: i + 1, startMs: 1000 + i * 6000, endMs: 5000 + i * 6000, text })),
      },
    };
    for (const [relativePath, data] of Object.entries(sourceFiles)) {
      const file = path.join(preparedDir, relativePath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(data));
    }
    await mkdir(mediaRoot);
    await rm(configPath);
    const before = await request('pipeline/series');
    assert.deepEqual(before.mountedSeries.map(({ workCount }: { workCount: number }) => workCount), [2, 1]);
    assert.deepEqual(before.importableSeries.map((row: { seriesId: string }) => row.seriesId), [importSeriesId]);
    const selection = { preparedDir, mediaRoot, mediaMode: 'synthetic', seriesIds: [importSeriesId], workIds: [workId] };
    await request('pipeline/import', { ...selection, concurrency: 17 }, 400);
    const { job } = await request('pipeline/import', { ...selection, concurrency: 3 }, 202);
    assert.equal(job.concurrency, 3);
    assert.equal(job.status, 'running');
    assert.equal(job.semanticMode, 'rule');
    await request('pipeline/import', selection, 409);
    let result = job;
    for (let attempt = 0; result.status === 'running' && attempt < 160; attempt++) {
      await delay(100);
      ({ job: result } = await request(`pipeline/jobs/${job.jobId}`));
    }
    assert.equal(result.status, 'completed', [result.error, result.logs].filter(Boolean).join('\n'));
    assert.equal(result.exitCode, 0);
    assert.ok(result.finishedAt && result.logs);
    assert.equal(result.summary.semanticMode, 'rule');
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).semanticMode, 'rule');
    assert.deepEqual(result.summary.seriesIds, [seriesId, importSeriesId, sideSeries]);
    assert.deepEqual(await request('pipeline/jobs'), { jobs: [result] });
    await request('pipeline/jobs/unknown', undefined, 404);
    const after = await request('pipeline/series');
    assert.deepEqual(after.buildMeta, result.summary);
    assert.deepEqual(after.mountedSeries.filter((s: { seriesId: string }) => s.seriesId !== importSeriesId), before.mountedSeries);
    assert.deepEqual(after.mountedSeries.filter((s: { seriesId: string }) => s.seriesId === importSeriesId), [{
      seriesId: importSeriesId, title: 'Peppa Pig · Season 1', subjectId: 'english', genre: 'authentic_video', workCount: 1,
    }]);
    assert.equal((await request('graph/works/' + workId)).work.title, 'A Day Outside');
    assert.equal((await request('graph/works/current')).work.title, current.title);
  });
});
