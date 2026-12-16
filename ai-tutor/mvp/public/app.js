import { createInSessionController } from './in-session.js';
import { createLiveASRController } from './live-asr.js';
import { createRealtimeDialogController } from './realtime-dialog.js';
import { createPostSessionController } from './post-session.js';
import { createPreSessionController } from './pre-session.js';
import { createTTSController } from './tts.js';
import { createSpokenStream } from './spoken-stream.js';
import { createCourseTree } from './course-tree.js';

let data;
let player;
let currentPoint;
let speechInputMetadata;
let voiceController;
let ttsController;
let preSessionController;
let inSessionController;
let postSessionController;
let asrController;
let realtimeController;
let spokenAnswer;
let answerBubble;
let answerPending = false;
let closingAssistant = false;
let resumeOnClose = false;
let automaticDialog = false;
let dialogAnswered = false;
let uiGeneration = 0;
let assistantPage = 'main';
let conversation = 0;
let courseTree;
let courseLoadGeneration = 0;
const mockQuestionsShown = new Set();

function showAssistantError(message) {
  $('assistantError').textContent = message;
  $('assistantError').classList.remove('hidden');
}

function showAssistantPage(page = 'main') {
  assistantPage = page;
  const main = page === 'main';
  const quiz = automaticDialog;
  $('assistantDialog').dataset.mode = quiz ? 'quiz' : 'discussion';
  $('assistantDialog').dataset.page = page;
  $('assistantTitle').textContent = main ? (quiz ? '课堂小测' : '和老师聊聊') : ({ questions: '历史问题', chats: '聊天记录', more: '家长工具' }[page]);
  $('assistantBack').classList.toggle('hidden', main);
  $('assistantMore').classList.toggle('hidden', page !== 'more');
  document.querySelector('.assistant-dialog .composer').classList.toggle('hidden', !main);
  $('assistantContinue').classList.toggle('hidden', !main);
  $('assistantHint').textContent = main && !quiz ? '有什么想和老师聊聊？'
    : page === 'questions' || page === 'chats' ? '本次打开课程后的记录' : '';
  $('assistantContinue').textContent = quiz && !dialogAnswered ? '跳过并继续视频' : '继续视频';
  let visible = 0;
  for (const bubble of $('chat').children) {
    const show = main ? bubble.dataset.conversation === String(conversation) && bubble.dataset.kind !== 'notice'
      : page === 'questions' ? bubble.dataset.kind === 'quiz'
      : page === 'chats' ? bubble.dataset.kind === 'discussion' : false;
    bubble.classList.toggle('hidden', !show);
    if (show) visible++;
  }
  $('chat').classList.toggle('hidden', !visible);
  $('assistantEmpty').classList.toggle('hidden', main || page === 'more' || visible > 0);
}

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

function addBubble(role, text, { notice = false, question = false } = {}) {
  const element = document.createElement('div');
  element.className = `bubble ${role === 'user' ? 'user' : 'ai'}`;
  element.dataset.conversation = String(conversation);
  element.dataset.kind = notice ? 'notice' : automaticDialog ? 'quiz' : 'discussion';
  element.classList.toggle('quiz-question', question);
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
      speak.textContent = '朗读';
      speak.title = '朗读这段回答';
      speak.disabled = true;
      ttsStatus.textContent = '语音尚未就绪';
    }
  }
  $('chat').scrollTop = $('chat').scrollHeight;
  showAssistantPage(assistantPage);
  return { element, content, button: speak, status: ttsStatus };
}

function openAssistant(automatic = false) {
  if (data?.mode === 'mock') return;
  if (closingAssistant) return;
  if (!$('assistantDialog').open) {
    resumeOnClose = automatic || !player.paused();
    automaticDialog = automatic;
    dialogAnswered = false;
    conversation += 1;
    $('keyboardInput').classList.add('hidden');
    $('keyboardToggle').setAttribute('aria-expanded', 'false');
    $('assistantError').classList.add('hidden');
    $('assistantDialog').showModal();
    $('assistantLauncher').setAttribute('aria-expanded', 'true');
    player.pause();
    showAssistantPage();
  }
}

