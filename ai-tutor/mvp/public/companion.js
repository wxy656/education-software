import {
  createCameraMediaSource, createScreenCaptureMediaSource, createWebPlayerMediaSource,
} from '/browser-media-sources.js';
import { createVisualContextBuffer } from '/visual-buffer.js';
import { createLiveASRController } from '/live-asr.js';
import { createTTSController } from '/tts.js';
import { readEvents } from './event-stream.js';
import { createSpokenStream } from './spoken-stream.js';
import { createRealtimeCompanionEngine, encodeFrame } from '/companion-realtime.js';
import {
  createCompanionStageController, findDueCheckpoint, shouldEnterPostWatchWrapUp,
  shouldMuteMicDuringPlayback, showPostWatchBanner,
} from './companion-stage.js';
import {
  formatAnchorHuman, formatCardTitle, formatContent, formatLanguagePolicy, formatOffset, formatPhrase, formatTrack,
} from './workspace-labels.js';
import { updateWorkspaceNav } from './workspace-nav.js';
import { button, el, get, icon, minutesLabel, overviewRequest, phrases, trackPill } from './workspace-ui.js';

const $ = id => document.getElementById(id);
const video = $('media');
const setupForm = $('setupForm');
const sourceLabels = {
  web_player: '本地视频',
  screen_capture: '共享屏幕',
  camera: '摄像头',
};
const sourceDescriptions = {
  web_player: '边看课程或本地视频，边和老师聊画面里的内容。',
  screen_capture: '共享一个窗口或屏幕，边看边聊。',
  camera: '和老师一起看镜头里的课本、作业或电视画面。',
};
const readinessLabels = { ready: '可用', experimental: '实验版', coming_soon: '完善中' };
const modeLabels = { planned: '备课伴学', adhoc: '随心伴学' };
const demoHints = [
  '回想视频刚才那一段，题目问的是哪一处内容？',
  '先找出一个确定的细节，想想它和这道题有什么关系。',
  '试着用自己的话说说你想到的第一步。',
];
const setupKey = 'companion-last-setup';
const proactiveLabels = { off: '仅提问时答', gentle: '轻声提醒', active: '适时引导' };
const nextProactiveMode = { off: 'gentle', gentle: 'active', active: 'off' };
const launchParams = new URLSearchParams(window.location.search);
let requestedAnchor = readAnchor();
let bootstrap;
let session;
let source;
let visualBuffer;
let videoUrl;
let questionRequest;
let voice;
let listening = false;
let tts;
let speaking;
let realtime;
let realtimeStatus;
let realtimeHint;
let view = 'setup';
let workbenchView = 'setup';

const stageController = createCompanionStageController({
  elements: { practiceCard: $('stagePractice'), clipCard: $('stageAudioClip') },
  onBlackboard: showCard,
  onSuggestResume: reason => { $('stageStatus').textContent = reason || '想好了，可以继续看视频。'; },
  onStaySilent: () => { $('teacherStatus').textContent = '静等自主拼读中…'; },
  onPrewarmProgress: updatePrewarm,
  onPrewarmReady: acceptPrewarm,
  onObservationRecorded: () => { $('stageStatus').textContent = '老师已记下学习观察。'; },
  onPracticeAnswered: ({ item, isCorrect }) => {
    session.turns.push({ role: 'director', event: 'attempt', questionId: item.itemId,
      text: `${item.prompt}（${isCorrect ? '答对' : '答错'}）` });
  },
  submitEvidence: report => request('/api/learner/evidence', report),
});

