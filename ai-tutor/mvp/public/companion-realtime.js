export function encodeFrame(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function createRealtimeCompanionEngine({
  wsUrl,
  source,
  isMicMuted = () => false,
  getMicrophoneStream = () => navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  }),
  frameIntervalMs = 3000,
  wrapUp,
  WebSocketType = globalThis.WebSocket,
  AudioContextType = globalThis.AudioContext || globalThis.webkitAudioContext,
  AudioWorkletNodeType = globalThis.AudioWorkletNode,
}) {
  const listeners = new Set();
  const playing = new Set();
  let socket;
  let stream;
  let input;
  let output;
  let microphone;
  let recorder;
  let deadline;
  let frameTimer;
  let frameInFlight = false;
  let capabilities;
  let rejectReady;
  let closed = false;
  let muted = false;
  let skipAudio = false;
  let nextAudioTime = 0;
  let upstreamStatus = 'idle';
  let lastStatus = 'idle';

  const emit = event => listeners.forEach(listener => listener(event));
  function send(message) {
    if (socket?.readyState !== WebSocketType.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  function updateStatus() {
    const status = playing.size ? 'speaking' : upstreamStatus;
    if (status === lastStatus) return;
    lastStatus = status;
    emit({ type: 'status', status });
  }

  function stopPlayback() {
    for (const chunk of playing) {
      chunk.onended = null;
      chunk.stop();
      chunk.disconnect();
    }
    playing.clear();
    nextAudioTime = 0;
    updateStatus();
  }

  function playAudio(audio) {
    if (muted || skipAudio) return;
    const bytes = Uint8Array.from(atob(audio), char => char.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
    if (!pcm.length) return;
    const buffer = output.createBuffer(1, pcm.length, 24000);
    const channel = buffer.getChannelData(0);
    for (let index = 0; index < pcm.length; index++) channel[index] = pcm[index] / 0x8000;
    const chunk = output.createBufferSource();
    chunk.buffer = buffer;
    chunk.connect(output.destination);
    playing.add(chunk);
    chunk.onended = () => {
      playing.delete(chunk);
      chunk.disconnect();
      updateStatus();
    };
    const startTime = Math.max(nextAudioTime, output.currentTime + 0.025);
    chunk.start(startTime);
    nextAudioTime = startTime + buffer.duration;
    updateStatus();
  }

  async function pushVisualFrame(frame, note) {
    if (!capabilities?.supportsVisionFrames || closed) return;
    const imageDataUrl = await encodeFrame(frame);
    if (!closed) send({ type: 'frame', imageDataUrl, note });
  }

  async function captureFrame() {
    if (frameInFlight || isMicMuted()) return;
    frameInFlight = true;
    try {
      const frame = await source.captureFrame();
      if (frame) await pushVisualFrame(frame);
    } catch {
      // The source can temporarily have no frame during playback or device changes.
    } finally {
      frameInFlight = false;
    }
  }

  function disconnect() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    clearInterval(frameTimer);
    send({ type: 'end' });
    if (socket && socket.readyState < WebSocketType.CLOSING) socket.close();
    rejectReady?.(new Error('实时通话已关闭。'));
    stream?.getTracks().forEach(track => track.stop());
    microphone?.disconnect();
    recorder?.disconnect();
    if (recorder) recorder.port.onmessage = null;
    upstreamStatus = 'idle';
    stopPlayback();
    if (input) void input.close();
    if (output) void output.close();
  }

  function fail(message) {
    if (closed) return;
    rejectReady?.(new Error(message));
    disconnect();
    emit({ type: 'error', code: 'realtime_disconnected', message, recoverable: true });
  }

  function interrupt() {
    if (!capabilities || closed) return;
    skipAudio = true;
    upstreamStatus = 'listening';
    stopPlayback();
    send({ type: 'interrupt' });
  }

  async function start(alignment, instructions, { staticPrefix, dynamicSuffix, asrLanguage } = {}) {
    if (!AudioContextType || !AudioWorkletNodeType) throw new Error('当前浏览器无法开启实时通话。');
    try {
      output = new AudioContextType();
      input = new AudioContextType({ sampleRate: 16000 });
      const audioReady = Promise.all([output.resume(), input.resume(), input.audioWorklet.addModule('/companion-microphone.js')]);
      const permission = getMicrophoneStream().then(acquired => {
        if (closed) acquired.getTracks().forEach(track => track.stop());
        else stream = acquired;
      });
      await Promise.all([permission, audioReady]);
      if (closed) return;
      microphone = input.createMediaStreamSource(stream);
      recorder = new AudioWorkletNodeType(input, 'companion-microphone', {
        channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 0,
      });
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => fail('麦克风已断开。'), { once: true });
      }
      recorder.port.onmessage = ({ data: { pcm, level } }) => {
        if (closed || !capabilities || isMicMuted()) return;
        if (socket.bufferedAmount > 256 * 1024) return fail('实时通话网络拥堵。');
        if (!skipAudio && level > 0.035 && (playing.size || upstreamStatus === 'speaking')) interrupt();
        send({ type: 'audio', audio: btoa(String.fromCharCode(...new Uint8Array(pcm))) });
      };

      await new Promise((resolve, reject) => {
        rejectReady = reject;
        socket = new WebSocketType(wsUrl);
        deadline = setTimeout(() => fail('实时通话连接超时。'), 12_000);
        socket.addEventListener('open', () => send({
          type: 'start', alignment, instructions, proactiveSpeaking: alignment.proactiveSpeaking,
          staticPrefix, dynamicSuffix, asrLanguage,
        }));
        socket.addEventListener('error', () => fail('无法连接实时通话。'));
        socket.addEventListener('close', () => fail('实时通话已断开。'));
        socket.addEventListener('message', ({ data }) => {
          if (closed) return;
          const event = JSON.parse(data);
          switch (event.type) {
            case 'ready':
              capabilities = event;
              clearTimeout(deadline);
              rejectReady = undefined;
              microphone.connect(recorder);
              if (event.supportsVisionFrames) {
                void captureFrame();
                frameTimer = setInterval(captureFrame, frameIntervalMs);
              }
              resolve();
              return;
            case 'audio':
              return playAudio(event.audio);
            case 'status':
              upstreamStatus = event.status;
              if (event.status !== 'speaking') skipAudio = false;
              if (event.status === 'listening') stopPlayback();
              else updateStatus();
              return;
            case 'transcript':
              return emit({ ...event, timestampMs: Date.now() });
            case 'error':
              return fail(event.message);
            default:
              return emit(event);
          }
        });
      });
    } catch (error) {
      disconnect();
      throw error;
    }
  }

  return {
    kind: 'realtime_multimodal',
    readiness: 'ready',
    get capabilities() { return capabilities; },
    start,
    async sendDirective(directive) { return send({ type: 'directive', directive }); },
    pushVisualFrame,
    async sendTextTurn(text) { return send({ type: 'text', text }); },
    interrupt,
    disconnect,
    setMuted(value) {
      muted = value;
      if (value) stopPlayback();
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async end() {
      disconnect();
      return wrapUp?.();
    },
  };
}