function stopSpeech() {
  spokenAnswer?.cancel();
  spokenAnswer = undefined;
  ttsController?.cancel();
  $('speechStatus').textContent = '';
}

async function closeAssistant(forceContinue = false) {
  if (closingAssistant) return;
  closingAssistant = true;
  uiGeneration += 1;
  const playback = forceContinue || resumeOnClose;
  stopSpeech();
  voiceController?.cancel();
  answerPending = false;
  try {
    await inSessionController.dismiss({ playback, skipped: forceContinue && automaticDialog && !dialogAnswered });
    if (playback && !postSessionController.state?.verification && !postSessionController.state?.completed) await player.play();
    else player.pause();
    $('assistantDialog').close();
    $('assistantLauncher').setAttribute('aria-expanded', 'false');
    $('assistantLauncher').focus();
  } catch (error) {
    showAssistantError(`暂时无法结束互动：${error.message}`);
  } finally { closingAssistant = false; }
}

function startSpokenAnswer(bubble = addBubble('assistant', '')) {
  stopSpeech();
  const run = createSpokenStream({
    onText: text => {
      bubble.content.textContent = text;
      $('chat').scrollTop = $('chat').scrollHeight;
    },
    onStatus: text => { bubble.status.textContent = text; $('speechStatus').textContent = text === '正在朗读' ? text : ''; },
    onDone: text => ttsController.attach({ button: bubble.button, status: bubble.status, text, textElement: bubble.content }),
  });
  bubble.button.textContent = '停止朗读';
  bubble.button.title = '停止朗读';
  bubble.button.onclick = () => run.mute();
  spokenAnswer = run;
  return run;
}

function speakTutor(text, question = false) {
  if (!text || closingAssistant) return;
  openAssistant();
  if (question) {
    automaticDialog = true;
    dialogAnswered = false;
    conversation += 1;
    showAssistantPage();
  }
  const run = startSpokenAnswer(addBubble('assistant', '', { question }));
  run.push(text);
  run.finish();
}