async function launchStageTool(name, args) {
  try {
    const { error, result } = await request('/api/companion/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }, undefined, { 'Mcp-Session-Id': session.alignment.sessionId });
    if (error) throw new Error(error.message);
    if (result.isError) throw new Error(JSON.parse(result.content[0].text).error);
  } catch (error) {
    $('stageStatus').textContent = error.message;
  }
}

function readAnchor() {
  function readOffset(name) {
    const value = launchParams.get(name);
    const offset = Number(value);
    return value?.trim() && Number.isFinite(offset) && offset >= 0 ? offset : undefined;
  }
  const startMs = readOffset('startMs');
  const assetId = launchParams.get('assetId');
  const localRelPath = launchParams.get('sourcePath') ?? undefined;
  if (startMs === undefined && !assetId && !localRelPath) return;
  return {
    startMs, endMs: readOffset('endMs'), assetId, localRelPath,
    printedPage: launchParams.get('printedPage'), pdfPage: launchParams.get('pdfPage'),
  };
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = formatContent(text, '学习内容');
  if (className) element.className = className;
  return element;
}

function fillList(id, entries, empty) {
  $(id).replaceChildren(...(entries.length ? entries : [empty]).map(text => node('li', text)));
}

async function request(path, body, signal, headers) {
  const response = await fetch(path, body === undefined ? { signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(formatContent(data.error, '暂时无法完成，请稍后重试。'));
  return data;
}

function choice(name, value, title, className = 'choice') {
  const label = node('label', '', className);
  const radio = node('input');
  radio.type = 'radio';
  radio.name = name;
  radio.value = value;
  const heading = node('span', '', className === 'source-option' ? 'source-head' : '');
  if (className === 'choice') label.append(radio, node('span', title));
  else {
    heading.append(radio, node('span', title));
    label.append(heading);
  }
  return label;
}

function selectChoice(name, value) {
  const input = [...setupForm.querySelectorAll(`input[name="${name}"]`)].find(option => option.value === value);
  if (input) input.checked = true;
}

function selected(name) {
  return setupForm.querySelector(`input[name="${name}"]:checked`).value;
}

function selectedCourse() {
  return bootstrap.courses.find(({ courseId }) => courseId === $('course').value);
}

function selectedSlot() {
  return bootstrap.stageSlots?.find(slot => slot.slotId === $('stageSlot').value);
}

function showSetupFields() {
  const inputKind = selected('source');
  const web = inputKind === 'web_player';
  const hasSlots = Boolean(bootstrap.stageSlots?.length);
  const hasCourses = web && bootstrap.courses.length > 0;
  $('planned').disabled = !hasSlots && !hasCourses;
  $('slotField').hidden = !hasSlots;
  if (bootstrap.courses.length) $('stageSlot').lastElementChild.disabled = !web;
  if (hasSlots && !web && !selectedSlot()) $('stageSlot').value = bootstrap.stageSlots[0].slotId;
  const slot = selectedSlot();
  $('courseField').hidden = !hasCourses || Boolean(slot);
  $('courseOutline').hidden = $('courseField').hidden;
  const course = !slot && selectedCourse();
  if ($('planned').disabled) $('adhoc').checked = true;
  const planned = $('planned').checked;
  $('plannedFields').hidden = !planned;
  $('adhocFields').hidden = planned;
  $('fileField').hidden = !web || (planned && Boolean(slot?.mediaUrl || slot?.audioUrl || slot?.pdfUrl || course));
  $('videoFile').required = !$('fileField').hidden;
  $('modeNote').textContent = web
    ? $('planned').disabled ? '当前没有可播放的已预处理课程，可以选择本地视频开始。' : ''
    : bootstrap.engines.realtime_multimodal.supportsVisionFrames
      ? '开启实时通话后，老师会持续听声音和看画面。'
      : bootstrap.inputSources[inputKind].readinessNote;
  $('sceneDescription').textContent = bootstrap.scenePresets[selected('scene')].description;
  if (course) {
    $('lessonOutline').textContent = `本课教案 · ${course.keyPoints.length} 个重点 · ${course.preparedQuestionCount} 道预设题`;
    fillList('lessonPoints', course.keyPoints, '本课暂无重点列表');
  }
}

async function loadSetup() {
  $('retryBootstrap').hidden = true;
  $('setupStatus').textContent = '正在加载伴学配置…';
  try {
    bootstrap = await request('/api/companion/bootstrap');
  } catch (error) {
    $('setupStatus').textContent = `无法加载伴学配置。${error.message}`;
    $('retryBootstrap').hidden = false;
    return;
  }

  $('inputSources').replaceChildren(...Object.entries(bootstrap.inputSources).map(([kind, capability]) => {
    const label = choice('source', kind, sourceLabels[kind], 'source-option');
    const badge = node('span', readinessLabels[capability.readiness], 'badge');
    badge.dataset.readiness = capability.readiness;
    label.firstElementChild.prepend(icon({ web_player: 'play', screen_capture: 'screen', camera: 'camera' }[kind]));
    if (capability.readiness !== 'ready') label.firstElementChild.append(badge);
    label.append(node('span', sourceDescriptions[kind], 'muted'));
    return label;
  }));
  $('scenePresets').replaceChildren(...Object.entries(bootstrap.scenePresets).map(([kind, { title }]) =>
    choice('scene', kind, title),
  ));
  $('course').replaceChildren(...bootstrap.courses.map(({ courseId, title }) => new Option(formatContent(title, '已备课视频'), courseId)));
  const workId = launchParams.get('workId');
  const checkinId = launchParams.get('checkinId') || undefined;
  let paper;
  if (workId) {
    const slotId = launchParams.get('slotId');
    const atomId = launchParams.get('atomId') || undefined;
    const slots = bootstrap.stageSlots ??= [];
    paper = slots.find(slot => slot.slotId === slotId)
      ?? slots.find(slot => slot.workId === workId && slot.atomId === atomId);
    if (!paper) {
      paper = { slotId: slotId || `paper:${workId}`, workId, atomId, seriesId: launchParams.get('seriesId') || 'paper_book',
        subjectId: 'english', title: launchParams.get('title') || workId, syntheticPaperTarget: true };
      slots.unshift(paper);
    }
    if (checkinId) paper.checkinId = checkinId;
  }
  $('stageSlot').replaceChildren(
    ...(bootstrap.stageSlots ?? []).map(slot => new Option(
      [formatTrack(slot.seriesId), formatContent(slot.title),
        slot.postVideoCheckCount > 0 && `${slot.postVideoCheckCount} 道收口题`].filter(Boolean).join(' · '), slot.slotId)),
    ...(bootstrap.courses.length ? [new Option('使用已预处理课程', '')] : []),
  );
  $('tutorProfileSelect').replaceChildren(
    new Option(`默认老师 · ${formatContent(bootstrap.tutorProfile.title, 'AI 老师')}`, ''),
    ...(bootstrap.tutorProfiles ?? []).map(({ id, title }) => new Option(formatContent(title, 'AI 老师'), id)),
  );
  $('languagePolicySelect').replaceChildren(
    new Option('跟随默认', ''),
    ...(bootstrap.languagePolicies ?? []).map(policy => new Option(formatLanguagePolicy(policy), policy.policyId)),
  );

  let previous;
  try {
    previous = JSON.parse(localStorage.getItem(setupKey));
  } catch {
    // The form still works when browser storage is unavailable.
  }
  selectChoice('source', 'web_player');
  selectChoice('source', previous?.inputKind);
  selectChoice('mode', previous?.mode ?? 'adhoc');
  selectChoice('scene', 'watch_lesson');
  selectChoice('scene', previous?.scenePreset);
  if (bootstrap.stageSlots?.some(slot => slot.slotId === previous?.slotId)) $('stageSlot').value = previous.slotId;
  if (bootstrap.courses.some(({ courseId }) => courseId === previous?.courseId)) {
    $('course').value = previous.courseId;
    $('stageSlot').value = '';
  }
  const linkedCourse = launchParams.get('courseId');
  if (requestedAnchor?.startMs !== undefined) selectChoice('source', 'web_player');
  if (bootstrap.courses.some(({ courseId }) => courseId === linkedCourse)) {
    selectChoice('source', 'web_player');
    selectChoice('mode', 'planned');
    $('course').value = linkedCourse;
    $('stageSlot').value = '';
  }
  if (paper) {
    selectChoice('source', launchParams.get('inputKind'));
    selectChoice('mode', launchParams.get('mode'));
    $('stageSlot').value = paper.slotId;
  }
  const { profileSummary, weakConcepts, effectiveApproaches } = bootstrap.learnerBrief;
  $('learnerProfile').textContent = formatContent(profileSummary, '会根据近期学习情况调整陪学方式。');
  $('weakConcepts').textContent = weakConcepts.map(({ title, note }) => formatContent(`${title}（${note}）`)).filter(Boolean).join('、') || '暂无记录';
  $('effectiveApproaches').textContent = effectiveApproaches.map(value => formatContent(value)).filter(Boolean).join('、') || '暂无记录';
  $('engineNote').textContent = bootstrap.engines.structured_harness.readinessNote || '';
  showSetupFields();
  $('setupControls').disabled = false;
  const anchorLabel = !directLaunch && requestedAnchor && formatAnchorHuman(requestedAnchor);
  $('setupStatus').textContent = paper
    ? `已锁定纸书抽查：《${paper.title}》· 点击「开始伴学」即可进行 3 分钟抽查。`
    : anchorLabel
    ? `来源位置 · ${anchorLabel}${requestedAnchor.startMs !== undefined && $('course').value !== linkedCourse
      ? '。请选择对应课程或本地视频。' : ''}`
    : '';
}

function showView(id) {
  view = id;
  if (id !== 'history') workbenchView = id;
  for (const name of ['setup', 'stage', 'summary', 'history']) $(name).hidden = name !== id;
  $('historyToggle').setAttribute('aria-expanded', String(id === 'history'));
  $(`${id}Title`).focus();
}

function showMediaNote(text) {
  $('mediaNote').textContent = text;
  $('mediaNote').hidden = !text;
}

function playbackMicMuted() {
  return shouldMuteMicDuringPlayback(session?.interactionPolicy, { playing: Boolean(source?.playback) && !video.paused && !video.ended });
}

function syncPlaybackMic() {
  const muted = playbackMicMuted();
  if (muted) voice.cancel();
  $('voice').disabled = muted;
  $('pauseToAsk').hidden = !muted;
  updateTeacherStatus();
}

function updateTeacherStatus() {
  const liveLabels = { watching: '实时陪看中', listening: '在听你说', thinking: '老师在想', speaking: '老师在讲' };
  const muted = playbackMicMuted();
  if (muted) $('voice').disabled = true;
  $('teacherStatus').textContent = muted ? '安静陪看中（播片静音）'
    : realtime ? liveLabels[realtimeStatus] || '正在连接实时通话…' : listening ? '在听你说'
    : questionRequest ? '老师在想' : speaking ? '老师在讲'
    : !$('postWatchBanner').hidden ? '视频看完啦，开始收口互动' : '安静陪看中';
  $('interrupt').hidden = !(listening || questionRequest || speaking || ['thinking', 'speaking'].includes(realtimeStatus));
}

function updateRealtimeControls() {
  const connected = Boolean(realtime?.capabilities);
  $('realtimeToggle').textContent = `实时通话：${connected ? '开启' : realtime ? '连接中…' : '关闭'}`;
  $('realtimeToggle').setAttribute('aria-pressed', String(connected));
  $('voice').hidden = Boolean(realtime);
  $('mute').hidden = !realtime && !bootstrap.speech.remoteTTS && !window.speechSynthesis;
  $('proactive').textContent = `主动开口：${proactiveLabels[connected && realtime.capabilities.supportsProactive
    ? session.proactiveMode : 'off']}`;
  updateTeacherStatus();
}

function detachRealtime(message = '') {
  const engine = realtime;
  realtime = realtimeStatus = realtimeHint = undefined;
  $('realtimeCaption').hidden = true;
  $('proactiveNote').hidden = true;
  $('stageStatus').textContent = message;
  if (!session.endedAt) setQuestionBusy(Boolean(questionRequest));
  updateRealtimeControls();
  return engine;
}

function recordRealtimeHint(question, level) {
  if (level !== question.hintsUsed + 1 || level > question.hintLadder.length) return;
  question.hintsUsed = level;
  recordQuestion(question, 'hint');
  setQuestionBusy(false);
}

function handleRealtimeEvent(event) {
  const current = session.currentQuestion;
  if (event.type === 'status') {
    realtimeStatus = event.status;
    if (event.status === 'listening' || event.status === 'watching') $('realtimeCaption').hidden = true;
    if (event.status === 'listening' && realtimeHint) {
      realtimeHint = undefined;
      setQuestionBusy(false);
    }
    updateTeacherStatus();
    return;
  }
  if (event.type === 'transcript') {
    if (event.role === 'learner') showPendingPrewarm();
    const text = formatContent(event.text);
    const caption = $('realtimeCaption');
    caption.textContent = text;
    caption.hidden = event.final || !text;
    if (!event.final || !text) return;
    const hint = event.role === 'tutor' && realtimeHint;
    addTurn(event.role, text, { questionId: current?.questionId, ...(hint && { hint: true }) });
    if (event.role === 'tutor') stageController.markHintUsed();
    if (hint) {
      realtimeHint = undefined;
      if (current === hint.question) {
        recordRealtimeHint(current, hint.level);
        $('boardHint').textContent = `提示 ${hint.level} · ${text}`;
        $('boardHint').hidden = false;
      }
      setQuestionBusy(false);
    }
    if (current && event.role === 'learner') $('continueVideo').textContent = '继续看视频';
    return;
  }
  if (event.type !== 'tool_proposal') return;
  const { name, payload } = event;
  if (name === 'propose_blackboard_note' && payload.body?.trim()) {
    if (current) {
      $('boardNote').textContent = formatContent(payload.body, '一起看这一段。');
      $('boardNote').hidden = false;
    } else {
      showCard({ kind: 'visual_note', body: payload.body, allowSkip: true }, false);
    }
  } else if (name === 'suggest_resume' && source.playback) {
    $('stageStatus').textContent = '想好了，可以继续看视频。';
  } else if (name === 'report_attempt' && payload.text?.trim()) {
    session.turns.push({ role: 'director', event: 'attempt', text: payload.text, questionId: current?.questionId });
  } else if (name === 'report_hint_used' && current && current.questionId === payload.questionId) {
    recordRealtimeHint(current, payload.level);
  }
}

async function toggleRealtime() {
  if (session.endedAt) return;
  if (realtime) {
    detachRealtime('已切回自动多帧语音/文字伴学。').disconnect();
    return;
  }
  if (bootstrap.engines.realtime_multimodal.readiness !== 'ready') {
    $('stageStatus').textContent = '未配置实时多模态模型，当前使用自动多帧语音/文字伴学。';
    return;
  }
  voice.cancel();
  abortQuestion();
  session.beginPlayback?.();
  const active = session;
  const url = new URL('/api/companion/realtime', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const engine = createRealtimeCompanionEngine({
    wsUrl: url, source, isMicMuted: playbackMicMuted, wrapUp: () => requestWrapUp(active),
  });
  realtime = engine;
  engine.setMuted($('mute').getAttribute('aria-pressed') === 'true');
  $('stageStatus').textContent = '正在连接实时通话，请允许使用麦克风。';
  $('proactiveNote').hidden = true;
  setQuestionBusy(true);
  updateRealtimeControls();
  const fallback = message => {
    detachRealtime(`${formatContent(message, '实时通话已断开。')} 已切回自动多帧语音/文字伴学。`);
  };
  engine.onEvent(event => {
    if (realtime !== engine || active.endedAt) return;
    if (event.type === 'error') fallback(event.message);
    else handleRealtimeEvent(event);
  });
  try {
    const recent = active.turns.filter(turn => turn.role !== 'director' && !turn.demo).slice(-10)
      .map(({ role, text }) => ({ role, text }));
    const recentContext = recent.length ? `本次已经发生的对话，仅供承接上下文：${JSON.stringify(recent)}` : '';
    const instructions = [active.instructions, recentContext].filter(Boolean).join('\n');
    const dynamicSuffix = active.staticPrefix && recentContext
      ? [active.dynamicSuffix, recentContext].filter(Boolean).join('\n')
      : active.dynamicSuffix;
    await engine.start({ ...active.alignment, proactiveSpeaking: active.proactiveMode }, instructions, {
      staticPrefix: active.staticPrefix, dynamicSuffix,
      asrLanguage: active.languagePolicy?.asrLanguage,
    });
    if (realtime !== engine) return;
    setQuestionBusy(false);
    updateRealtimeControls();
    $('stageStatus').textContent = engine.capabilities.supportsVisionFrames ? '' : '实时语音已开启。画面问题也可以切回多帧伴学提问。';
    if (source.playback) syncRealtimePosition(source.playback.getCurrentTimeMs(), true);
    if (active.currentQuestion) presentRealtimeQuestion(active.currentQuestion);
  } catch (error) {
    if (realtime === engine) fallback(error.message);
  }
}

function stopSpeech() {
  speaking?.cancel?.();
  speaking = undefined;
  tts?.cancel();
  updateTeacherStatus();
}

async function speak(text, after, limitMs) {
  if ($('mute').getAttribute('aria-pressed') === 'true') {
    after?.();
    return;
  }
  const run = Symbol();
  speaking = run;
  updateTeacherStatus();
  const deadline = limitMs && setTimeout(() => {
    if (speaking === run) tts.cancel();
  }, limitMs);
  await tts.speak(text);
  clearTimeout(deadline);
  if (speaking !== run) return;
  speaking = undefined;
  updateTeacherStatus();
  after?.();
}

function setupSpeech() {
  const { speech } = bootstrap;
  tts = createTTSController({ remoteAvailable: speech.remoteTTS });
  $('voice').disabled = false;
  const useTranscript = text => {
    listening = false;
    updateTeacherStatus();
    void ask({ text });
  };
  voice = createLiveASRController({
    player: {
      volume(value) {
        if (value === undefined) return video.muted ? 0 : 1;
        // Muting also works on browsers that restrict programmatic volume control.
        video.muted = value === 0;
      },
    },
    elements: {
      voice: $('voice'), cancelRecording: $('voiceCancel'), status: $('stageStatus'),
      review: $('voiceReview'), candidate: $('voiceCandidate'), reasons: $('voiceReasons'),
      actions: $('voiceActions'), confirm: $('voiceConfirm'), retry: $('voiceRetry'),
      discard: $('voiceDiscard'), question: $('question'),
    },
    remoteStreaming: Boolean(speech.remoteStreamingASR),
    remoteAvailable: Boolean(speech.remoteBufferedASR),
    asrLanguage: session.languagePolicy?.asrLanguage,
    languagePolicyId: session.languagePolicy?.policyId,
    idleLabel: '开始说',
    duckVolume: 0,
    onListeningStarted() {
      abortQuestion();
      listening = true;
      updateTeacherStatus();
    },
    onListeningCancelled() {
      listening = false;
      updateTeacherStatus();
    },
    onReview() {
      listening = false;
      updateTeacherStatus();
      $('voiceCandidate').focus();
    },
    onClearTranscript: useTranscript,
    onConfirmed: ({ finalText }) => useTranscript(finalText),
  });
}

function addTurn(role, text, metadata = {}) {
  session.turns.push({ role, text, ...metadata });
  showTurn(role, text);
}

function showTurn(role, text) {
  const turn = node('div', '', 'turn');
  turn.dataset.role = role;
  turn.append(node('strong', role === 'learner' ? '我' : '老师'), node('p', text));
  $('conversation').append(turn);
  $('conversation').scrollTop = $('conversation').scrollHeight;
  return turn;
}

function clearBoard() {
  $('blackboard').hidden = true;
  session.currentQuestion = null;
}

function showCard(card, focus = true) {
  $('boardTitle').textContent = card.title || '小黑板';
  $('boardBody').textContent = formatContent(card.body, '一起看这一段。');
  const image = card.imageUrl ? node('img') : undefined;
  if (image) {
    image.src = card.imageUrl;
    image.alt = '题目配图';
  }
  $('boardImage').replaceChildren(...(image ? [image] : []));
  $('boardImage').hidden = !image;
  $('boardOptions').hidden = !card.options?.length;
  if (card.options?.length) fillList('boardOptions', card.options.map(option => `${option.label} ${option.text}`));
  $('boardHint').hidden = true;
  $('boardNote').hidden = true;
  $('giveHint').hidden = !card.hintProgress;
  $('giveHint').disabled = Boolean(questionRequest);
  $('continueVideo').hidden = !card.allowSkip;
  $('continueVideo').textContent = card.kind === 'prepared_question' ? '跳过继续看' : '收起小黑板';
  $('blackboard').hidden = false;
  if (focus) $('boardTitle').focus();
}

function recordQuestion(question, event) {
  session.turns.push({ role: 'director', text: question.card.body, questionId: question.questionId, event });
}

function presentRealtimeQuestion({ kind, questionId, card, assessmentCriteria, hintLadder }) {
  void realtime?.sendDirective({ kind, questionId, card, assessmentCriteria, hintLadder });
}

function syncRealtimePosition(position, force = false) {
  if (!realtime?.capabilities || (!force && Math.abs(position - session.realtimePosition) < 10_000)) return;
  session.realtimePosition = position;
  void realtime.sendDirective({
    kind: 'update_lesson_position', positionMs: position,
    recentSubtitle: excerptAt(session.transcript, position / 1000)?.slice(0, 600),
  });
}

function checkPosition(position) {
  if (video.paused || video.seeking || session.endedAt) return;
  if (session.currentQuestion) {
    source.playback.pause();
    return;
  }
  syncRealtimePosition(position);
  const checkpoint = findDueCheckpoint(session.interactionPolicy, session.shown, position);
  if (!checkpoint) return;
  const { checkpointId, title, prompt, hintLadder = [], assessmentCriteria, itemId } = checkpoint;
  session.shown.add(checkpointId);
  if (checkpoint.pausePolicy === 'suggest_pause') {
    $('stageStatus').textContent = prompt;
    return;
  }
  source.playback.pause();
  if (itemId) return void launchStageTool('show_practice_item', { itemId });
  const question = session.preparedQuestions.find(q => q.questionId === checkpointId) ?? {
    kind: 'present_prepared_question', questionId: checkpointId, hintLadder, assessmentCriteria,
    card: { kind: 'prepared_question', title, body: prompt, allowSkip: true,
      hintProgress: hintLadder.length ? { used: 0, max: hintLadder.length } : undefined },
  };
  session.currentQuestion = { ...question, hintsUsed: 0 };
  recordQuestion(question, 'presented');
  showCard(question.card);
  if (realtime?.capabilities) presentRealtimeQuestion(question);
}

function showPendingPrewarm() {
  if (session.prewarming && !session.prewarmSkipped) $('prewarmCard').hidden = false;
}

function updatePrewarm(progress) {
  $('prewarmLabel').textContent = progress.label;
  $('prewarmBar').value = progress.percent;
  $('prewarmEta').textContent = progress.etaSec ? `预计还需约 ${progress.etaSec} 秒` : '';
  if (progress.stage === 'failed' || progress.stage === 'ready') {
    session.prewarming = false;
    $('prewarmCard').hidden = true;
    if (progress.stage === 'failed') $('stageStatus').textContent = progress.label;
  }
}

function acceptPrewarm(brief) {
  session.prewarmedBrief = brief;
  session.prewarming = false;
  $('prewarmCard').hidden = true;
  if (!$('postWatchBanner').hidden) showPostWatchBanner($('postWatchBanner'), session, launchStageTool);
}

async function startPrewarm(active) {
  active.prewarming = true;
  updatePrewarm({ label: '老师正在为你备课中…', percent: 0 });
  if (active.interactionPolicy.prewarmPolicy === 'on_entry') showPendingPrewarm();
  try {
    const result = await request(`/api/companion/sessions/${encodeURIComponent(active.alignment.sessionId)}/prewarm`, {});
    if (session !== active || !active.prewarming) return;
    if (result.status === 'ready') return acceptPrewarm(result.brief);
    if (result.status === 'unavailable') {
      active.prewarming = false;
      $('prewarmCard').hidden = true;
    } else if (result.progress.percent >= $('prewarmBar').value) updatePrewarm(result.progress);
  } catch (error) {
    if (session === active) updatePrewarm({ stage: 'failed', label: error.message, percent: 0 });
  }
}

$('skipPrewarm').addEventListener('click', () => {
  session.prewarmSkipped = true;
  $('prewarmCard').hidden = true;
});

function clearMedia() {
  $('prewarmCard').hidden = true;
  $('markCompleteWrap').hidden = true;
  stageController.disconnect();
  stageController.clear();
  $('postWatchBanner').hidden = true;
  $('pauseToAsk').hidden = true;
  $('captureFrameBtn').disabled = true;
  document.getElementById('slotAudioCard')?.remove();
  video.hidden = false;
  session?.removePlaybackListeners?.();
  visualBuffer?.stop();
  visualBuffer?.clear();
  visualBuffer = undefined;
  source?.stop();
  source = undefined;
  video.querySelectorAll('track').forEach(track => track.remove());
  video.removeAttribute('src');
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = undefined;
  video.load();
}

function playVideo() {
  source.playback.play().catch(() => {
    if (session && !session.endedAt && !session.currentQuestion && !video.error) {
      showMediaNote('点击播放器的播放按钮继续。');
    }
  });
}

function openStage(data, label, card) {
  session = {
    ...data, label, cardId: card?.cardId, turns: [], shown: new Set(), startedAt: performance.now(),
    proactiveMode: data.alignment.proactiveSpeaking, videoEnded: false,
  };
  $('markComplete').checked = false;
  $('markCompleteWrap').hidden = Boolean(source.playback || (!session.workId && !session.atomId));
  $('stageTitle').textContent = label;
  $('stageMode').textContent = modeLabels[data.alignment.mode];
  const profile = bootstrap.tutorProfiles?.find(({ id }) => id === data.alignment.tutorPolicy.profileId);
  const tutor = formatContent(profile?.title ?? bootstrap.tutorProfile.title, 'AI 老师');
  const focus = card ? [...new Map([...card.focusUnits, ...card.freshPhrases].map(unit => [unit.unitKey, unit])).values()] : [];
  const terms = focus.filter(formatPhrase);
  $('tutorSummary').textContent = tutor;
  fillList('alignmentDetails', [formatLanguagePolicy(data.languagePolicy),
    terms.length ? `一起练习 ${terms.slice(0, 5).map(formatPhrase).join('、')}` : '根据播放画面和提问一起学习。'], '');
  $('lessonFocus').hidden = !terms.length;
  $('lessonFocusTerms').replaceChildren(...terms.map(unit => button(formatPhrase(unit), () => {
    $('question').value = `请带我练一下 ${formatContent(unit.displayText)} 怎么用`;
    $('question').focus();
  })));
  $('subtitlesToggle').hidden = !video.querySelector('track');
  $('subtitlesToggle').setAttribute('aria-pressed', 'true');
  $('stageStatus').textContent = '';
  $('proactiveNote').hidden = true;
  $('pinNote').hidden = true;
  $('interrupt').hidden = true;
  $('giveHint').disabled = false;
  $('endSession').disabled = false;
  $('endSession').textContent = '结束伴学';
  $('askForm').querySelector('[type="submit"]').disabled = false;
  $('question').value = '';
  $('conversation').replaceChildren();
  clearBoard();
  setupSpeech();
  stageController.connect(session.alignment.sessionId);
  if (session.interactionPolicy.prewarmPolicy === 'on_entry') void startPrewarm(session);
  $('captureFrameBtn').disabled = Boolean(session.noVisualSource);
  if (session.slotAudioUrl) {
    const audioCard = el('section', 'ws-card ws-stack stage-card',
      el('strong', '', '本本原声音频（自主读完后可裸听磨耳朵）'),
      Object.assign(el('audio'), { controls: true, src: session.slotAudioUrl }));
    audioCard.id = 'slotAudioCard';
    $('postWatchBanner').after(audioCard);
  }
  updateRealtimeControls();
  showView('stage');
  visualBuffer = createVisualContextBuffer(source);
  visualBuffer.start();
  if (source.playback) {
    const active = session;
    let hasPlayed = false;
    let waitingForAnchor = requestedAnchor?.startMs !== undefined;
    let anchoredAtEnd = false;
    let playbackRequested = false;
    let seekNote;
    let seekNoteTimer;
    const seekToAnchor = () => {
      const startMs = requestedAnchor?.startMs;
      if (startMs === undefined) return;
      const seconds = Number.isFinite(video.duration) ? Math.min(startMs / 1000, video.duration) : startMs / 1000;
      anchoredAtEnd = seconds === video.duration;
      video.currentTime = seconds;
      requestedAnchor = undefined;
      waitingForAnchor = false;
      seekNote = `已定位至 ${formatOffset(seconds * 1000)}`;
      showMediaNote(seekNote);
      seekNoteTimer = setTimeout(() => {
        if ($('mediaNote').textContent === seekNote) showMediaNote('');
        seekNote = undefined;
      }, 3000);
      if (playbackRequested) active.beginPlayback();
    };
    const clearFrames = () => visualBuffer?.clear();
    const removeTime = source.playback.onTimeUpdate(checkPosition);
    const removeEnded = source.playback.onEnded(() => {
      active.videoEnded = true;
      if (shouldEnterPostWatchWrapUp(active.interactionPolicy)) {
        showPendingPrewarm();
        showPostWatchBanner($('postWatchBanner'), active, launchStageTool);
        syncPlaybackMic();
        $('teacherStatus').textContent = '视频看完啦，开始收口互动';
        return;
      }
      // A seek to the final frame should keep the stage available for review.
      if (!anchoredAtEnd || hasPlayed) void finish();
    });
    const onPlaying = () => {
      syncPlaybackMic();
      hasPlayed = true;
      if (!seekNote || $('mediaNote').textContent !== seekNote) showMediaNote('');
      checkPosition(source.playback.getCurrentTimeMs());
    };
    video.addEventListener('seeking', clearFrames);
    const prewarm = () => void startPrewarm(active);
    if (active.interactionPolicy.prewarmPolicy === 'on_playback_start') video.addEventListener('play', prewarm, { once: true });
    video.addEventListener('play', syncPlaybackMic);
    video.addEventListener('pause', syncPlaybackMic);
    video.addEventListener('playing', onPlaying);
    session.removePlaybackListeners = () => {
      removeTime();
      removeEnded();
      video.removeEventListener('seeking', clearFrames);
      video.removeEventListener('play', prewarm);
      video.removeEventListener('play', syncPlaybackMic);
      video.removeEventListener('pause', syncPlaybackMic);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('loadedmetadata', seekToAnchor);
      clearTimeout(seekNoteTimer);
    };
    active.beginPlayback = () => {
      playbackRequested = true;
      if (session === active && !active.endedAt && !hasPlayed && !questionRequest && !listening
          && !waitingForAnchor && !anchoredAtEnd) playVideo();
    };
    if (waitingForAnchor) {
      if (video.readyState >= 1) seekToAnchor();
      else video.addEventListener('loadedmetadata', seekToAnchor, { once: true });
    }
    if (data.alignment.mode === 'planned') {
      const greeting = '这节课已经备好了。我们先一起看，到了重点再停下来聊。';
      $('conversation').append(node('p', greeting, 'muted'));
      void speak(greeting, active.beginPlayback, 6500);
    } else {
      active.beginPlayback();
    }
  }
}

let overview;
let starting = false;
let directLaunch = Boolean(launchParams.get('cardId') || requestedAnchor?.assetId);
const overviewReady = overviewRequest(launchParams.get('curriculumId'), { signal: AbortSignal.timeout(5000) })
  .then(data => {
    overview = data;
    updateWorkspaceNav(data);
    renderRecommendations();
  }).catch(() => {});

function renderRecommendations() {
  const cards = [...new Map((overview.plan?.scheduledItems ?? [])
    .filter(card => card.asset?.mediaKind === 'video').map(card => [card.cardId, card])).values()];
  $('recommended').hidden = !cards.length;
  $('recommendedCards').replaceChildren(...cards.map(card => {
    const launch = button('开始伴学', async () => {
      await setupReady;
      if (bootstrap && view === 'setup') {
        requestedAnchor = undefined;
        await startCard(card);
      }
    }, 'ws-primary', 'play');
    return el('article', 'ws-card ws-stack ws-stack-sm',
      el('div', 'ws-row', trackPill(card.trackId), ...(card.estimatedMinutes ? [minutesLabel(card.estimatedMinutes)] : [])),
      el('h3', '', formatCardTitle(card)), phrases(card.focusUnits, 3), launch);
  }));
}

function startCard(card) {
  return startSession({
    inputKind: 'web_player', mode: card.slotId && card.workId ? 'planned' : 'adhoc', scenePreset: 'watch_lesson',
    asset: card.asset, card,
  });
}

async function openDirectLaunch() {
  await Promise.all([overviewReady, setupReady]);
  if (!bootstrap || view !== 'setup' || starting || !directLaunch) return;
  directLaunch = false;
  const cardId = launchParams.get('cardId');
  const slotId = launchParams.get('slotId');
  const assetId = requestedAnchor?.assetId;
  const matches = card => card.asset?.mediaKind === 'video' && (cardId ? card.cardId === cardId : card.assetId === assetId);
  let card = overview?.plan?.scheduledItems.find(card => (!slotId || card.slotId === slotId) && matches(card));
  try {
    if (!card) {
      const params = new URLSearchParams(cardId ? { cardId } : { assetId });
      const { materials } = await get('/api/workspace/materials?' + params).catch(() => ({ materials: [] }));
      card = materials.find(matches);
    }
    if (card) await startCard(card);
    else if (!cardId && assetId) {
      const mediaUrl = `/api/assets/${encodeURIComponent(assetId)}/media`;
      const response = await fetch(mediaUrl, { method: 'HEAD' });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('video/')) throw new Error();
      await startSession({ inputKind: 'web_player', mode: 'adhoc', scenePreset: 'watch_lesson', asset: { mediaUrl } });
    } else throw new Error();
  } catch {
    $('setupStatus').textContent = '这段课程视频暂时无法打开。可以从本周推荐或本地视频重新开始。';
  }
}

function start(event) {
  event.preventDefault();
  const inputKind = selected('source');
  const mode = selected('mode');
  const scenePreset = mode === 'planned' ? 'watch_lesson' : selected('scene');
  const slot = mode === 'planned' ? selectedSlot() : undefined;
  void startSession({
    inputKind, mode, scenePreset, slot, course: mode === 'planned' && !slot ? selectedCourse() : undefined,
    asset: inputKind === 'web_player' ? slot : undefined, file: $('videoFile').files[0],
    tutorProfileId: $('tutorProfileSelect').value || undefined,
    languagePolicyId: $('languagePolicySelect').value || undefined,
  });
}

async function startSession({ inputKind, mode, scenePreset, course, file, tutorProfileId, languagePolicyId, asset, card, slot }) {
  if (starting || view !== 'setup') return;
  starting = true;
  const task = slot ?? card;
  if (task?.subjectId === 'english') {
    tutorProfileId ??= 'english-early-native';
    languagePolicyId ??= 'english-early-native.v1';
  }
  const config = {
    inputKind, mode, scenePreset, courseId: course?.courseId,
    ...(task?.workId && { workId: task.workId, atomId: task.atomId, ...(!task.syntheticPaperTarget && { slotId: task.slotId }) }),
    ...(task?.checkinId && { checkinId: task.checkinId }),
  };
  $('setupControls').disabled = true;
  $('setupStatus').textContent = '正在准备伴学…';
  showMediaNote('');
  video.controls = inputKind === 'web_player';
  video.muted = inputKind !== 'web_player';
  const options = {
    videoElement: video,
    onEnded: () => {
      visualBuffer?.stop();
      visualBuffer?.clear();
      showMediaNote('画面共享已结束，你可以继续提问或结束伴学。');
    },
  };

  let noVisualSource = false;
  let fallbackMediaNote = '';
  try {
    if (inputKind === 'web_player') {
      const hasVideo = Boolean(course?.videoUrl || asset?.mediaUrl || file);
      if (hasVideo) {
        if (!course && !asset?.mediaUrl) videoUrl = URL.createObjectURL(file);
        video.src = asset?.mediaUrl ?? course?.videoUrl ?? videoUrl;
        if (asset?.subtitleUrl) {
          const track = Object.assign(node('track'), {
            kind: 'subtitles', srclang: 'en', label: '英文字幕', src: asset.subtitleUrl, default: true,
          });
          video.append(track);
          track.track.mode = 'showing';
        }
        source = createWebPlayerMediaSource(video);
      } else {
        noVisualSource = true;
        video.hidden = true;
        fallbackMediaNote = task?.audioUrl
          ? '本任务为纸书/绘本读物，请先自主阅读，再和老师抽查或播放下方原声音频。'
          : '本任务为纸书/阅读任务，可直接与老师语音或文字交流。';
        source = { start: async () => {}, stop: () => {}, captureFrame: async () => null };
      }
    } else {
      source = inputKind === 'camera' ? createCameraMediaSource(options) : createScreenCaptureMediaSource(options);
    }
    // Screen sharing must be requested from the original click, before the network request.
    try {
      await source.start();
    } catch (error) {
      const isPaperTask = inputKind === 'camera' && (task?.syntheticPaperTarget
        || task?.genre === 'graded_reader' || task?.genre === 'chapter_book' || Boolean(task?.checkinId));
      if (!isPaperTask) throw error;
      noVisualSource = true;
      video.hidden = true;
      fallbackMediaNote = '未检测到可用摄像头，已切换为语音/文字精准抽查模式。';
      source = { start: async () => {}, stop: () => {}, captureFrame: async () => null };
    }
    await overviewReady;
    const focus = card ? [...card.focusUnits, ...card.freshPhrases] : [];
    const transcript = asset?.transcriptUrl ? get(asset.transcriptUrl).catch(() => null) : undefined;
    const curriculumId = launchParams.get('curriculumId') || overview?.curriculumId || undefined;
    const activeFocusUnitKeys = [...new Set(focus.map(unit => unit.unitKey))];
    const data = await request('/api/companion/align', {
      ...config, parentNote: $('parentNote').value,
      ...(curriculumId && { curriculumId }),
      ...(activeFocusUnitKeys.length && { activeFocusUnitKeys }),
      tutorProfileId, languagePolicyId,
    });
    if (!source) return;
    const title = card ? formatCardTitle(card) : formatContent(task?.title ?? course?.title ?? file?.name, sourceLabels[inputKind]);
    openStage({ ...data, noVisualSource, slotAudioUrl: task?.audioUrl }, title, card);
    if (fallbackMediaNote) showMediaNote(fallbackMediaNote);
    const active = session;
    void transcript?.then(value => { if (value) active.transcript = value.segments; });
    if (asset && !slot) return;
    try {
      localStorage.setItem(setupKey, JSON.stringify(config));
    } catch {
      // Saving UI preferences is optional.
    }
  } catch (error) {
    clearMedia();
    $('setupStatus').textContent = `暂时无法开始伴学。${error.message}`;
  } finally {
    starting = false;
    $('setupControls').disabled = false;
    if (session) $('setupStatus').textContent = '';
  }
}

function questionInstructions(current, hint) {
  if (!current) return session.instructions;
  return [
    session.instructions,
    `小黑板当前预设题：${current.card.body}`,
    current.assessmentCriteria && `内部判定参考：${current.assessmentCriteria}。请勿复述判定依据或直接揭示答案。`,
    hint && `只给一个提示，采用这一级策略：${current.hintLadder[current.hintsUsed]}`,
  ].filter(Boolean).join('\n');
}

function setQuestionBusy(busy) {
  $('askForm').querySelector('[type="submit"]').disabled = busy;
  const current = session.currentQuestion;
  $('giveHint').disabled = busy || Boolean(realtimeHint) || Boolean(current && current.hintsUsed >= current.hintLadder.length);
  updateTeacherStatus();
}

function excerptAt(transcript, seconds) {
  return transcript?.filter(({ start, end }) => end >= seconds - 30 && start <= seconds + 30)
    .map(({ text }) => text).join('\n').trim();
}

async function captureContext() {
  const recent = visualBuffer.getRecentFrames().slice(-2);
  const current = await source.captureFrame().catch(() => null);
  const frames = [...recent, ...(current ? [current] : [])];
  if (!frames.length) return undefined;
  return Promise.all(frames.map(encodeFrame)).catch(() => undefined);
}

async function ask({ text: spokenText, hint = false } = {}) {
  if (questionRequest || session.endedAt || (realtime && !realtime.capabilities)) return;
  const active = session;
  const input = $('question');
  const draft = input.value;
  showPendingPrewarm();
  const current = session.currentQuestion;
  const text = hint ? '给我一个提示。' : (spokenText ?? draft).trim();
  if (!text) {
    input.focus();
    return;
  }

  if (realtime?.capabilities) {
    if (hint) {
      if (!current || realtimeHint || current.hintsUsed >= current.hintLadder.length) return;
      if (['thinking', 'speaking'].includes(realtimeStatus)) realtime.interrupt();
      const level = current.hintsUsed + 1;
      realtimeHint = { question: current, level };
      setQuestionBusy(false);
      void realtime.sendDirective({
        kind: 'request_prepared_hint', questionId: current.questionId, level,
        strategy: current.hintLadder[level - 1], fallbackText: demoHints[Math.min(level - 1, demoHints.length - 1)],
      });
    } else {
      addTurn('learner', text, { questionId: current?.questionId });
      if (current) $('continueVideo').textContent = '继续看视频';
      input.value = '';
      void realtime.sendTextTurn(text);
      if (realtime.capabilities.provider === 'doubao') {
        $('stageStatus').textContent = '文字已加入对话，老师会在下一轮语音交流中参考。';
      }
    }
    return;
  }

  voice.cancel();
  stopSpeech();
  $('stageStatus').textContent = '';
  const controller = new AbortController();
  questionRequest = controller;
  setQuestionBusy(true);
  let speech;
  let silent = false;
  let bubble;
  let stream;
  try {
    const seconds = source.playback?.getCurrentTimeMs() / 1000;
    const lessonExcerpt = excerptAt(active.transcript, seconds);
    const imageDataUrls = await captureContext();
    if (controller.signal.aborted) return;
    const history = session.turns
      .filter(({ role, demo }) => role !== 'director' && !demo)
      .slice(-10).map(({ role, text: message }) => ({ role: role === 'learner' ? 'user' : 'assistant', text: message }));
    const instructions = questionInstructions(current, hint);
    const questionId = current?.questionId;
    if (!hint) {
      addTurn('learner', text, { questionId });
      if (current && session.currentQuestion === current) $('continueVideo').textContent = '继续看视频';
    }
    const payload = {
      sessionId: session.alignment.sessionId,
      mode: session.alignment.inputKind === 'screen_capture' ? 'screen' : session.alignment.inputKind,
      question: text,
      imageDataUrls,
      lessonExcerpt,
      alignmentInstructions: instructions,
      history,
      sceneHint: Number.isFinite(seconds)
        ? `${active.label}，播放至第 ${Math.floor(seconds)} 秒`
        : undefined,
    };
    let reply;
    if (payload.sessionId) {
      const response = await fetch('/api/companion/turns', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ ...payload, turnId: crypto.randomUUID(), text }),
      });
      let accumulated = '';
      await readEvents(response, event => {
        if (controller.signal.aborted) return;
        if (event.type === 'meta') active.activeTurnRunId = event.runId;
        if (event.type === 'silent') {
          silent = true;
          stopSpeech();
        }
        if (event.type === 'delta' && !silent && (accumulated || event.text.trim())) {
          accumulated += event.text;
          bubble ??= showTurn('tutor', '');
          bubble.lastChild.textContent = accumulated;
          $('conversation').scrollTop = $('conversation').scrollHeight;
          if (!bootstrap.speech.remoteTTS && !stream && window.speechSynthesis && $('mute').getAttribute('aria-pressed') !== 'true') {
            stream = createSpokenStream({
              onText() {},
              onDone() {
                speaking = undefined;
                updateTeacherStatus();
                active.beginPlayback?.();
              },
            });
            speaking = stream;
          }
          stream?.push(event.text);
        }
        if (event.type === 'complete') {
          active.activeTurnRunId = undefined;
          reply = event.state ?? { ...event, reply: event.reply ?? event.text };
        }
      });
    } else reply = await request('/api/live/explain', payload, controller.signal);
    if (controller.signal.aborted) return;
    if (!hint && input.value === draft && (!spokenText || spokenText === draft)) input.value = '';
    silent = reply.silent === true;
    if (silent) {
      stopSpeech();
      return;
    }
    const demo = reply.mode === 'demo';
    const response = !demo ? formatContent(reply.reply, '我们再看一遍这段画面。') : hint
      ? demoHints[Math.min(current.hintsUsed, demoHints.length - 1)]
      : '已收到你的问题。讲解目前是演示版，这个问题会留在本次小结里。';
    if (hint) {
      current.hintsUsed += 1;
      recordQuestion(current, 'hint');
      if (session.currentQuestion === current) {
        $('boardHint').textContent = `提示 ${current.hintsUsed} · ${response}`;
        $('boardHint').hidden = false;
      }
    }
    if (bubble) {
      bubble.lastChild.textContent = response;
      active.turns.push({ role: 'tutor', text: response, demo, questionId, hint });
      bubble = undefined;
    } else addTurn('tutor', response, { demo, questionId, hint });
    if (!demo) stageController.markHintUsed();
    if (!hint && !demo && session.alignment.mode === 'adhoc') {
      session.lastNote = response;
      $('pinNote').hidden = false;
    }
    if (!demo && !stream) speech = response;
  } catch (error) {
    if (!controller.signal.aborted) {
      stopSpeech();
      $('stageStatus').textContent = error.message;
    }
  } finally {
    bubble?.remove();
    if (questionRequest === controller) {
      active.activeTurnRunId = undefined;
      questionRequest = undefined;
      if (session === active && !active.endedAt) {
        setQuestionBusy(false);
        if (silent) $('teacherStatus').textContent = '静等自主拼读中…';
        else if (stream && speaking === stream) stream.finish();
        else if (speech) void speak(speech, active.beginPlayback);
        else active.beginPlayback?.();
      }
    }
  }
}

