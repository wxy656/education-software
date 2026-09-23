import { createInSessionController } from './in-session.js';
import { createLiveASRController } from './live-asr.js';
import { createRealtimeDialogController } from './realtime-dialog.js';
import { createPostSessionController } from './post-session.js';
import { createPreSessionController } from './pre-session.js';
import { createTTSController } from './tts.js';

let data;
let player;
let currentPoint;
let speechInputMetadata;
let voiceController;
let ttsController;
let preSessionController;
let inSessionController;
let postSessionController;

const $ = id => document.getElementById(id);
const fmt = seconds => {
  const value = Math.floor(seconds || 0);
  return [Math.floor(value / 3600), Math.floor(value % 3600 / 60), value % 60]
    .map(item => String(item).padStart(2, '0'))
    .join(':');
};
const toSec = value => {
  const parts = value.split(':').map(Number);
  return parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
};

function pointAt(time) {
  return data?.points.find(point => time >= toSec(point.video_start) && time <= toSec(point.video_end));
}

function addBubble(role, text) {
  const element = document.createElement('div');
  element.className = `bubble ${role === 'user' ? 'user' : 'ai'}`;
  const content = document.createElement('span');
  content.textContent = text;
  element.appendChild(content);
  let speak;
  let ttsStatus;
  if (role !== 'user') {
    speak = document.createElement('button');
    speak.className = 'speak-button';
    ttsStatus = document.createElement('span');
    ttsStatus.className = 'tts-status';
    element.append(speak, ttsStatus);
  }
  $('chat').appendChild(element);
  if (speak && ttsStatus) {
    if (ttsController) {
      ttsController.attach({ button: speak, status: ttsStatus, text, textElement: content });
    } else {
      speak.textContent = '🔊';
      speak.disabled = true;
      ttsStatus.textContent = '语音尚未就绪';
    }
  }
  $('chat').scrollTop = $('chat').scrollHeight;
}

function setPoint(point) {
  currentPoint = point || currentPoint;
  if (!currentPoint) return;
  $('contextLabel').textContent = `当前：${currentPoint.title}`;
  document.querySelectorAll('.point').forEach(element => {
    element.classList.toggle('active', element.dataset.id === currentPoint.id);
  });
}

async function ask(question) {
  const text = question?.trim();
  if (!text) return;
  const speechInput = speechInputMetadata;
  speechInputMetadata = undefined;
  addBubble('user', text);
  $('question').value = '';
  try {
    await inSessionController.ask(text, speechInput);
  } catch (error) {
    addBubble('assistant', `课中提问失败：${error.message}`);
  }
}

function renderPoints() {
  $('pointList').innerHTML = '';
  for (const point of data.points) {
    const button = document.createElement('button');
    button.className = 'point';
    button.dataset.id = point.id;
    const title = document.createElement('strong');
    title.textContent = point.title;
    const time = document.createElement('span');
    time.textContent = point.video_start;
    button.append(title, time);
    button.onclick = () => {
      setPoint(point);
      player.currentTime(toSec(point.video_start));
      player.pause();
    };
    $('pointList').appendChild(button);
  }
}

function updateTime() {
  const time = player.currentTime();
  $('currentTime').textContent = fmt(time);
  const point = pointAt(time);
  if (point) setPoint(point);
  const segment = [...data.transcript].reverse().find(item => time >= item.start && time <= item.end);
  $('subtitle').textContent = segment?.text || '播放后显示当前字幕。';
}

