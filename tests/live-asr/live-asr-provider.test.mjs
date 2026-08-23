import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  LiveASRHTTPError,
  readLiveASRAudio,
  remoteCandidateFromResponse,
  transcribeBufferedLiveAudio,
} from '../../mvp/live-asr-provider.mjs';

function audioRequest(chunks, headers = {}) {
  const request = Readable.from(chunks);
  request.headers = { 'content-type': 'audio/webm', ...headers };
  return request;
}

test('buffered remote Provider rejects non-audio, empty, and oversized requests', async () => {
  await assert.rejects(
    readLiveASRAudio(audioRequest([Buffer.from('x')], { 'content-type': 'application/json' })),
    error => error instanceof LiveASRHTTPError && error.statusCode === 415,
  );
  await assert.rejects(
    readLiveASRAudio(audioRequest([])),
    error => error instanceof LiveASRHTTPError && error.statusCode === 400,
  );
  await assert.rejects(
    readLiveASRAudio(audioRequest([Buffer.from('1234')]), 3),
    error => error instanceof LiveASRHTTPError && error.statusCode === 413,
  );
});

test('remote responses remain unconfirmed and surface confidence and number risks', () => {
  assert.deepEqual(remoteCandidateFromResponse({ text: '答案是35' }).confirmationReasons, [
    'confidence_unavailable',
  ]);
  assert.deepEqual(
    remoteCandidateFromResponse({ text: '答案是35', confidence: 0.5, alternatives: ['答案是53'] })
      .confirmationReasons,
    ['low_confidence', 'critical_number_uncertain'],
  );
  assert.equal(
    remoteCandidateFromResponse({ text: '答案是35', confidence: 0.99 }).eligibleForHighWeightEvidence,
    false,
  );
});

test('buffered adapter forwards audio without exposing its API key in the result', async () => {
  let receivedUrl = '';
  let receivedAuthorization = '';
  let receivedBody;
  const result = await transcribeBufferedLiveAudio(
    audioRequest([Buffer.from('synthetic-audio')], { 'x-live-asr-session-id': 'live-test-1' }),
    {
      apiKey: 'synthetic-secret',
      baseUrl: 'https://provider.invalid/v1',
      model: 'synthetic-asr',
      language: 'zh',
      fetchImpl: async (url, init) => {
        receivedUrl = String(url);
        receivedAuthorization = init.headers.Authorization;
        receivedBody = init.body;
        return new Response(JSON.stringify({ text: '合成答案', confidence: 0.9 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  );

  assert.equal(receivedUrl, 'https://provider.invalid/v1/audio/transcriptions');
  assert.equal(receivedAuthorization, 'Bearer synthetic-secret');
  assert.ok(receivedBody instanceof FormData);
  assert.equal(result.sessionId, 'live-test-1');
  assert.equal(result.provider.intermediateResults, false);
  assert.equal(result.confirmationRequired, true);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
});

test('buffered adapter reports missing configuration and upstream failures without response bodies', async () => {
  await assert.rejects(
    transcribeBufferedLiveAudio(audioRequest([Buffer.from('x')]), {
      apiKey: '',
      baseUrl: 'https://provider.invalid/v1',
      model: 'synthetic-asr',
      fetchImpl: fetch,
    }),
    error => error instanceof LiveASRHTTPError && error.statusCode === 503,
  );

  await assert.rejects(
    transcribeBufferedLiveAudio(audioRequest([Buffer.from('x')]), {
      apiKey: 'secret',
      baseUrl: 'https://provider.invalid/v1',
      model: 'synthetic-asr',
      fetchImpl: async () => new Response('sensitive upstream body', { status: 429 }),
    }),
    error => error instanceof LiveASRHTTPError
      && error.statusCode === 502
      && !error.message.includes('sensitive upstream body'),
  );
});