function cancelActiveDeepTurn() {
  const runId = session?.activeTurnRunId;
  if (runId) {
    session.activeTurnRunId = undefined;
    fetch('/api/dsh/runs/' + encodeURIComponent(runId) + '/cancel', { method: 'POST', keepalive: true }).catch(() => {});
  }
  questionRequest?.abort();
  stopSpeech();
}

function abortQuestion() {
  cancelActiveDeepTurn();
  questionRequest = undefined;
  if (session && !session.endedAt) setQuestionBusy(false);
}

function interrupt() {
  realtime?.interrupt();
  voice?.cancel();
  abortQuestion();
  session?.beginPlayback?.();
}

function requestWrapUp({ alignment, turns, startedAt, endedAt, label, cardId, workId, atomId,
  wrapCompleted, wrapPositionMs, wrapDurationTotalMs }) {
  return request('/api/companion/wrap-up', {
    completed: wrapCompleted, positionMs: wrapPositionMs, durationTotalMs: wrapDurationTotalMs,
    sessionId: alignment.sessionId, alignment, title: label, cardId, workId, atomId, durationMs: Math.round(endedAt - startedAt), turns,
  });
}

async function finish() {
  if ($('endSession').disabled) return;
  $('endSession').disabled = true;
  let engine;
  if (!session.endedAt) {
    session.endedAt = performance.now();
    if (source?.playback) {
      session.wrapPositionMs = Math.max(0, Math.round(source.playback.getCurrentTimeMs()));
      session.wrapDurationTotalMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : undefined;
      session.wrapCompleted = Boolean(session.videoEnded || (session.wrapDurationTotalMs && session.wrapPositionMs / session.wrapDurationTotalMs >= 0.8));
    } else {
      session.wrapCompleted = Boolean(!$('markCompleteWrap').hidden && $('markComplete').checked);
    }
    if (realtime) engine = detachRealtime();
    interrupt();
    clearMedia();
    clearBoard();
    showMediaNote('本次画面已关闭。');
    $('voice').disabled = true;
    $('pinNote').hidden = true;
    $('askForm').querySelector('[type="submit"]').disabled = true;
  }
  $('stageStatus').textContent = '正在整理本次小结…';
  const { alignment } = session;
  try {
    const summary = await (engine ? engine.end() : requestWrapUp(session));
    $('summarySource').textContent = sourceLabels[alignment.inputKind];
    $('summaryMode').textContent = modeLabels[alignment.mode];
    $('summaryDuration').textContent = formatDuration(summary.durationMs);
    $('summaryText').textContent = formatContent(summary.summaryForParent, '本次伴学已结束。');
    fillList('summaryTopics', summary.discussedTopics, '本次暂无讨论要点。');
    fillList('summaryQuestions', summary.unresolvedQuestions, '本次暂无待继续的问题。');
    fillList('summaryObservations', summary.proposedObservations, '本次暂无新的教学观察。');
    showView('summary');
  } catch (error) {
    $('stageStatus').textContent = error.message;
    $('endSession').textContent = '重试生成小结';
    $('endSession').disabled = false;
  }
}

