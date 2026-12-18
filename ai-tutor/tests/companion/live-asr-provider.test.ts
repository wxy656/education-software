import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { transcribeAudioBytes } from '../../mvp/live-asr-provider.js';

const config = { apiKey: 'test', baseUrl: 'https://example.test', model: 'asr' };

test('fragmented MP4 is transcoded to mono 16 kHz WAV before the first ASR request', async () => {
  const mp4 = execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-ac', '2',
    '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  let calls = 0;
  const result = await transcribeAudioBytes(mp4, 'audio/mp4', {
    ...config,
    fetchImpl: async (_, init) => {
      calls++;
      const file = (init!.body as FormData).get('file') as File;
      assert.equal(file.name, 'learner.wav');
      assert.equal(file.type, 'audio/wav');
      const wav = Buffer.from(await file.arrayBuffer());
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
      assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
      assert.equal(wav.readUInt16LE(22), 1);
      assert.equal(wav.readUInt32LE(24), 16000);
      assert.ok(wav.length > 1000);
      return Response.json({ text: 'ok' });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.text, 'ok');
});

for (const status of [400, 415, 422]) {
  test(`ASR retries webm once as WAV after ${status} and reports the second failure`, async () => {
    const types: string[] = [];
    const bytes = Buffer.from('recording');
    await assert.rejects(transcribeAudioBytes(bytes, 'audio/webm', {
      ...config,
      transcodeImpl: async (input, mime) => {
        assert.equal(input, bytes);
        assert.equal(mime, 'audio/webm');
        return Buffer.from('wav');
      },
      fetchImpl: async (_, init) => {
        const file = (init!.body as FormData).get('file') as File;
        types.push(file.type);
        assert.equal(await file.text(), types.length === 1 ? 'recording' : 'wav');
        return new Response(null, { status: types.length === 1 ? status : 503 });
      },
    }), /503/);
    assert.deepEqual(types, ['audio/webm', 'audio/wav']);
  });
}

test('ASR reports 429 without transcoding or retrying webm', async () => {
  let calls = 0;
  await assert.rejects(transcribeAudioBytes(Buffer.from('recording'), 'audio/webm', {
    ...config,
    transcodeImpl: async () => assert.fail('unexpected transcode'),
    fetchImpl: async () => {
      calls++;
      return new Response(null, { status: 429 });
    },
  }), /429/);
  assert.equal(calls, 1);
});
