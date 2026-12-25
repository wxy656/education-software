import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TTSHTTPError,
  synthesizeRemoteTTS,
} from '../../mvp/tts-provider.js';

const baseOptions = {
  apiKey: 'synthetic-secret',
  baseUrl: 'https://provider.invalid/v1',
  model: 'synthetic-tts',
  voice: 'synthetic-voice',
};

test('remote TTS validates text before making a Provider request', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response();
  };
  await assert.rejects(
    synthesizeRemoteTTS({ text: '   ' }, { ...baseOptions, fetchImpl }),
    error => error instanceof TTSHTTPError && error.code === 'invalid_text',
  );
  await assert.rejects(
    synthesizeRemoteTTS({ text: '12345' }, { ...baseOptions, maxTextChars: 4, fetchImpl }),
    error => error instanceof TTSHTTPError && error.code === 'text_too_long',
  );
  assert.equal(calls, 0);
});

test('remote TTS sends compatible input and returns bounded audio without exposing credentials', async () => {
  let receivedUrl = '';
  let receivedAuthorization = '';
  let receivedBody;
  const result = await synthesizeRemoteTTS(
    { text: ' 合成回答 ', language: 'zh-CN' },
    {
      ...baseOptions,
      fetchImpl: async (url, init) => {
        receivedUrl = String(url);
        receivedAuthorization = init.headers.Authorization;
        receivedBody = JSON.parse(init.body);
        return new Response(Buffer.from('synthetic-mp3'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      },
    },
  );

  assert.equal(receivedUrl, 'https://provider.invalid/v1/audio/speech');
  assert.equal(receivedAuthorization, 'Bearer synthetic-secret');
  assert.deepEqual(receivedBody, {
    model: 'synthetic-tts',
    voice: 'synthetic-voice',
    input: '合成回答',
    response_format: 'mp3',
  });
  assert.equal(result.contentType, 'audio/mpeg');
  assert.equal(result.bytes.toString(), 'synthetic-mp3');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
});

test('remote TTS rejects non-audio, empty, and oversized Provider output', async () => {
  await assert.rejects(
    synthesizeRemoteTTS({ text: '合成' }, {
      ...baseOptions,
      fetchImpl: async () => new Response('not audio', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    }),
    error => error instanceof TTSHTTPError && error.code === 'invalid_audio_type',
  );
  await assert.rejects(
    synthesizeRemoteTTS({ text: '合成' }, {
      ...baseOptions,
      fetchImpl: async () => new Response(Buffer.alloc(0), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }),
    }),
    error => error instanceof TTSHTTPError && error.code === 'empty_audio',
  );
  await assert.rejects(
    synthesizeRemoteTTS({ text: '合成' }, {
      ...baseOptions,
      maxAudioBytes: 3,
      fetchImpl: async () => new Response(Buffer.from('1234'), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }),
    }),
    error => error instanceof TTSHTTPError && error.code === 'audio_too_large',
  );
});

test('remote TTS hides upstream bodies and forwards cancellation', async () => {
  await assert.rejects(
    synthesizeRemoteTTS({ text: '合成' }, {
      ...baseOptions,
      fetchImpl: async () => new Response('sensitive upstream body', { status: 401 }),
    }),
    error => error instanceof TTSHTTPError
      && error.code === 'provider_http_error'
      && !error.message.includes('sensitive upstream body'),
  );

  const controller = new AbortController();
  let receivedSignal;
  const pending = synthesizeRemoteTTS({ text: '合成' }, {
    ...baseOptions,
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      receivedSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => reject(new DOMException('cancelled', 'AbortError')),
          { once: true },
        );
      });
    },
  });
  controller.abort();
  await assert.rejects(
    pending,
    error => error instanceof TTSHTTPError && error.code === 'cancelled',
  );
  assert.equal(receivedSignal, controller.signal);
});

const doubaoOptions = { ...baseOptions, provider: 'doubao', voice: 'voice/1' };
const audioLine = '{"event":"audio","audio":"YWJj"}';

test('Doubao sends the voice and API key and decodes NDJSON across stream boundaries', async () => {
  let request;
  const signal = new AbortController().signal;
  const result = await synthesizeRemoteTTS({ text: ' 合成 ' }, {
    ...doubaoOptions, signal, maxAudioBytes: 5,
    fetchImpl: async (url, init) => {
      request = { url, ...init };
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(`\n${audioLine}\n{"event":"au`));
          controller.enqueue(Buffer.from('dio","audio":"ZGU="}'));
          controller.close();
        },
      }));
    },
  });
  assert.equal(request.url, 'https://provider.invalid/v1/text-to-speech/voice%2F1/streaming');
  assert.equal(request.method, 'POST');
  assert.equal(request.signal, signal);
  assert.deepEqual(request.headers, { 'Content-Type': 'application/json', 'X-Api-Key': baseOptions.apiKey });
  assert.deepEqual(JSON.parse(request.body), { text: '合成', model_id: baseOptions.model, enable_subtitle: false });
  assert.equal(result.bytes.toString(), 'abcde');
  assert.equal(result.contentType, 'audio/mpeg');
  assert.deepEqual(result.provider, {
    kind: 'remote_tts', provider: 'doubao', modelRef: baseOptions.model, supportsCancellation: true,
  });
});

test('Doubao rejects malformed events, provider errors, cumulative overflow and empty audio', async () => {
  for (const [body, code] of [
    ['invalid', 'invalid_audio_type'],
    [`${audioLine}\n{"event":"error","message":"sensitive"}`, 'provider_http_error'],
    [`${audioLine}\n${audioLine}`, 'audio_too_large'],
    ['{"event":"audio","audio":""}\n{"event":"done"}', 'empty_audio'],
  ]) {
    await assert.rejects(synthesizeRemoteTTS({ text: '合成' }, {
      ...doubaoOptions, maxAudioBytes: 5, fetchImpl: async () => new Response(body),
    }), error => error instanceof TTSHTTPError && error.statusCode === 502
      && error.code === code && !error.message.includes('sensitive'));
  }
});

test('Doubao Seed TTS 2.0 posts to openspeech unidirectional endpoint with seed-tts-2.0 resource id', async () => {
  let request;
  const result = await synthesizeRemoteTTS({ text: 'Hello' }, {
    provider: 'doubao',
    apiKey: 'secret-key',
    baseUrl: 'https://openspeech.bytedance.com/api/v3',
    model: 'doubao-seed-tts-2.0',
    voice: 'zh_female_vv_uranus_bigtts',
    fetchImpl: async (url, init) => {
      request = { url, ...init };
      return new Response('{"code":0,"message":"","data":"YWJj"}\n{"code":20000000,"message":"OK","data":null}\n');
    },
  });
  assert.equal(request.url, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
  assert.equal(request.headers['x-api-key'], 'secret-key');
  assert.equal(request.headers['X-Api-Resource-Id'], 'seed-tts-2.0');
  assert.equal(JSON.parse(request.body).req_params.speaker, 'zh_female_vv_uranus_bigtts');
  assert.equal(result.bytes.toString(), 'abc');
  assert.equal(result.provider.modelRef, 'doubao-seed-tts-2.0');
});
