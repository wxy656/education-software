import {
  createCameraMediaSource, createScreenCaptureMediaSource, createWakeLockController,
} from './browser-media-sources.js';
import { createLiveASRController } from './live-asr.js';
import { createRealtimeDialogController } from './realtime-dialog.js';

const byId = id => document.getElementById(id);
const video = byId('video');
const questionField = byId('question');
const chat = byId('chat');
const audio = byId('speechAudio');
const mediaDevices = navigator.mediaDevices;
const supportsCamera = Boolean(mediaDevices?.getUserMedia);
const supportsScreen = Boolean(mediaDevices?.getDisplayMedia);
const supportsBrowserASR = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
const supportsBrowserTTS = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
const cameraAudio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const defaultQuestion = '请讲解现在的画面。';
const history = [];

let capabilities = {};
let source;
let mode = 'camera';
let facingMode = 'environment';
let snapshotUrl;
let request;
let asr;
let realtime;
let voiceActive = false;
let realtimeActive = false;
let muted = false;
let speechRequest;
let speechUrl;

function badge(id, label, available = false) {
  const element = byId(id);
  element.textContent = label;
  element.classList.toggle('available', available);
}

function showWakeLock(status) {
  const label = { active: '已开启', inactive: '未开启', unsupported: '浏览器不支持' }[status];
  badge('wakeBadge', `屏幕常亮：${label}`, status === 'active');
}

const wakeLock = createWakeLockController({ onStatusChange: showWakeLock });
showWakeLock(wakeLock.getStatus());

function updateWakeLock() {
  if (source?.getStream() || request || voiceActive || realtimeActive) void wakeLock.acquire();
  else void wakeLock.release();
}

function renderSource() {
  const active = Boolean(source?.getStream());
  video.hidden = !active;
  byId('previewPlaceholder').hidden = active;
  byId('switchCamera').hidden = !(active && mode === 'camera');
  byId('stop').disabled = !source;
  byId('explain').disabled = !active;
}

function setSnapshot(frame) {
  if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
  snapshotUrl = frame ? URL.createObjectURL(frame) : undefined;
  byId('snapshot').hidden = !snapshotUrl;
  if (snapshotUrl) byId('thumbnail').src = snapshotUrl;
  else byId('thumbnail').removeAttribute('src');
}

function stopSource(message = '') {
  source?.stop();
  source = undefined;
  renderSource();
  updateWakeLock();
  byId('sourceStatus').textContent = message;
}

async function startSource(nextMode, nextFacing = facingMode) {
  cancelQuestion();
  stopSource();
  setSnapshot(null);
  const onEnded = () => {
    if (source !== candidate) return;
    cancelQuestion();
    stopSource(nextMode === 'screen' ? '屏幕共享已结束。' : '摄像头已关闭。');
  };
  const cameraOptions = { facingMode: nextFacing, videoElement: video, onEnded };
  let candidate = nextMode === 'camera'
    ? createCameraMediaSource({ ...cameraOptions, includeAudio: true })
    : createScreenCaptureMediaSource({
      videoElement: video, includeAudio: byId('screenAudio').checked, onEnded,
    });
  source = candidate;
  renderSource();
  byId('sourceStatus').textContent = nextMode === 'camera' ? '正在打开摄像头…' : '请选择要共享的屏幕或窗口…';
  try {
    try {
      await candidate.start();
    } catch (error) {
      if (source !== candidate) return;
      if (nextMode !== 'camera' || !['NotAllowedError', 'NotFoundError', 'NotReadableError'].includes(error.name)) throw error;
      candidate = createCameraMediaSource(cameraOptions);
      source = candidate;
      await candidate.start();
    }
    if (source !== candidate) return;
    mode = nextMode;
    facingMode = nextFacing;
    const hasAudio = Boolean(candidate.getAudioStream());
    const actualFacing = candidate.getStream().getVideoTracks()[0].getSettings().facingMode;
    if (actualFacing === 'user' || actualFacing === 'environment') facingMode = actualFacing;
    byId('sourceStatus').textContent = mode === 'camera'
      ? '摄像头已开启。'
      : hasAudio ? '正在共享画面和系统声音。' : '正在共享画面。';
    renderSource();
    updateWakeLock();
  } catch {
    if (source !== candidate) return;
    stopSource(nextMode === 'camera'
      ? '无法打开摄像头，请检查浏览器权限或切换可用设备。'
      : '未能开始共享。请重新选择窗口，或取消勾选系统声音后重试。');
  }
}

