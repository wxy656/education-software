import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import {
  fetchTodayPractice, normalizeServerUrl, readLanSyncConfig, saveLanSyncConfig, syncAttemptsToServer,
  type TodayPracticeSummary,
} from '../src/sync/index';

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
