const REASON_LABELS = {
  low_confidence: '识别置信度较低，请核对。',
  confidence_unavailable: '当前 Provider 没有返回置信度，请核对。',
  critical_number_uncertain: '识别候选中的关键数字不一致，请重点核对。',
};

function numberTokens(text) {
  return String(text).match(/[+-]?\d+(?:[.,]\d+)?%?/gu) || [];
}

function hasNumberConflict(text, alternatives) {
  const primary = numberTokens(text);
  if (primary.length === 0) return false;
  return alternatives.some(alternative => {
    const candidate = numberTokens(alternative);
    return candidate.length !== primary.length || candidate.some((value, index) => value !== primary[index]);
  });
}

export function normalizeLiveASRCandidate(candidate, confidenceThreshold = 0.75) {
  const text = String(candidate?.text || '').trim();
  const confidence = Number.isFinite(candidate?.confidence) && candidate.confidence >= 0 && candidate.confidence <= 1
    ? Number(candidate.confidence)
    : null;
  const alternatives = Array.isArray(candidate?.alternatives)
    ? [...new Set(candidate.alternatives.map(value => String(value).trim()).filter(value => value && value !== text))]
    : [];
  const reasons = Array.isArray(candidate?.confirmationReasons)
    ? candidate.confirmationReasons.filter(reason => Object.hasOwn(REASON_LABELS, reason))
    : [];
  if (confidence === null && !reasons.includes('confidence_unavailable')) reasons.push('confidence_unavailable');
  else if (confidence !== null && confidence < confidenceThreshold && !reasons.includes('low_confidence')) reasons.push('low_confidence');
  if (hasNumberConflict(text, alternatives) && !reasons.includes('critical_number_uncertain')) reasons.push('critical_number_uncertain');
  return {
    text,
    confidence,
    alternatives,
    confirmationReasons: reasons,
    confirmationRequired: true,
    eligibleForHighWeightEvidence: false,
  };
}

export function explainLiveASRReasons(reasons) {
  if (!reasons.length) return '请确认识别文字；确认前不会作为可靠学习证据。';
  return reasons.map(reason => REASON_LABELS[reason]).filter(Boolean).join(' ');
}