function appendMessage(role, text) {
  byId('empty').hidden = true;
  const bubble = document.createElement('div');
  bubble.className = `message ${role}`;
  const label = document.createElement('strong');
  label.textContent = role === 'user' ? '你' : '伴学老师';
  const body = document.createElement('p');
  body.textContent = text;
  bubble.append(label, body);
  chat.append(bubble);
  chat.scrollTop = chat.scrollHeight;
}

function rememberTurn(question, reply) {
  history.push({ role: 'user', text: question }, { role: 'assistant', text: reply });
  if (history.length > 10) history.splice(0, history.length - 10);
}

function stopSpeech() {
  speechRequest?.abort();
  speechRequest = undefined;
  audio.pause();
  if (speechUrl) {
    audio.removeAttribute('src');
    URL.revokeObjectURL(speechUrl);
    speechUrl = undefined;
  }
  audio.hidden = true;
  byId('readAgain').hidden = true;
  if (supportsBrowserTTS) speechSynthesis.cancel();
  byId('audioStatus').textContent = '';
}

function speakInBrowser(text, signal) {
  if (!supportsBrowserTTS) {
    byId('audioStatus').textContent = '当前浏览器无法朗读，可以阅读上方回答。';
    return;
  }
  const play = () => {
    if (muted || signal.aborted) return;
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'zh-CN';
    utterance.onstart = () => {
      if (!signal.aborted) byId('audioStatus').textContent = '正在使用浏览器朗读…';
    };
    utterance.onend = () => {
      if (!signal.aborted) byId('audioStatus').textContent = '朗读结束。';
    };
    utterance.onerror = () => {
      if (!signal.aborted) byId('audioStatus').textContent = '自动朗读不可用，可以点击「朗读回答」重试。';
    };
    speechSynthesis.speak(utterance);
  };
  const button = byId('readAgain');
  button.hidden = false;
  button.onclick = play;
  play();
}

async function speak(text) {
  if (muted) return;
  const controller = new AbortController();
  speechRequest = controller;
  if (capabilities.ttsAvailable) {
    byId('audioStatus').textContent = '正在生成语音…';
    try {
      const response = await fetch('/api/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language: 'zh-CN' }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('朗读服务不可用');
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      speechUrl = URL.createObjectURL(blob);
      audio.src = speechUrl;
      audio.hidden = false;
      try {
        await audio.play();
        if (!controller.signal.aborted) byId('audioStatus').textContent = '可以暂停或重播这段回答。';
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error.name !== 'NotAllowedError') throw error;
        byId('audioStatus').textContent = '点击播放键朗读回答。';
      }
      return;
    } catch {
      if (controller.signal.aborted) return;
      audio.hidden = true;
      audio.removeAttribute('src');
      if (speechUrl) URL.revokeObjectURL(speechUrl);
      speechUrl = undefined;
    }
  }
  speakInBrowser(text, controller.signal);
}

function cancelQuestion() {
  request?.abort();
  request = undefined;
  byId('requestStatus').textContent = '';
  stopSpeech();
  if (voiceActive) {
    asr.cancel();
    byId('voiceStatus').textContent = '';
  }
  if (realtime && !['idle', 'failed'].includes(realtime.getState().phase)) realtime.cancel();
  voiceActive = false;
  realtimeActive = false;
  updateWakeLock();
}

function dataUrlFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取截图，请重试。'));
    reader.readAsDataURL(blob);
  });
}

