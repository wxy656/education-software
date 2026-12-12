import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { validateContract, type BankData } from '@education-software/contracts';
import {
  detectSameOriginSync, fetchTodayPractice, normalizeServerUrl, readLanSyncConfig, saveLanSyncConfig, syncAttemptsToServer,
  type TodayPracticeSummary,
} from '../src/sync/index';

const origin = 'https://tutor.local';

test('same-origin sync only probes practice paths and uses the overview curriculum', async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    return Response.json({ curriculumId: 'english', plan: { curriculumId: 'other' }, learnerId: 'learner-1' });
  };
  assert.equal(await detectSameOriginSync(origin, '/', fetchImpl), null);
  assert.deepEqual(calls, []);
  assert.deepEqual(await detectSameOriginSync(origin, '/practice/', fetchImpl), {
    serverUrl: origin, curriculumId: 'english', learnerId: 'learner-1',
  });
  assert.deepEqual(calls, [`${origin}/api/workspace/overview`]);

  assert.deepEqual(await detectSameOriginSync(origin, '/practice', async () =>
    Response.json({ plan: { curriculumId: 'plan-curriculum' }, learnerId: 'learner-2' })), {
    serverUrl: origin, curriculumId: 'plan-curriculum', learnerId: 'learner-2',
  });
});

test('same-origin sync falls back to the curriculum-scoped today endpoint', async () => {
  const calls: string[] = [];
  const config = await detectSameOriginSync(origin, '/practice/', async (input) => {
    calls.push(String(input));
    return String(input).endsWith('/overview') ? new Response(null, { status: 404 })
      : Response.json({ learnerId: 'local-learner', banks: [] });
  });
  assert.deepEqual(config, { serverUrl: origin, curriculumId: 'power_up_l1', learnerId: 'local-learner' });
  assert.deepEqual(calls, [`${origin}/api/workspace/overview`, `${origin}/api/practice/today?curriculumId=power_up_l1`]);
});

test('same-origin sync returns null when either identity cannot be found', async () => {
  for (const fetchImpl of [
    async () => Response.json({ curriculumId: 'english' }),
    async () => Response.json(null),
    async () => new Response('<!doctype html>'),
    async () => { throw new TypeError('offline'); },
  ]) assert.equal(await detectSameOriginSync(origin, '/practice/', fetchImpl), null);
});

test('same-origin sync aborts a stalled overview and still checks today', async () => {
  const config = await detectSameOriginSync(origin, '/practice/', async (input, options) => {
    if (String(input).endsWith('/overview')) {
      const signal = options!.signal!;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return Response.json({ learnerId: 'local-learner' });
  });
  assert.equal(config?.learnerId, 'local-learner');
});

test('LAN sync settings round-trip locally and reject invalid server URLs', context => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  assert.equal(readLanSyncConfig(), null);
  assert.equal(normalizeServerUrl('  https://tutor.local:4173/// '), 'https://tutor.local:4173');
  assert.throws(() => normalizeServerUrl('ftp://tutor.local'), /HTTP 或 HTTPS/);
  assert.throws(() => normalizeServerUrl('http://'), /HTTP 或 HTTPS/);
  const config = { serverUrl: 'http://127.0.0.1:4173', curriculumId: 'power_up_l1', learnerId: 'learner-1' };
  saveLanSyncConfig({ ...config, serverUrl: `${config.serverUrl}/`, learnerId: ' learner-1 ' });
  assert.deepEqual(readLanSyncConfig(), config);
  assert.throws(() => saveLanSyncConfig({ ...config, curriculumId: ' ' }), /课程体系 ID/);
  saveLanSyncConfig(null);
  assert.equal(readLanSyncConfig(), null);
  values.set('shuati-lan-sync', '{');
  assert.equal(readLanSyncConfig(), null);
});