export function createLiveASRController({
  player,
  elements,
  remoteAvailable = false,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  navigatorRef = globalThis.navigator,
  MediaRecorderType = globalThis.MediaRecorder,
  SpeechRecognitionType = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition,
  randomUUID = () => globalThis.crypto.randomUUID(),
  highWeightEvidenceEnabled = false,
  onConfirmed = () => {},
  onListeningStarted = () => {},
  onListeningCancelled = () => {},
}) {
  let phase = 'idle';
  let recorder;
  let recognition;
  let mediaStream;
  let chunks = [];
  let previousVolume;
  let generation = 0;
  let activeCandidate;

  const setHidden = (element, hidden) => element?.classList.toggle('hidden', hidden);
  const setStatus = message => { elements.status.textContent = message; };

  function duckVideo() {
    if (previousVolume !== undefined) return;
    previousVolume = Number(player.volume());
    player.volume(Math.min(previousVolume, 0.15));
  }

  function restoreVideo() {
    if (previousVolume === undefined) return;
    player.volume(previousVolume);
    previousVolume = undefined;
  }

  function stopMediaTracks() {
    mediaStream?.getTracks().forEach(track => track.stop());
    mediaStream = undefined;
  }

  function resetControls() {
    elements.voice.textContent = '🎙 开始说';
    elements.voice.disabled = false;
    setHidden(elements.cancelRecording, true);
  }

  function hideReview() {
    setHidden(elements.review, true);
    setHidden(elements.actions, true);
    elements.candidate.value = '';
    elements.reasons.textContent = '';
    activeCandidate = undefined;
  }

  function showError(message) {
    const wasListening = phase === 'starting' || phase === 'listening' || phase === 'processing';
    phase = 'failed';
    restoreVideo();
    stopMediaTracks();
    resetControls();
    setHidden(elements.review, false);
    setHidden(elements.actions, false);
    elements.confirm.disabled = true;
    elements.candidate.value = '';
    elements.reasons.textContent = message;
    setStatus('语音识别未完成');
    if (wasListening) void onListeningCancelled();
  }

  function showCandidate(rawCandidate, source) {
    const candidate = normalizeLiveASRCandidate(rawCandidate);
    if (!candidate.text) {
      showError('没有识别到可用文字，请重说。');
      return;
    }
    phase = 'review';
    activeCandidate = { ...candidate, source, originalText: candidate.text };
    restoreVideo();
    stopMediaTracks();
    resetControls();
    setHidden(elements.review, false);
    setHidden(elements.actions, false);
    elements.confirm.disabled = false;
    elements.candidate.value = candidate.text;
    elements.reasons.textContent = explainLiveASRReasons(candidate.confirmationReasons);
    setStatus('请确认语音识别结果');
  }

  async function processRemoteAudio(blob, token, sessionId) {
    try {
      const response = await fetchImpl('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm', 'X-Live-ASR-Session-Id': sessionId },
        body: blob,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `远端 Provider 返回 ${response.status}`);
      if (token !== generation) return;
      showCandidate(body, 'remote_buffered');
    } catch (error) {
      if (token !== generation) return;
      if (SpeechRecognitionType) {
        setStatus(`远端转写不可用（${error.message}），已切换浏览器识别，请重新说一遍。`);
        await startBrowserRecognition(token, true);
      } else {
        showError(`语音转写失败：${error.message}。可以点击“重说”重试。`);
      }
    }
  }

  async function startMediaRecording(token) {
    duckVideo();
    try {
      mediaStream = await navigatorRef.mediaDevices.getUserMedia({ audio: true });
      if (token !== generation) {
        stopMediaTracks();
        restoreVideo();
        return;
      }
      recorder = new MediaRecorderType(mediaStream);
      chunks = [];
      const sessionId = `live-${randomUUID()}`;
      recorder.ondataavailable = event => {
        if (token === generation && event.data?.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        stopMediaTracks();
        restoreVideo();
        if (token !== generation) return;
        phase = 'processing';
        elements.voice.textContent = '处理中…';
        elements.voice.disabled = true;
        setHidden(elements.cancelRecording, false);
        const type = recorder.mimeType || chunks[0]?.type || 'audio/webm';
        void processRemoteAudio(new Blob(chunks, { type }), token, sessionId);
      };
      recorder.start(250);
      phase = 'listening';
      elements.voice.textContent = '⏹ 停止录音';
      setHidden(elements.cancelRecording, false);
      setHidden(elements.review, false);
      setHidden(elements.actions, true);
      setStatus('正在听；视频音量已降低');
    } catch (error) {
      stopMediaTracks();
      restoreVideo();
      if (token !== generation) return;
      if (SpeechRecognitionType) {
        setStatus(`录音不可用（${error.message}），尝试浏览器识别。`);
        await startBrowserRecognition(token, true);
      } else {
        showError('浏览器无法启动录音或语音识别。');
      }
    }
  }

  async function startBrowserRecognition(token, preserveStatus = false) {
    if (!SpeechRecognitionType) {
      showError('当前浏览器不支持语音识别。');
      return;
    }
    duckVideo();
    recognition = new SpeechRecognitionType();
    recognition.lang = 'zh-CN';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 3;
    let finalText = '';
    let finalConfidence = null;
    let alternatives = [];
    recognition.onresult = event => {
      if (token !== generation) return;
      let interimText = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const best = result[0];
        if (!best) continue;
        if (result.isFinal) {
          finalText += best.transcript;
          if (Number.isFinite(best.confidence) && best.confidence > 0) finalConfidence = best.confidence;
          alternatives = [...alternatives, ...Array.from(result).slice(1).map(item => item.transcript)];
        } else {
          interimText += best.transcript;
        }
      }
      setHidden(elements.review, false);
      setHidden(elements.actions, true);
      elements.candidate.value = `${finalText}${interimText}`;
      setStatus(interimText ? '正在识别（中间结果，尚未确认）' : '正在完成识别');
    };
    recognition.onerror = event => {
      if (token !== generation || event.error === 'aborted') return;
      showError(`浏览器语音识别失败：${event.error || '未知错误'}。`);
    };
    recognition.onend = () => {
      restoreVideo();
      if (token !== generation || phase === 'cancelled' || phase === 'failed') return;
      if (finalText.trim()) showCandidate({ text: finalText, confidence: finalConfidence, alternatives }, 'browser_streaming');
      else showError('没有识别到完整语音，请重说。');
    };
    phase = 'listening';
    elements.voice.textContent = '⏹ 停止录音';
    setHidden(elements.cancelRecording, false);
    setHidden(elements.review, false);
    setHidden(elements.actions, true);
    if (!preserveStatus) setStatus('正在听；视频音量已降低');
    recognition.start();
  }

  async function start() {
    if (phase === 'listening') return stop();
    const token = ++generation;
    hideReview();
    phase = 'starting';
    try {
      await onListeningStarted();
    } catch (error) {
      showError(`无法进入倾听状态：${error.message}`);
      return;
    }
    if (remoteAvailable && navigatorRef?.mediaDevices?.getUserMedia && MediaRecorderType && fetchImpl) await startMediaRecording(token);
    else if (SpeechRecognitionType) await startBrowserRecognition(token);
    else if (navigatorRef?.mediaDevices?.getUserMedia && MediaRecorderType && fetchImpl) await startMediaRecording(token);
    else showError('当前浏览器不支持可用的语音输入方式。');
  }

  function stop() {
    if (phase !== 'listening') return;
    phase = 'processing';
    elements.voice.textContent = '处理中…';
    elements.voice.disabled = true;
    if (recorder?.state === 'recording') recorder.stop();
    else recognition?.stop();
  }

  function cancel() {
    const shouldCancelListening = phase === 'listening' || phase === 'processing' || phase === 'review';
    generation += 1;
    phase = 'cancelled';
    if (recorder?.state === 'recording') recorder.stop();
    recognition?.abort?.();
    recorder = undefined;
    recognition = undefined;
    stopMediaTracks();
    restoreVideo();
    hideReview();
    resetControls();
    if (shouldCancelListening) void onListeningCancelled();
  }

  function confirm() {
    if (phase !== 'review' || !activeCandidate) return;
    const text = elements.candidate.value.trim();
    if (!text) {
      elements.reasons.textContent = '确认文字不能为空；请修正或重说。';
      return;
    }
    const metadata = {
      source: 'live_asr',
      providerMode: activeCandidate.source,
      confirmationStatus: 'learner_confirmed',
      confirmedAt: new Date().toISOString(),
      corrected: text !== activeCandidate.originalText,
      originalText: activeCandidate.originalText,
      finalText: text,
      eligibleForHighWeightEvidence: highWeightEvidenceEnabled,
      evidenceEligibilityBlockers: highWeightEvidenceEnabled ? [] : ['asr_quality_gate_incomplete'],
    };
    elements.question.value = text;
    onConfirmed(metadata);
    phase = 'confirmed';
    hideReview();
    resetControls();
    elements.question.focus();
  }

  elements.voice.onclick = () => { void start(); };
  elements.cancelRecording.onclick = cancel;
  elements.confirm.onclick = confirm;
  elements.retry.onclick = () => { cancel(); void start(); };
  elements.discard.onclick = cancel;

  return { start, stop, cancel, confirm, getState: () => ({ phase, videoDucked: previousVolume !== undefined }) };
}