function handleAnswerStream(event) {
  if (closingAssistant) return;
  if (event.type === 'start') {
    $('assistantError').classList.add('hidden');
    answerPending = true;
    answerBubble = addBubble('assistant', '');
    startSpokenAnswer(answerBubble);
    $('speechStatus').textContent = '老师正在思考…';
  } else if (event.type === 'reset') {
    startSpokenAnswer(answerBubble);
    answerBubble.content.textContent = '';
  } else if (event.type === 'delta') {
    spokenAnswer?.push(event.text);
  } else if (event.type === 'complete') {
    answerPending = false;
    const interaction = event.state?.activeInteraction;
    if (interaction?.failureCode) {
      stopSpeech();
      answerBubble.status.textContent = '回答未完成，请重试或关闭';
      showAssistantError('回答未完成，请重试或关闭。');
      return;
    }
    const text = interaction?.text || '';
    if (!spokenAnswer || spokenAnswer.text !== text) {
      startSpokenAnswer(answerBubble).push(text);
    }
    spokenAnswer.finish();
  }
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
  openAssistant();
  const token = uiGeneration;
  const speechInput = speechInputMetadata;
  speechInputMetadata = undefined;
  addBubble('user', text);
  $('question').value = '';
  try {
    if (answerPending) {
      stopSpeech();
      await inSessionController.dismiss({ playback: false });
      answerPending = false;
    }
    if (postSessionController.state?.verification?.current && !postSessionController.state.verification.current.answered) {
      await postSessionController.submit(text, speechInput);
      if (token === uiGeneration) speakTutor('你的回答已记录，可以继续下一题。');
    } else {
      const intent = $('inputIntent').value;
      await inSessionController.ask(text, speechInput, intent);
      if (intent === 'answer' && token === uiGeneration) {
        $('inputIntent').value = 'message';
        speakTutor('你的回答已记录。可以继续讨论，也可以再答一次。');
      }
    }
    if (token === uiGeneration) {
      const original = inSessionController.state?.dialogue?.originalQuestion;
      dialogAnswered = original ? original.status === 'answered' : true;
      showAssistantPage(assistantPage);
    }
  } catch (error) {
    if (token === uiGeneration && error.name !== 'AbortError') {
      stopSpeech();
      answerPending = false;
      showAssistantError(`提问失败：${error.message}`);
    }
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
  if (!data) return;
  const time = player.currentTime();
  $('currentTime').textContent = fmt(time);
  const point = pointAt(time);
  if (point) setPoint(point);
  const segment = [...data.transcript].reverse().find(item => time >= item.start && time <= item.end);
  $('subtitle').textContent = segment?.text || '播放后显示当前字幕。';
  if (data.mode === 'mock') {
    for (const [index, question] of data.questions.entries()) {
      if (time < question.at || time >= question.at + 10) { mockQuestionsShown.delete(index); continue; }
      if (!player.paused() && !mockQuestionsShown.has(index)) {
        mockQuestionsShown.add(index);
        player.pause();
        $('mockQuestionText').textContent = question.question;
        $('mockQuestion').classList.remove('hidden');
      }
    }
  }
}

async function loadCourse(courseId) {
  const generation = ++courseLoadGeneration;
  const playerEmpty = $('playerEmpty');
  playerEmpty.hidden = true;
  uiGeneration += 1;
  stopSpeech();
  $('assistantDialog').close();
  $('assistantLauncher').setAttribute('aria-expanded', 'false');
  voiceController?.cancel();
  ttsController?.cancel();
  preSessionController?.cancel();
  inSessionController?.cancel();
  postSessionController?.cancel();
  player.pause();
  data = undefined;
  mockQuestionsShown.clear();
  $('mockQuestion').classList.add('hidden');
  speechInputMetadata = undefined;
  const isMock = courseId.startsWith('library:');
  const videoId = isMock ? courseId.slice('library:'.length) : undefined;
  let next;
  try {
    const response = await fetch(isMock ? `/api/library/preview?id=${encodeURIComponent(videoId)}` : `/api/course?courseId=${encodeURIComponent(courseId)}`);
    next = await response.json();
    if (!response.ok) throw new Error(next.error || '课程加载失败');
  } catch (error) {
    if (generation !== courseLoadGeneration) return;
    playerEmpty.hidden = Boolean(player.currentSrc());
    throw error;
  }
  if (generation !== courseLoadGeneration) return;
  if (isMock) {
    const title = courseTree.find(courseId)?.name || next.inspect.title;
    const extension = title.split('.').pop().toLowerCase();
    next = {
      mode: 'mock', courseId, title,
      video: `/media/library?id=${encodeURIComponent(videoId)}`,
      videoType: ({ webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo' })[extension] || 'video/mp4',
      transcript: next.transcript.segments,
      points: next.concepts.concepts.map(point => ({ ...point, video_start: fmt(point.start), video_end: fmt(point.end) })),
      questions: next.timeline.questions,
    };
  }
  data = next;
  courseTree.select(courseId);
  history.replaceState(null, '', isMock ? `/?libraryVideo=${encodeURIComponent(videoId)}` : `/?courseId=${encodeURIComponent(courseId)}`);
  $('mockCourseNote').classList.toggle('hidden', !isMock);
  $('assistantLauncher').classList.toggle('hidden', isMock);
  $('askAtTime').disabled = isMock;
  $('modeBadge').textContent = isMock ? '模拟课程' : '课程学习';
  $('courseSwitchError').classList.add('hidden');
  currentPoint = undefined;
  $('chat').innerHTML = '';
  $('courseTitle').textContent = data.title;
  $('contextLabel').textContent = '等待课程开始';
  $('subtitle').textContent = '播放后显示当前字幕。';
  $('currentTime').textContent = '00:00:00';
  $('interrupt').classList.add('hidden');
  player.src({ src: data.video, type: data.videoType || 'video/mp4' });
  renderPoints();
  if (isMock) {
    preSessionController.hide();
    inSessionController.hide();
    return;
  }
  const restored = await inSessionController.restore(data.courseId);
  if (generation !== courseLoadGeneration) return;
  const postSession = await postSessionController.restore(data.courseId);
  if (generation !== courseLoadGeneration) return;
  if (postSession.restored && postSession.completed) {
    preSessionController.hide();
    inSessionController.hide();
    addBubble('assistant', '上次课后的学习总结已生成，可以在助手中查看。', { notice: true });
  } else if (postSession.restored && postSession.verification) {
    preSessionController.hide();
    inSessionController.hide();
    addBubble('assistant', '已恢复上次的课后复盘，继续完成验证吧。', { notice: true });
  } else if (restored.restored) {
    preSessionController.hide();
    addBubble('assistant', '已恢复上次的课程进度和未完成互动。', { notice: true });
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
  const listeningStarted = async () => {
    openAssistant();
    stopSpeech();
    if (answerPending || inSessionController.state?.phase === 'learner_question') {
      await inSessionController.dismiss({ playback: false });
      answerPending = false;
    }
    if (!postSessionController.state?.verification) await inSessionController.listen('start');
  };
  const listeningCancelled = async () => {
    if (!closingAssistant && !postSessionController.state?.verification) {
      await inSessionController.listen('cancel');
      if ($('assistantDialog').open) player.pause();
    }
  };
  asrController = createLiveASRController({
    player,
    remoteAvailable: Boolean(capabilities.remoteBuffered),
    idleLabel: '开始说',
    stopLabel: '停止录音',
    remoteStreaming: Boolean(capabilities.remoteStreaming),
    highWeightEvidenceEnabled: Boolean(capabilities.highWeightEvidenceEnabled),
    elements,
    onListeningStarted: listeningStarted,
    onListeningCancelled: listeningCancelled,
    onConfirmed: metadata => {
      speechInputMetadata = metadata;
      queueMicrotask(() => { void ask(metadata.finalText); });
    },
  });
  if (capabilities.voiceInteractionMode === 'doubao_realtime' && capabilities.realtimeDialog) {
    let realtimeBubble;
    realtimeController = createRealtimeDialogController({
      player,
      available: true,
      idleLabel: '开始说',
      stopLabel: '停止对话',
      elements,
      onListeningStarted: async () => { realtimeBubble = undefined; await listeningStarted(); },
      onListeningCancelled: listeningCancelled,
      onUserText: text => addBubble('user', text),
      onAssistantProgress: text => {
        realtimeBubble ||= addBubble('assistant', '');
        realtimeBubble.content.textContent = text;
      },
      onAssistantText: text => {
        realtimeBubble ||= addBubble('assistant', '');
        realtimeBubble.content.textContent = text;
        ttsController.attach({ button: realtimeBubble.button, status: realtimeBubble.status, text, textElement: realtimeBubble.content });
      },
    });
  }
  voiceController = asrController;
  $('voice').onclick = () => {
    if (!['listening', 'starting', 'processing', 'draining'].includes(voiceController.getState().phase)) {
      const answering = automaticDialog || inSessionController.state?.activeInteraction?.assessment || postSessionController.state?.verification;
      voiceController = answering ? asrController : (realtimeController || asrController);
    }
    void voiceController.start();
  };
  $('voiceCancel').onclick = () => voiceController.cancel();
  $('question').addEventListener('input', () => {
    if (speechInputMetadata) speechInputMetadata = { ...speechInputMetadata,
      finalText: $('question').value, corrected: $('question').value !== speechInputMetadata.originalText };
  });
}

function setupTTS(capabilities) {
  ttsController = createTTSController({
    remoteAvailable: Boolean(capabilities.remoteTTS),
    playLabel: '朗读',
    stopLabel: '停止朗读',
  });
}

async function boot() {
  const setCourseNavigation = expanded => {
    $('courseNavigation').hidden = !expanded;
    document.querySelector('main.layout').classList.toggle('course-navigation-collapsed', !expanded);
    $('toggleCourseTree').setAttribute('aria-expanded', String(expanded));
    $('toggleCourseTree').textContent = expanded ? '收起播放目录' : '播放目录';
  };
  $('toggleCourseTree').onclick = () => setCourseNavigation($('courseNavigation').hidden);
  $('openCourseTree').onclick = () => {
    setCourseNavigation(true);
    $('refreshCourseTree').focus();
  };
  $('collapseCourseTree').onclick = () => {
    setCourseNavigation(false);
    $('toggleCourseTree').focus();
  };
  const catalogResponse = await fetch('/api/courses');
  const catalog = await catalogResponse.json();
  if (!catalogResponse.ok) throw new Error(catalog.error || '课程目录加载失败');

  player = videojs('player', {
    controls: true,
    fluid: true,
    preferFullWindow: true,
    playbackRates: [0.5, 0.75, 1, 1.25, 1.5, 2],
  });
  const assistantDialog = $('assistantDialog');
  const assistantLauncher = $('assistantLauncher');
  const syncAssistantFullscreen = () => {
    const host = document.fullscreenElement || document.webkitFullscreenElement || (player.isFullWindow ? player.el() : document.body);
    if (assistantLauncher.parentElement !== host) host.append(assistantLauncher);
    if (!assistantDialog.open && assistantDialog.parentElement !== host) host.append(assistantDialog);
  };
  document.addEventListener('fullscreenchange', syncAssistantFullscreen);
  document.addEventListener('webkitfullscreenchange', syncAssistantFullscreen);
  player.on('enterFullWindow', syncAssistantFullscreen);
  player.on('exitFullWindow', syncAssistantFullscreen);
  assistantDialog.addEventListener('close', syncAssistantFullscreen);
  player.on('timeupdate', updateTime);
  inSessionController = createInSessionController({
    player,
    elements: {
      phase: $('sessionPhase'), interaction: $('inSessionInteraction'),
      text: $('inSessionText'), failure: $('inSessionFailure'),
      practice: $('inSessionPractice'), practicePrompt: $('practicePrompt'),
      practiceAnswer: $('practiceAnswer'), practiceSubmit: $('practiceSubmit'),
      hint: $('practiceHint'), review: $('interactionReview'), resume: $('interactionResume'),
      inputOptions: $('dialogueInputOptions'), inputIntent: $('inputIntent'), returnToQuestion: $('returnToQuestion'),
      dialogueResolve: $('dialogueResolve'), dialogueDefer: $('dialogueDefer'), dialogueHistory: $('dialogueHistory'),
      dialogueRestore: $('dialogueRestore'),
    },
    onTutorText: (text, interaction) => speakTutor(text, interaction.phase === 'practice' || (interaction.kind === 'planned_intervention' && !dialogAnswered)),
    onInteraction: interaction => {
      openAssistant(interaction.kind === 'planned_intervention');
    },
    onAnswerStream: handleAnswerStream,
    onError: error => showAssistantError(`课中状态同步失败：${error.message}`),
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
    onError: error => showAssistantError(`课后状态同步失败：${error.message}`),
    onPrompt: text => { openAssistant(true); speakTutor(text, true); },
  });
  player.on('ended', () => {
    const inSession = inSessionController.state;
    if (!inSession?.sessionId) return;
    const postSession = postSessionController.state;
    if (postSession && (postSession.completed || postSession.verification)) return;
    postSessionController.begin(inSession.sessionId)
      .then(() => {
        openAssistant(true);
        inSessionController.hide();
        inSessionController.cancel();
      })
      .catch(error => addBubble('assistant', `课后复盘启动失败：${error.message}`));
  });

  $('assistantLauncher').onclick = () => {
    openAssistant();
    if (inSessionController.state?.sessionId) inSessionController.dialogue('open').catch(error => showAssistantError(error.message));
  };
  const dialogueAction = async (action, dialogueId) => {
    uiGeneration += 1;
    stopSpeech();
    voiceController?.cancel();
    answerPending = false;
    if (action !== 'return_to_question') {
      automaticDialog = false;
      dialogAnswered = false;
      conversation += 1;
    }
    try {
      await inSessionController.dialogue(action, dialogueId);
      $('inputIntent').value = 'message';
      showAssistantPage();
    } catch (error) { showAssistantError(error.message); }
  };
  $('returnToQuestion').onclick = () => { void dialogueAction('return_to_question'); };
  $('dialogueNew').onclick = () => { void dialogueAction('new_topic'); };
  $('dialogueResolve').onclick = () => { void dialogueAction('resolve'); };
  $('dialogueDefer').onclick = () => { void dialogueAction('defer'); };
  $('dialogueRestore').onclick = () => { void dialogueAction('open', $('dialogueHistory').value); };
  $('assistantBack').onclick = () => showAssistantPage();
  $('questionHistory').onclick = () => showAssistantPage('questions');
  $('chatHistory').onclick = () => showAssistantPage('chats');
  $('assistantMoreButton').onclick = () => showAssistantPage('more');
  if ($('togglePreSession')) {
    $('togglePreSession').onclick = () => {
      $('preSession').classList.toggle('hidden');
      const menu = $('togglePreSession').closest('details');
      if (menu) menu.open = false;
    };
  }
  $('assistantClose').onclick = () => { void closeAssistant(); };
  $('assistantContinue').onclick = () => { void closeAssistant(true); };
  assistantDialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') event.stopPropagation();
  });
  $('assistantDialog').addEventListener('cancel', event => { event.preventDefault(); void closeAssistant(); });
  $('assistantDialog').addEventListener('click', event => {
    if (event.target === $('assistantDialog')) {
      const bounds = $('assistantDialog').getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) void closeAssistant();
    }
  });
  $('keyboardToggle').onclick = () => {
    const expanded = $('keyboardToggle').getAttribute('aria-expanded') !== 'true';
    $('keyboardToggle').setAttribute('aria-expanded', String(expanded));
    $('keyboardInput').classList.toggle('hidden', !expanded);
    if (expanded) $('question').focus();
  };
  $('interactionResume').onclick = () => { void closeAssistant(true); };

  const reportCourseError = error => {
    $('courseSwitchError').textContent = error.message;
    $('courseSwitchError').classList.remove('hidden');
  };
  courseTree = createCourseTree({
    root: $('courseTree'), courses: catalog.courses,
    onSelect: id => { void loadCourse(id).catch(reportCourseError); },
  });
  const refreshCourses = () => courseTree.refresh().catch(reportCourseError);
  $('refreshCourseTree').onclick = refreshCourses;
  window.addEventListener('focus', refreshCourses);
  setInterval(() => { if (!document.hidden) void refreshCourses(); }, 5000);
  $('mockContinue').onclick = () => {
    $('mockQuestion').classList.add('hidden');
    player.play().catch(reportCourseError);
  };
  $('send').onclick = () => ask($('question').value);
  $('question').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void ask($('question').value);
    }
  });
  $('askAtTime').onclick = () => {
    openAssistant();
    $('keyboardInput').classList.remove('hidden');
    $('keyboardToggle').setAttribute('aria-expanded', 'true');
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
      showAssistantPage();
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
  await refreshCourses();
  const params = new URLSearchParams(location.search);
  const requested = params.has('libraryVideo') ? `library:${params.get('libraryVideo')}` : params.get('courseId');
  const initial = requested || catalog.defaultCourseId || courseTree.firstPlayable;
  if (initial) await loadCourse(initial).catch(reportCourseError);
  else {
    preSessionController.hide();
    player.controls(false);
    $('courseTitle').textContent = '请从课程库添加视频';
    $('assistantLauncher').classList.add('hidden');
    $('playerEmpty').hidden = false;
  }
}

boot().catch(error => addBubble('assistant', `课程加载失败：${error.message}`));