async function ask(question, frameRequired = false) {
  if (!question && !frameRequired) {
    byId('requestStatus').textContent = '请先输入或说出你的问题。';
    questionField.focus();
    return;
  }
  cancelQuestion();
  const controller = new AbortController();
  request = controller;
  updateWakeLock();
  try {
    byId('requestStatus').textContent = '正在准备问题…';
    const frame = await source?.captureFrame();
    if (controller.signal.aborted) return;
    if (!frame && (frameRequired || source?.getStream())) {
      byId('requestStatus').textContent = '还没抓到清晰画面，请等预览出现后重试。';
      return;
    }
    let imageDataUrl;
    if (frame) {
      setSnapshot(frame);
      imageDataUrl = await dataUrlFromBlob(frame);
      if (controller.signal.aborted) return;
    }
    const displayedQuestion = question || defaultQuestion;
    appendMessage('user', displayedQuestion);
    questionField.value = '';
    byId('requestStatus').textContent = '老师正在想怎么讲…';
    const response = await fetch('/api/live/explain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, question, imageDataUrl, history }),
      signal: controller.signal,
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(result.error || '讲解请求失败');
    appendMessage('assistant', result.reply);
    rememberTurn(displayedQuestion, result.reply);
    byId('requestStatus').textContent = '';
    if (result.mode !== 'demo') void speak(result.reply);
  } catch (error) {
    if (!controller.signal.aborted) byId('requestStatus').textContent = `${error.message}，可以重试。`;
  } finally {
    if (request === controller) {
      request = undefined;
      updateWakeLock();
    }
  }
}

function getMicrophoneStream() {
  const cameraMic = source?.kind === 'camera' ? source.getAudioStream() : null;
  if (cameraMic) return Promise.resolve(cameraMic.clone());
  return mediaDevices.getUserMedia({ audio: cameraAudio });
}

// The preview remains muted in both modes so captured audio never feeds back to the microphone.
const previewPlayer = { volume: () => 0 };

function setupVoice(speech) {
  const voice = byId('voice');
  if (!supportsBrowserASR && !(supportsCamera && (
    (speech.remoteBuffered && window.MediaRecorder)
    || (speech.remoteStreaming && window.AudioContext && window.WebSocket)
  ))) {
    voice.disabled = true;
    byId('voiceStatus').textContent = '语音识别暂不可用，可以打字提问。';
  } else {
    voice.disabled = false;
    asr = createLiveASRController({
      player: previewPlayer,
      elements: {
        voice, question: questionField, status: byId('voiceStatus'), cancelRecording: byId('cancelVoice'),
        review: byId('voiceReview'), actions: byId('voiceActions'), candidate: byId('candidate'),
        confirm: byId('confirmVoice'), retry: byId('retryVoice'), discard: byId('discardVoice'),
        reasons: byId('voiceReasons'),
      },
      remoteAvailable: speech.remoteBuffered,
      remoteStreaming: Boolean(speech.remoteStreaming && window.AudioContext && window.WebSocket),
      idleLabel: '点击说话',
      stopLabel: '停止录音',
      getMicrophoneStream,
      onListeningStarted() {
        request?.abort();
        request = undefined;
        byId('requestStatus').textContent = '';
        stopSpeech();
        if (realtime && !['idle', 'failed'].includes(realtime.getState().phase)) realtime.cancel();
        voiceActive = true;
        updateWakeLock();
      },
      onListeningCancelled() {
        voiceActive = false;
        updateWakeLock();
      },
      onConfirmed({ finalText }) {
        voiceActive = false;
        byId('voiceStatus').textContent = '已使用确认的语音文字提问。';
        queueMicrotask(() => void ask(finalText));
      },
    });
  }

  if (!capabilities.realtimeVoiceAvailable || !supportsCamera || !window.WebSocket
    || !(window.AudioContext || window.webkitAudioContext)) return;
  let spokenQuestion;
  const realtimeButton = byId('realtime');
  realtimeButton.hidden = false;
  realtime = createRealtimeDialogController({
    player: previewPlayer,
    available: true,
    getMicrophoneStream,
    idleLabel: '豆包实时语音',
    stopLabel: '停止对话',
    elements: {
      voice: realtimeButton, question: questionField,
      status: byId('realtimeStatus'), cancelRecording: byId('cancelRealtime'),
    },
    onListeningStarted() {
      request?.abort();
      request = undefined;
      byId('requestStatus').textContent = '';
      stopSpeech();
      if (voiceActive) asr.cancel();
      spokenQuestion = undefined;
      realtimeActive = true;
      updateWakeLock();
    },
    onUserText(text) {
      spokenQuestion = text;
      appendMessage('user', text);
    },
    onAssistantText(text) {
      appendMessage('assistant', text);
      if (spokenQuestion) rememberTurn(spokenQuestion, text);
    },
    onListeningCancelled() {
      realtimeActive = false;
      updateWakeLock();
    },
  });
  realtime.setMuted(muted);
}

async function loadCapabilities() {
  const get = async url => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('无法读取功能状态');
    return response.json();
  };
  const [live, speech] = await Promise.allSettled([
    get('/api/live/capabilities'),
    get('/api/speech/capabilities'),
  ]);
  capabilities = live.value || {};
  const unknown = live.status === 'rejected';
  const { visionAvailable, model, asrAvailable, ttsAvailable, realtimeVoiceAvailable } = capabilities;
  badge('visionBadge', `视觉讲解：${visionAvailable ? model : unknown ? '连接失败' : '演示模式'}`, visionAvailable);
  badge('asrBadge', `语音识别：${asrAvailable ? '服务已配置' : supportsBrowserASR ? '浏览器识别' : '未开启'}`, asrAvailable || supportsBrowserASR);
  badge('ttsBadge', `朗读：${ttsAvailable ? '服务已配置' : supportsBrowserTTS ? '浏览器朗读' : '未开启'}`, ttsAvailable || supportsBrowserTTS);
  badge('realtimeBadge', `豆包实时语音：${realtimeVoiceAvailable ? '已配置' : '未开启'}`, realtimeVoiceAvailable);
  const summary = byId('deviceSummary');
  if (summary) {
    summary.textContent = unknown ? '连接异常' : visionAvailable ? '已就绪' : '演示';
    summary.classList.toggle('ready', Boolean(visionAvailable));
  }
  setupVoice(speech.value || { remoteBuffered: visionAvailable });
}