function formatDuration(durationMs) {
  const seconds = Math.floor(durationMs / 1000);
  if (seconds >= 60) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return seconds ? `${seconds} 秒` : '不到 1 秒';
}

function historyCard(record) {
  const card = node('article', '', 'summary-panel');
  const date = new Date(record.createdAt);
  const time = node('time', date.toLocaleString('zh-CN'));
  time.dateTime = record.createdAt;
  const facts = node('dl', '', 'summary-facts');
  for (const [label, value] of [
    ['时间', time], ['来源', sourceLabels[record.inputKind]],
    ['伴学方式', modeLabels[record.mode]], ['时长', formatDuration(record.durationMs)],
  ]) {
    const group = node('div');
    const detail = node('dd');
    detail.append(value);
    group.append(node('dt', label), detail);
    facts.append(group);
  }
  card.append(node('h3', record.title), facts, node('p', record.summaryForParent));
  for (const [heading, entries, empty] of [
    ['讨论要点', record.discussedTopics, '暂无讨论要点'],
    ['待继续的问题', record.unresolvedQuestions, '暂无待继续的问题'],
    ['教学观察', record.proposedObservations, '暂无教学观察'],
  ]) {
    const list = node('ul');
    list.append(...(entries.length ? entries : [empty]).map(text => node('li', text)));
    card.append(node('h3', heading), list);
  }
  return card;
}

