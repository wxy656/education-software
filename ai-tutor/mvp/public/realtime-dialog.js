function downsampleToPCM16(input, inputRate) {
  const outputRate = 16000;
  const ratio = inputRate / outputRate;
  const output = new Int16Array(Math.floor(input.length / ratio));
  for (let index = 0; index < output.length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((index + 1) * ratio)));
    let total = 0;
    for (let sourceIndex = start; sourceIndex < end; sourceIndex += 1) total += input[sourceIndex];
    output[index] = Math.max(-1, Math.min(1, total / (end - start))) * 0x7fff;
  }
  return output;
}

function pcm16ToBase64(samples) {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return globalThis.btoa(binary);
}

export function createRealtimeDialogController({
  player,
  elements,
  available = false,
  WebSocketType = globalThis.WebSocket,
  navigatorRef = globalThis.navigator,
  getMicrophoneStream = () => navigatorRef.mediaDevices.getUserMedia({ audio: true }),
  AudioContextType = globalThis.AudioContext || globalThis.webkitAudioContext,
  randomUUID = () => globalThis.crypto.randomUUID(),
  idleLabel = '🎙 开始说',
  stopLabel = '⏹ 停止对话',
  onListeningStarted = () => {},
  onListeningCancelled = () => {},
  onUserText = () => {},
  onAssistantText = () => {},
  onAssistantProgress = () => {},
}) {
  let phase = 'idle';
  let generation = 0;
  let socket;
  let mediaStream;
  let inputContext;
  let inputSource;
  let inputProcessor;
  let audioTimer;
  let pendingPCM = new Int16Array(0);
  let outputContext;
  let outputGain;
  let muted = false;
  let outputNextTime = 0;
  let outputQueue = Promise.resolve();
  let outputFinished = Promise.resolve();
  let captionTimer;
  let captionStart;
  let lastASRText = '';
  let assistantText = '';

  const setVoiceLabel = label => {
    elements.voice.textContent = label;
    elements.voice.classList?.toggle('is-listening', phase === 'listening');
  };
  const setStatus = text => { elements.status.textContent = text; };
  const hideReview = () => {
    elements.review?.classList.add('hidden');
    elements.actions?.classList.add('hidden');
  };
  const duckVideo = () => {
    if (player.volume() > 0.15) player.volume(0.15);
  };
  const stopTracks = () => {
    mediaStream?.getTracks().forEach(track => track.stop());
    mediaStream = undefined;
  };
  const cleanupInput = async () => {
    clearInterval(audioTimer);
    inputProcessor?.disconnect();
    inputSource?.disconnect();
    inputProcessor = undefined;
    inputSource = undefined;
    stopTracks();
    const context = inputContext;
    inputContext = undefined;
    pendingPCM = new Int16Array(0);
    if (context) await context.close().catch(() => {});
  };
  const cleanupOutput = async () => {
    clearInterval(captionTimer);
    captionStart = undefined;
    const context = outputContext;
    outputContext = undefined;
    outputGain = undefined;
    outputNextTime = 0;
    outputQueue = Promise.resolve();
    outputFinished = Promise.resolve();
    if (context) await context.close().catch(() => {});
  };

  function showError(message) {
    if (phase === 'failed') return;
    generation += 1;
    phase = 'failed';
    void cleanupInput();
    void cleanupOutput();
    socket?.close();
    socket = undefined;
    hideReview();
    setVoiceLabel(idleLabel);
    elements.voice.disabled = false;
    elements.cancelRecording?.classList.add('hidden');
    setStatus(message);
    void onListeningCancelled();
  }

  async function playAudio(token, encoded) {
    if (token !== generation || muted) return;
    const binary = globalThis.atob(encoded);
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    if (token !== generation || !outputContext) return;
    const buffer = outputContext.createBuffer(1, samples.length, 24000);
    const channel = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) channel[index] = samples[index] / 0x8000;
    const source = outputContext.createBufferSource();
    source.buffer = buffer;
    source.connect(outputGain);
    outputFinished = new Promise(resolve => {
      source.onended = () => { source.disconnect(); resolve(); };
    });
    outputNextTime = Math.max(outputNextTime, outputContext.currentTime);
    source.start(outputNextTime);
    if (captionStart === undefined) {
      captionStart = outputNextTime;
      captionTimer = setInterval(() => {
        if (token !== generation || !outputContext) return;
        const count = Math.max(0, Math.floor((outputContext.currentTime - captionStart) * 5));
        onAssistantProgress(assistantText.slice(0, count));
      }, 60);
    }
    outputNextTime += buffer.duration;
  }

  function queueAudio(samples) {
    const merged = new Int16Array(pendingPCM.length + samples.length);
    merged.set(pendingPCM);
    merged.set(samples, pendingPCM.length);
    pendingPCM = merged;
  }

  async function startInput(token) {
    const stream = await getMicrophoneStream();
    if (token !== generation) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    mediaStream = stream;
    inputContext = new AudioContextType({ sampleRate: 16000 });
    await inputContext.resume();
    if (token !== generation) return;
    inputSource = inputContext.createMediaStreamSource(mediaStream);
    inputProcessor = inputContext.createScriptProcessor(256, 1, 1);
    const silentOutput = inputContext.createGain();
    silentOutput.gain.value = 0;
    inputProcessor.onaudioprocess = event => {
      if (token !== generation || phase !== 'listening') return;
      queueAudio(downsampleToPCM16(event.inputBuffer.getChannelData(0), inputContext.sampleRate));
    };
    inputSource.connect(inputProcessor);
    inputProcessor.connect(silentOutput);
    silentOutput.connect(inputContext.destination);
    audioTimer = setInterval(() => {
      if (token !== generation || phase !== 'listening' || socket?.readyState !== WebSocketType.OPEN) return;
      if (pendingPCM.length < 320) return;
      socket.send(JSON.stringify({ type: 'audio', audio: pcm16ToBase64(pendingPCM.slice(0, 320)) }));
      pendingPCM = pendingPCM.slice(320);
    }, 20);
  }

  async function finishPlayback(token) {
    await outputQueue;
    await outputFinished;
    if (token !== generation) return;
    if (assistantText) onAssistantText(assistantText);
    await cleanupOutput();
    if (token !== generation) return;
    await onListeningCancelled();
    if (token !== generation) return;
    phase = 'idle';
    setVoiceLabel(idleLabel);
    elements.voice.disabled = false;
    elements.cancelRecording?.classList.add('hidden');
    setStatus('端到端语音对话完成');
  }

  function handleMessage(token, message) {
    if (token !== generation) return;
    if (message.type === 'ready') {
      if (phase !== 'starting') return;
      phase = 'listening';
      setVoiceLabel(stopLabel);
      elements.voice.disabled = false;
      elements.cancelRecording?.classList.remove('hidden');
      setStatus('正在使用豆包端到端语音对话');
    } else if (message.type === 'asr') {
      lastASRText = message.text || lastASRText;
      elements.question.value = lastASRText;
      setStatus(message.interim ? '正在识别你的话…' : '已识别，正在生成回答…');
    } else if (message.type === 'asr_end') {
      lastASRText = message.text || lastASRText;
      if (lastASRText) onUserText(lastASRText);
      elements.question.value = '';
      setStatus('正在生成语音回答…');
    } else if (message.type === 'chat') {
      assistantText += message.text || '';
    } else if (message.type === 'chat_end') {
      assistantText = message.text || assistantText;
    } else if (message.type === 'audio' && message.audio && !muted) {
      setStatus('正在播放豆包端到端语音回答');
      outputQueue = outputQueue.then(() => playAudio(token, message.audio)).catch(error => {
        if (token === generation) showError(`语音播放失败：${error.message}`);
      });
    } else if (message.type === 'tts_end' && !muted) {
      setStatus('正在播放豆包端到端语音回答');
    } else if (message.type === 'complete') {
      phase = 'draining';
      socket = undefined;
      elements.voice.disabled = true;
      void cleanupInput();
      void finishPlayback(token).catch(error => {
        if (token === generation) showError(error.message);
      });
    } else if (message.type === 'error') {
      showError(`豆包端到端语音失败：${message.message || '未知错误'}`);
    }
  }

  async function start() {
    if (!available) return showError('端到端语音模型未配置 API Key');
    if (phase === 'listening') return stop();
    if (phase !== 'idle' && phase !== 'failed') return;
    const token = ++generation;
    phase = 'starting';
    lastASRText = '';
    assistantText = '';
    elements.voice.disabled = true;
    elements.cancelRecording?.classList.remove('hidden');
    hideReview();
    duckVideo();
    try {
      outputContext = new AudioContextType({ sampleRate: 24000 });
      outputGain = outputContext.createGain();
      outputGain.gain.value = muted ? 0 : 1;
      outputGain.connect(outputContext.destination);
      await outputContext.resume();
      if (token !== generation) return;
      await onListeningStarted();
      if (token !== generation) return;
      await startInput(token);
      if (token !== generation) return;
      const protocol = globalThis.location?.protocol === 'https:' ? 'wss' : 'ws';
      const host = globalThis.location?.host || '127.0.0.1';
      socket = new WebSocketType(`${protocol}://${host}/api/realtime/dialogue?session=${randomUUID()}`);
      socket.binaryType = 'arraybuffer';
      socket.onmessage = event => {
        if (typeof event.data !== 'string') return;
        try { handleMessage(token, JSON.parse(event.data)); } catch { showError('端到端语音返回格式无效'); }
      };
      socket.onerror = () => { if (token === generation) showError('端到端语音连接失败'); };
      socket.onclose = () => {
        if (token === generation && !['idle', 'failed', 'draining'].includes(phase)) showError('端到端语音连接已关闭');
      };
      await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', () => reject(new Error('端到端语音连接失败')), { once: true });
      });
    } catch (error) {
      if (token === generation) showError(error instanceof Error ? error.message : '端到端语音启动失败');
    }
  }

  async function stop() {
    if (!['starting', 'listening'].includes(phase)) return;
    phase = 'processing';
    setVoiceLabel('处理中…');
    elements.voice.disabled = true;
    const token = generation;
    const remaining = pendingPCM;
    pendingPCM = new Int16Array(0);
    await cleanupInput();
    for (let offset = 0; offset < remaining.length; offset += 320) {
      await new Promise(resolve => setTimeout(resolve, 20));
      if (token !== generation || socket?.readyState !== WebSocketType.OPEN) return;
      const packet = new Int16Array(320);
      packet.set(remaining.subarray(offset, offset + 320));
      socket.send(JSON.stringify({ type: 'audio', audio: pcm16ToBase64(packet) }));
    }
    if (token !== generation) return;
    if (socket?.readyState === WebSocketType.OPEN) socket.send(JSON.stringify({ type: 'stop' }));
  }

  function cancel() {
    const wasActive = phase !== 'idle' && phase !== 'failed';
    generation += 1;
    phase = 'idle';
    socket?.close();
    socket = undefined;
    void cleanupInput();
    void cleanupOutput();
    setVoiceLabel(idleLabel);
    elements.voice.disabled = false;
    elements.cancelRecording?.classList.add('hidden');
    setStatus('已取消端到端语音对话');
    if (wasActive) void onListeningCancelled();
  }

  elements.voice.onclick = () => { void start(); };
  elements.cancelRecording.onclick = cancel;

  function setMuted(value) {
    muted = value;
    if (outputGain) outputGain.gain.value = muted ? 0 : 1;
  }

  return { start, stop, cancel, setMuted, getState: () => ({ phase }) };
}