byId('camera').disabled = !supportsCamera;
byId('screen').disabled = !supportsScreen;
byId('screenAudioOption').hidden = !supportsScreen;
if (!supportsScreen) {
  byId('sourceHint').hidden = false;
  byId('sourceHint').textContent = window.isSecureContext
    ? '当前浏览器不支持录屏，请使用后置摄像头拍电视'
    : '请通过 HTTPS 打开本页，以使用摄像头或共享屏幕。';
}
byId('camera').onclick = () => void startSource('camera');
byId('screen').onclick = () => void startSource('screen');
byId('switchCamera').onclick = () => void startSource('camera', facingMode === 'environment' ? 'user' : 'environment');
byId('stop').onclick = () => {
  cancelQuestion();
  stopSource('画面已停止。');
};
byId('explain').onclick = () => void ask(questionField.value.trim(), true);
byId('questionForm').onsubmit = event => {
  event.preventDefault();
  void ask(questionField.value.trim());
};
questionField.oninput = stopSpeech;
byId('mute').onclick = () => {
  muted = !muted;
  byId('mute').setAttribute('aria-pressed', String(muted));
  byId('mute').textContent = muted ? '恢复朗读' : '静音 / 停止朗读';
  if (muted) stopSpeech();
  realtime?.setMuted(muted);
};
byId('clear').onclick = () => {
  cancelQuestion();
  history.length = 0;
  chat.querySelectorAll('.message').forEach(message => message.remove());
  byId('empty').hidden = false;
  byId('voiceStatus').textContent = '';
  byId('realtimeStatus').textContent = '';
  questionField.value = '';
  setSnapshot(null);
};
window.addEventListener('pagehide', () => {
  cancelQuestion();
  stopSource();
  setSnapshot(null);
});
void loadCapabilities();
