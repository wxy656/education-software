import { button, el } from './workspace-ui.js';

export function shouldMuteMicDuringPlayback(policy, videoState) {
  return policy?.micModeDuringPlayback === 'muted' && videoState.playing;
}

export function shouldEnterPostWatchWrapUp(policy) {
  return Boolean(policy?.postWatchWrapUp);
}

export function findDueCheckpoint(policy, shownIds, positionMs) {
  return (policy?.midVideoCheckpoints ?? []).find(({ checkpointId, atMs, endMs }) =>
    !shownIds.has(checkpointId) && positionMs >= atMs && (endMs === undefined || positionMs < endMs));
}

export function buildPracticeEvidencePayload({ sessionId, item, selectedOptionIds, usedHint, submittedAt }) {
  const ordered = item.interactionFormId === 'word_card_reorder';
  const selected = new Set(selectedOptionIds);
  const correct = new Set(item.correctOptionIds);
  const isCorrect = ordered
    ? selectedOptionIds.length === item.correctOptionIds.length
      && selectedOptionIds.every((id, index) => id === item.correctOptionIds[index])
    : selected.size === correct.size && [...correct].every(id => selected.has(id));
  const report = {
    kind: 'practice_attempt', attemptId: `companion:${sessionId}:${item.itemId}:${submittedAt}`,
    bankId: 'companion:' + sessionId, questionId: item.itemId, conceptIds: item.conceptIds,
    atomId: item.atomId, skillDimension: item.skillDimension, interactionFormId: item.interactionFormId,
    ...(item.verificationAspect && { verificationAspect: item.verificationAspect }),
    ...(item.sourceAnchor && { sourceAnchor: item.sourceAnchor }),
    ...(item.assessmentWeight && { assessmentWeight: item.assessmentWeight }),
    ...(item.trapIds?.length && { trapIds: item.trapIds }),
    independence: usedHint ? 'hinted' : 'independent', isCorrect, submittedAt,
  };
  return { isCorrect, report };
}

function appendMedia(parent, imageUrl, audioUrl, alt) {
  if (imageUrl) parent.append(Object.assign(el('img'), { src: imageUrl, alt }));
  if (audioUrl) {
    const audio = Object.assign(el('audio'), { controls: true, src: audioUrl });
    parent.append(audio);
    return audio;
  }
}

function renderPractice(card, item, answer) {
  card.replaceChildren(el('h2', '', item.prompt));
  if (item.passage) card.append(el('p', '', item.passage));
  appendMedia(card, item.imageUrl, item.audioUrl, '题目配图');
  const feedback = el('p');
  feedback.setAttribute('role', 'status');
  const selected = new Set();
  const count = new Set(item.correctOptionIds).size;
  if (count > 1) card.append(el('p', 'muted', `请选择 ${count} 项`));
  const controls = item.options.map((option, index) => {
    const label = String.fromCharCode(65 + index);
    const control = button(`${label}. ${option.text ?? ''}`, () => {
      if (selected.has(option.optionId)) selected.delete(option.optionId);
      else selected.add(option.optionId);
      control.setAttribute('aria-pressed', String(selected.has(option.optionId)));
      if (selected.size < count) return;
      for (const optionButton of controls) optionButton.disabled = true;
      answer([...selected], feedback);
    });
    if (option.imageUrl) appendMedia(control, option.imageUrl, undefined, label);
    const row = el('div', 'ws-row', control);
    appendMedia(row, undefined, option.audioUrl);
    card.append(row);
    return control;
  });
  card.append(feedback);
  card.hidden = false;
}

function renderClip(card, clip) {
  card.replaceChildren(el('h2', '', clip.title));
  const audio = appendMedia(card, clip.keyframeUrl, clip.audioUrl, clip.title);
  for (const text of [clip.sceneSummary, clip.listeningFocusNote, clip.quote]) {
    if (text) card.append(el('p', '', text));
  }
  card.append(button('再听一遍跟读', () => {
    audio.currentTime = 0;
    return audio.play();
  }));
  card.hidden = false;
}

export function createCompanionStageController({
  elements, onBlackboard, onSuggestResume, onStaySilent, onPrewarmReady, onPrewarmProgress, onObservationRecorded,
  onPracticeAnswered, submitEvidence, EventSourceImpl = globalThis.EventSource,
}) {
  const { practiceCard, clipCard } = elements;
  let stream;
  let sessionId;
  let practiceHintUsed = false;
  let practicePending = false;

  function handleEvent(event) {
    switch (event.type) {
      case 'blackboard': return onBlackboard(event.card);
      case 'suggest_resume': return onSuggestResume(event.reason);
      case 'stay_silent': return onStaySilent(event.reason);
      case 'prewarm_progress': return onPrewarmProgress?.(event.progress);
      case 'prewarm_ready': return onPrewarmReady(event.brief);
      case 'observation_recorded': return onObservationRecorded(event.observation);
      case 'audio_clip': return renderClip(clipCard, event.clip);
      case 'practice_item': {
        const { item } = event;
        practiceHintUsed = false;
        practicePending = true;
        return renderPractice(practiceCard, item, async (selectedOptionIds, feedback) => {
          const usedHint = practiceHintUsed;
          practicePending = false;
          const { isCorrect, report } = buildPracticeEvidencePayload({
            sessionId, item, selectedOptionIds, usedHint, submittedAt: new Date().toISOString(),
          });
          feedback.textContent = [isCorrect ? '答对啦！' : '还没答对，再想想。', item.quote].filter(Boolean).join(' ');
          onPracticeAnswered({ item, selectedOptionIds, isCorrect, report });
          try {
            await submitEvidence(report);
          } catch (error) {
            feedback.textContent += ' 答题记录提交失败：' + error.message;
          }
        });
      }
    }
  }

  function disconnect() {
    stream?.close();
    stream = undefined;
  }

  function connect(id) {
    disconnect();
    sessionId = id;
    stream = new EventSourceImpl(`/api/companion/sessions/${encodeURIComponent(id)}/events`);
    stream.onmessage = message => handleEvent(JSON.parse(message.data));
  }

  function clear() {
    practiceHintUsed = false;
    practicePending = false;
    for (const card of [practiceCard, clipCard]) {
      card.replaceChildren();
      card.hidden = true;
    }
  }

  function markHintUsed() {
    if (practicePending) practiceHintUsed = true;
  }

  return { connect, disconnect, handleEvent, clear, markHintUsed };
}

export function showPostWatchBanner(banner, session, launch) {
  const { postVideoCheckItemIds = [], postWatchClipIds, allowedClipIds = [] } = session;
  const { prioritizedCheckItemIds, prioritizedClipAtomIds, openingLine } = session.prewarmedBrief ?? {};
  const items = prioritizedCheckItemIds?.length ? prioritizedCheckItemIds : postVideoCheckItemIds;
  const clips = prioritizedClipAtomIds?.length ? prioritizedClipAtomIds : postWatchClipIds ?? allowedClipIds;
  banner.replaceChildren(el('strong', '', openingLine || '看完啦，一起回顾一下吧！'),
    ...items.map((itemId, i) =>
      button(`小练习 ${i + 1}`, () => launch('show_practice_item', { itemId }))),
    ...clips.map((atomId, i) =>
      button(`听原声 ${i + 1}`, () => launch('play_audio_clip', { atomId }))));
  banner.hidden = false;
}