test('LAN sync discovers the learner, filters legacy records, and reports retries and HTTP errors', async context => {
  const today: TodayPracticeSummary = {
    learnerId: 'local-learner', date: '2026-12-07', planId: 'week-1', dueReviewUnitKeys: ['unit-1'],
    banks: [{ bankId: 'unit-7', version: 'v1', dataPath: '/unit-7.json', zipPath: '/unit-7.zip', questionCount: 1 }],
  };
  const attempt = {
    attemptId: 'attempt-1', bankId: 'unit-7', questionId: 'question-1', revision: 1,
    submittedAt: '2026-12-07T08:00:00Z', selectedOptionIds: ['a'], isCorrect: true,
  };
  const queries: { curriculumId: string | null; learnerId: string | null }[] = [];
  const uploads: { learnerId: string; attempts: typeof attempt[] }[] = [];
  const seen = new Set<string>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/api/practice/today') {
      const curriculumId = url.searchParams.get('curriculumId');
      const learnerId = url.searchParams.get('learnerId');
      queries.push({ curriculumId, learnerId });
      if (curriculumId === 'unavailable') return res.writeHead(503).end('{}');
      return res.end(JSON.stringify({ ...today, learnerId: learnerId ?? today.learnerId }));
    }
    if (req.method === 'POST' && url.pathname === '/api/practice/attempts/sync') {
      const upload = await json(req) as (typeof uploads)[number];
      uploads.push(upload);
      if (upload.learnerId === 'unavailable') return res.writeHead(503).end('{}');
      const acceptedAttemptIds: string[] = [];
      const duplicateAttemptIds: string[] = [];
      for (const { attemptId } of upload.attempts) {
        (seen.has(attemptId) ? duplicateAttemptIds : acceptedAttemptIds).push(attemptId);
        seen.add(attemptId);
      }
      return res.end(JSON.stringify({ acceptedAttemptIds, duplicateAttemptIds }));
    }
    res.writeHead(404).end('{}');
  }).listen(0, '127.0.0.1');
  context.after(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  await once(server, 'listening');
  const config = { serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, curriculumId: 'power up & 1' };

  assert.deepEqual(await fetchTodayPractice(config), today);
  const { attemptId, ...legacy } = attempt;
  const attempts = [{ ...attempt, extra: 'ignored' }, legacy];
  assert.deepEqual(await syncAttemptsToServer(config, attempts), {
    learnerId: today.learnerId, acceptedAttemptIds: [attemptId], duplicateAttemptIds: [],
  });
  const configured = { ...config, learnerId: ` ${today.learnerId} ` };
  assert.deepEqual(await syncAttemptsToServer(configured, attempts), {
    learnerId: today.learnerId, acceptedAttemptIds: [], duplicateAttemptIds: [attemptId],
  });
  assert.deepEqual(queries, Array(2).fill({ curriculumId: config.curriculumId, learnerId: null }));
  assert.deepEqual(uploads, Array(2).fill({ learnerId: today.learnerId, attempts: [attempt] }));
  assert.deepEqual(await fetchTodayPractice({ ...config, learnerId: 'person & family' }), {
    ...today, learnerId: 'person & family',
  });
  await assert.rejects(fetchTodayPractice({ ...config, curriculumId: 'unavailable' }), /HTTP 503/);
  await assert.rejects(syncAttemptsToServer({ ...config, learnerId: 'unavailable' }, [attempt]), /HTTP 503/);
});

test('LAN sync forwards stable graph IDs idempotently and Shanghai poetry 1,499 bank has zero regression', async () => {
  const received: unknown[] = [];
  const enrichedAttempt = {
    attemptId: 'attempt-graph-1',
    bankId: 'pu1-weekly',
    questionId: 'item-1',
    revision: 1,
    submittedAt: '2026-12-10T09:00:00Z',
    selectedOptionIds: ['A'],
    isCorrect: true,
    conceptIds: ['en:chunk:watch_tv'],
    atomId: 'peppa_s02e01:golden_1',
    trapIds: ['trap.u7.1'],
    skillDimension: 'listening_comprehension',
    interactionFormId: 'audio_picture_match', independence: 'hinted' as const, verificationAspect: 'meaning',
    assessmentWeight: 'daily_practice' as const,
  };
  await syncAttemptsToServer(
    { serverUrl: 'http://tutor.local', curriculumId: 'power_up_l1', learnerId: 'learner-1' },
    [enrichedAttempt],
    async (_url, init) => {
      received.push(JSON.parse(String(init?.body)));
      return Response.json({ acceptedAttemptIds: ['attempt-graph-1'], duplicateAttemptIds: [] });
    },
  );
  assert.deepEqual(received, [{ learnerId: 'learner-1', attempts: [enrichedAttempt] }]);

  const poetryPath = '/data/project-other/education_software/_local-data/shanghai-poetry/v1/questions.json';
  if (existsSync(poetryPath)) {
    const poetry = JSON.parse(readFileSync(poetryPath, 'utf8')) as BankData;
    assert.equal(poetry.questions.length, 1499);
    const validation = validateContract('bankData', poetry);
    assert.equal(validation.ok, true, validation.errors.slice(0, 5).join('; '));
  }
});