async function loadCourse(courseId) {
  voiceController?.cancel();
  ttsController?.cancel();
  preSessionController?.cancel();
  inSessionController?.cancel();
  postSessionController?.cancel();
  speechInputMetadata = undefined;
  const response = await fetch(`/api/course?courseId=${encodeURIComponent(courseId)}`);
  const next = await response.json();
  if (!response.ok) throw new Error(next.error || '课程加载失败');
  data = next;
  currentPoint = undefined;
  $('chat').innerHTML = '';
  $('courseTitle').textContent = data.title;
  $('courseSelect').value = data.courseId;
  $('contextLabel').textContent = '等待课程开始';
  $('subtitle').textContent = '播放后显示当前字幕。';
  $('currentTime').textContent = '00:00:00';
  $('interrupt').classList.add('hidden');
  player.src({ src: data.video, type: 'video/mp4' });
  renderPoints();
  const restored = await inSessionController.restore(data.courseId);
  const postSession = await postSessionController.restore(data.courseId);
  if (postSession.restored && postSession.completed) {
    preSessionController.hide();
    inSessionController.hide();
    addBubble('assistant', '上次课后的学习总结已生成，右侧可以查看。');
  } else if (postSession.restored && postSession.verification) {
    preSessionController.hide();
    inSessionController.hide();
    addBubble('assistant', '已恢复上次的课后复盘，继续完成验证吧。');
  } else if (restored.restored) {
    preSessionController.hide();
    addBubble('assistant', '已恢复上次的课程进度和未完成互动。');
  } else {
    await preSessionController.prepare(data.courseId);
  }
}

async function loadSpeechCapabilities() {
  try {
    const response = await fetch('/api/speech/capabilities');
    if (response.ok) return response.json();
  } catch {}
  return { remoteBuffered: false, remoteTTS: false, highWeightEvidenceEnabled: false };
}

function setupVoice(capabilities) {
  const elements = {
    voice: $('voice'),
    cancelRecording: $('voiceCancel'),
    review: $('voiceReview'),
    status: $('voiceStatus'),
    candidate: $('voiceCandidate'),
    reasons: $('voiceReasons'),
    actions: $('voiceActions'),
    confirm: $('voiceConfirm'),
    retry: $('voiceRetry'),
    discard: $('voiceDiscard'),
    question: $('question'),
  };
  if (capabilities.voiceInteractionMode === 'doubao_realtime' && capabilities.realtimeDialog) {
    voiceController = createRealtimeDialogController({
      player,
      available: true,
      elements,
      onListeningStarted: () => inSessionController.listen('start'),
      onListeningCancelled: () => inSessionController.listen('cancel'),
      onUserText: text => addBubble('user', text),
      onAssistantText: text => addBubble('assistant', text),
    });
    $('question').addEventListener('input', () => { speechInputMetadata = undefined; });
    return;
  }
  voiceController = createLiveASRController({
    player,
    remoteAvailable: Boolean(capabilities.remoteBuffered),
    remoteStreaming: Boolean(capabilities.remoteStreaming),
    highWeightEvidenceEnabled: Boolean(capabilities.highWeightEvidenceEnabled),
    elements,
    onListeningStarted: () => inSessionController.listen('start'),
    onListeningCancelled: () => inSessionController.listen('cancel'),
    onConfirmed: metadata => { speechInputMetadata = metadata; },
  });
  $('question').addEventListener('input', () => { speechInputMetadata = undefined; });
}

function setupTTS(capabilities) {
  ttsController = createTTSController({ remoteAvailable: Boolean(capabilities.remoteTTS) });
}