async function toggleHistory() {
  if (view === 'history') {
    showView(workbenchView);
    return;
  }
  showView('history');
  $('historyContent').hidden = true;
  $('historyStatus').textContent = '正在加载伴学档案…';
  try {
    const { records, conceptStates, effectiveApproaches } = await request('/api/companion/history');
    const statusLabels = {
      unknown: '尚无掌握记录', learning: '正在学习', unstable: '理解还不稳定', mastered: '已掌握', review_due: '适合复习',
    };
    fillList('conceptStates', conceptStates.map(({ title, status }) => `${title} · ${statusLabels[status]}`), '暂无掌握记录');
    fillList('historyApproaches', effectiveApproaches, '暂无记录');
    $('historyRecords').replaceChildren(...(records.length ? records.map(historyCard) : [node('p', '暂无伴学记录。')]));
    $('historyStatus').textContent = '';
    $('historyContent').hidden = false;
  } catch (error) {
    $('historyStatus').textContent = error.message;
  }
}

setupForm.addEventListener('change', () => {
  if (bootstrap) showSetupFields();
});
setupForm.addEventListener('submit', start);
function loadAndLaunch() {
  setupReady = loadSetup();
  if (directLaunch) void openDirectLaunch();
}
let setupReady;
$('retryBootstrap').addEventListener('click', loadAndLaunch);
$('askForm').addEventListener('submit', event => {
  event.preventDefault();
  void ask();
});
for (const id of ['historyToggle', 'stageHistory', 'summaryHistory', 'historyBack']) $(id).addEventListener('click', toggleHistory);
$('subtitlesToggle').addEventListener('click', () => {
  const track = video.querySelector('track').track;
  const show = track.mode !== 'showing';
  track.mode = show ? 'showing' : 'hidden';
  $('subtitlesToggle').setAttribute('aria-pressed', String(show));
});
$('giveHint').addEventListener('click', () => ask({ hint: true }));
$('continueVideo').addEventListener('click', () => {
  const current = session.currentQuestion;
  if (current && realtime?.capabilities) {
    if (realtimeHint) realtime.interrupt();
    void realtime.sendDirective({ kind: 'clear_blackboard' });
  }
  clearBoard();
  if (current) {
    const discussed = session.turns.some(turn => (turn.role === 'learner' || turn.event === 'attempt')
      && turn.questionId === current.questionId);
    if (!discussed) recordQuestion(current, 'skipped');
    playVideo();
  }
  $('question').focus({ preventScroll: true });
});
$('pinNote').addEventListener('click', () => showCard({
  kind: 'visual_note', title: '小黑板', body: session.lastNote, allowSkip: true,
}));
$('interrupt').addEventListener('click', interrupt);
$('pauseToAsk').addEventListener('click', () => {
  video.pause();
  syncPlaybackMic();
  $('question').focus();
});
$('captureFrameBtn').addEventListener('click', async () => {
  const active = session;
  const status = $('stageStatus');
  try {
    const frame = await source.captureFrame();
    if (!frame) throw new Error('当前没有可拍摄的画面。');
    const imageDataUrl = await encodeFrame(frame);
    await request(`/api/companion/sessions/${encodeURIComponent(active.alignment.sessionId)}/frame`, { imageDataUrl });
    if (active !== session || active.endedAt) return;
    const message = '已拍下当前画面发给老师';
    status.textContent = message;
    setTimeout(() => {
      if (status.textContent === message) status.textContent = '';
    }, 3000);
  } catch (error) {
    if (active === session && !active.endedAt) status.textContent = error.message;
  }
});
$('mute').addEventListener('click', () => {
  const mute = $('mute').getAttribute('aria-pressed') === 'false';
  $('mute').setAttribute('aria-pressed', String(mute));
  $('mute').textContent = mute ? '取消静音' : '静音';
  realtime?.setMuted(mute);
  if (mute) {
    stopSpeech();
    session.beginPlayback?.();
  }
});
$('realtimeToggle').addEventListener('click', toggleRealtime);
$('proactive').addEventListener('click', () => {
  if (!realtime?.capabilities?.supportsProactive) {
    $('proactiveNote').textContent = realtime?.capabilities
      ? '当前实时语音底座会在你开口或导演推题时回应。'
      : '开启支持主动开口的实时通话后，可以调整提醒频率。';
    $('proactiveNote').hidden = false;
    return;
  }
  session.proactiveMode = nextProactiveMode[session.proactiveMode];
  void realtime.sendDirective({ kind: 'set_proactive_mode', mode: session.proactiveMode });
  updateRealtimeControls();
});
$('endSession').addEventListener('click', finish);
$('restart').addEventListener('click', () => {
  session = undefined;
  $('parentNote').value = '';
  requestedAnchor = undefined;
  showView('setup');
  loadAndLaunch();
});
video.addEventListener('error', () => {
  if (source && video.error) showMediaNote('无法播放这个视频。请确认文件格式，或结束伴学后重新选择。');
});
window.addEventListener('pagehide', () => {
  if (realtime) detachRealtime().disconnect();
  voice?.cancel();
  abortQuestion();
  clearMedia();
});
loadAndLaunch();
