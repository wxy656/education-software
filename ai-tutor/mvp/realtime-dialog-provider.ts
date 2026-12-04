import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { asRecord } from '@education-software/contracts/primitives';

export const DOUBAO_REALTIME_DEFAULT_URL = 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
export const DOUBAO_REALTIME_DEFAULT_MODEL = '1.2.6.1';

export function doubaoRealtimeSession({
  instructions, model = DOUBAO_REALTIME_DEFAULT_MODEL, speaker = 'zh_male_xiaotian_jupiter_bigtts',
  inputFormat = 'pcm', outputFormat = 'pcm_s16le',
}: { instructions: string; model?: string; speaker?: string; inputFormat?: string; outputFormat?: string }) {
  return {
    model, instructions,
    audio: {
      input: { format: { type: inputFormat, rate: 16000 } },
      output: { format: { type: outputFormat, rate: 24000 }, voice: speaker },
    },
  };
}

export function createDoubaoRealtimeProxy(options: {
  apiKey?: string; url?: string; model?: string; speaker?: string; instructions?: string;
  inputFormat?: string; outputFormat?: string;
} = {}) {
  const server = new WebSocketServer({ noServer: true });
  const apiKey = options.apiKey || '';
  const url = options.url || DOUBAO_REALTIME_DEFAULT_URL;
  const instructions = options.instructions || '你是一名耐心、清晰、适合小学学习者的一对一AI助教。';
  const session = doubaoRealtimeSession({
    instructions, model: options.model || undefined, speaker: options.speaker || undefined,
    inputFormat: options.inputFormat || undefined, outputFormat: options.outputFormat || undefined,
  });

  server.on('connection', client => {
    let ready = false;
    let stopRequested = false;
    let finished = false;
    let eventNumber = 0;
    const pendingAudio: string[] = [];

    const sendClient = (message: object) => {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
    };
    const sendUpstream = (message: object) => {
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(message));
    };
    const fail = (message: string) => {
      sendClient({ type: 'error', message });
      if (client.readyState === WebSocket.OPEN) client.close(1011);
    };
    const closeUpstream = () => {
      if (upstream && upstream.readyState < WebSocket.CLOSING) upstream.close();
    };
    const nextEventId = () => `event_${++eventNumber}`;
    const stopInput = () => {
      sendUpstream({ type: 'input_audio_buffer.commit', event_id: nextEventId() });
      sendUpstream({ type: 'input_audio_mute.commit', event_id: nextEventId() });
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      sendClient({ type: 'complete' });
      if (client.readyState === WebSocket.OPEN) client.close();
      closeUpstream();
    };

    if (!apiKey) {
      fail('未配置豆包 Seeduplex 实时语音模型 API Key');
      return;
    }

    const upstream = new WebSocket(url, {
      headers: { 'X-Api-Key': apiKey },
      perMessageDeflate: false,
    });
    upstream.on('open', () => {
      sendUpstream({
        type: 'session.create',
        event_id: nextEventId(),
        session: { id: randomUUID(), ...session },
        extension: {
          asr: { extra: {} },
          tts: { extra: {} },
          dialog: { extra: { strict_audit: true, enable_music: false } },
        },
      });
    });
    upstream.on('message', data => {
      try {
        const event = asRecord(JSON.parse(String(data)));
        if (!event) return fail('豆包 Seeduplex 返回了无效事件');
        if (event.type === 'error') {
          fail(String(asRecord(event.error)?.message || event.message || '豆包 Seeduplex 返回错误'));
          return;
        }
        if (event.type === 'session.created') {
          ready = true;
          sendClient({ type: 'ready' });
          for (const audio of pendingAudio.splice(0)) {
            sendUpstream({ type: 'input_audio_buffer.append', audio });
          }
          if (stopRequested) stopInput();
          return;
        }
        if (event.type === 'conversation.item.input_audio_transcription.delta') {
          sendClient({ type: 'asr', text: event.delta || '', interim: true });
          return;
        }
        if (event.type === 'conversation.item.input_audio_transcription.completed') {
          sendClient({ type: 'asr_end', text: event.text || event.transcript || '' });
          return;
        }
        if (event.type === 'response.output_text.delta') {
          sendClient({ type: 'chat', text: event.delta || '' });
          return;
        }
        if (event.type === 'response.output_text.done') {
          sendClient({ type: 'chat_end', text: event.text || '' });
          return;
        }
        if (event.type === 'response.output_audio.delta') {
          sendClient({ type: 'audio', audio: event.delta || '' });
          return;
        }
        if (event.type === 'response.output_audio.done') {
          sendClient({ type: 'tts_end' });
          return;
        }
        if (event.type === 'response.done') {
          sendUpstream({ type: 'session.close', event_id: nextEventId() });
          return;
        }
        if (event.type === 'session.closed') finish();
      } catch (error) {
        fail(error instanceof Error ? error.message : '豆包 Seeduplex 返回了无效事件');
      }
    });
    upstream.on('error', () => fail('豆包 Seeduplex 连接失败'));
    upstream.on('close', () => {
      if (!finished && client.readyState === WebSocket.OPEN) fail('豆包 Seeduplex 连接已关闭');
    });

    client.on('message', (data, isBinary) => {
      if (isBinary || finished) return;
      let message;
      try { message = asRecord(JSON.parse(String(data))); } catch { return fail('端到端语音控制消息无效'); }
      if (message?.type === 'audio' && typeof message.audio === 'string' && !stopRequested) {
        if (ready) sendUpstream({ type: 'input_audio_buffer.append', audio: message.audio });
        else pendingAudio.push(message.audio);
      } else if (message?.type === 'stop' && !stopRequested) {
        stopRequested = true;
        if (ready) stopInput();
      }
    });
    client.on('close', closeUpstream);
    client.on('error', closeUpstream);
  });

  return server;
}