async function boot() {
  const catalogResponse = await fetch('/api/courses');
  const catalog = await catalogResponse.json();
  if (!catalogResponse.ok) throw new Error(catalog.error || '课程目录加载失败');
  for (const course of catalog.courses) {
    const option = document.createElement('option');
    option.value = course.courseId;
    option.textContent = course.title;
    $('courseSelect').appendChild(option);
  }

  player = videojs('player', { controls: true, fluid: true });
  player.on('timeupdate', updateTime);
  inSessionController = createInSessionController({
    player,
    elements: {
      phase: $('sessionPhase'), interaction: $('inSessionInteraction'),
      text: $('inSessionText'), failure: $('inSessionFailure'),
      practice: $('inSessionPractice'), practicePrompt: $('practicePrompt'),
      practiceAnswer: $('practiceAnswer'), practiceSubmit: $('practiceSubmit'),
      hint: $('practiceHint'), review: $('interactionReview'), resume: $('interactionResume'),
    },
    onTutorText: text => addBubble('assistant', text),
    onError: error => addBubble('assistant', `课中状态同步失败：${error.message}`),
  });
  preSessionController = createPreSessionController({
    player,
    elements: {
      root: $('preSession'), status: $('preSessionStatus'), content: $('preSessionContent'),
      focus: $('preSessionFocus'), interventions: $('preSessionInterventions'),
      postGoals: $('preSessionPostGoals'), warmup: $('preSessionWarmup'),
      warmupList: $('preSessionWarmupList'), start: $('preSessionStart'), retry: $('preSessionRetry'),
    },
    onStarted: sessionId => inSessionController.activate(sessionId, data.courseId),
  });
  postSessionController = createPostSessionController({
    elements: {
      root: $('postSession'), status: $('postSessionStatus'), phase: $('postSessionPhase'),
      items: $('postSessionItems'), failure: $('postSessionFailure'),
      practice: $('postSessionPractice'), practicePrompt: $('postSessionPrompt'),
      practiceCriteria: $('postSessionCriteria'), practiceAnswer: $('postSessionAnswer'),
      practiceSubmit: $('postSessionSubmit'), practiceSkip: $('postSessionSkip'),
      practiceNext: $('postSessionNext'), hint: $('postSessionHint'),
      judgment: $('postSessionJudgment'),
      summary: $('postSessionSummary'), summaryText: $('postSessionSummaryText'),
      suggestions: $('postSessionSuggestions'), finish: $('postSessionFinish'),
    },
    onError: error => addBubble('assistant', `课后状态同步失败：${error.message}`),
  });
  player.on('ended', () => {
    const inSession = inSessionController.state;
    if (!inSession?.sessionId) return;
    const postSession = postSessionController.state;
    if (postSession && (postSession.completed || postSession.verification)) return;
    postSessionController.begin(inSession.sessionId)
      .then(() => {
        inSessionController.hide();
        inSessionController.cancel();
      })
      .catch(error => addBubble('assistant', `课后复盘启动失败：${error.message}`));
  });

  $('courseSelect').onchange = () => {
    loadCourse($('courseSelect').value).catch(error => addBubble('assistant', `课程切换失败：${error.message}`));
  };
  $('send').onclick = () => ask($('question').value);
  $('question').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void ask($('question').value);
    }
  });
  $('askAtTime').onclick = () => {
    speechInputMetadata = undefined;
    $('question').value = `我不懂视频在 ${fmt(player.currentTime())} 这里讲的内容，请先判断我卡在哪里。`;
    $('question').focus();
  };
  $('interactionReview').onclick = () => {
    inSessionController.review(currentPoint?.mediaSegmentId)
      .catch(error => addBubble('assistant', `无法回看：${error.message}`));
  };
  $('startCoach').onclick = () => {
    inSessionController.practice().catch(error => addBubble('assistant', `无法开始练习：${error.message}`));
  };
  document.querySelectorAll('[data-action]').forEach(button => {
    button.onclick = () => {
      const action = button.dataset.action;
      if (action === 'resume') $('interactionResume').click();
      else if (action === 'quiz') {
        inSessionController.practice().catch(error => addBubble('assistant', `无法开始练习：${error.message}`));
      } else {
        void ask('请换一种更简单、更直观的方式解释当前知识点。');
      }
    };
  });

  const capabilities = await loadSpeechCapabilities();
  setupTTS(capabilities);
  setupVoice(capabilities);
  await loadCourse(catalog.defaultCourseId);
  addBubble('assistant', '你好！课程开始后，你可以随时用文字或语音提问。');
}

boot().catch(error => addBubble('assistant', `课程加载失败：${error.message}`));
