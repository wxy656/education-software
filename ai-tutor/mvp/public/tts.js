export function createTTSController({
  remoteAvailable = false,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  AudioType = globalThis.Audio,
  URLRef = globalThis.URL,
  speechSynthesisRef = globalThis.speechSynthesis,
  SpeechSynthesisUtteranceType = globalThis.SpeechSynthesisUtterance,
}) {
  let generation = 0;
  let current;
  let state = { phase: 'idle', text: '', provider: null };

  function updateControl(run, label, status) {
    if (run.button) run.button.textContent = label;
    report(run, status);
  }

  function report(run, message) {
    if (run.status) run.status.textContent = message;
  }

  function revokeAudioUrl(run) {
    if (!run.audioUrl) return;
    URLRef?.revokeObjectURL?.(run.audioUrl);
    run.audioUrl = undefined;
  }

  function resetControl(run) {
    if (!run.button) return;
    run.button.textContent = '🔊';
    run.button.title = '朗读这段回答';
    run.button.disabled = false;
  }

  function cancel(message = '已停止朗读') {
    if (!current) return { outcome: 'cancelled', provider: null };
    const run = current;
    generation += 1;
    run.controller.abort();
    run.stopAudio?.();
    run.stopBrowser?.();
    revokeAudioUrl(run);
    resetControl(run);
    report(run, message);
    current = undefined;
    state = { phase: 'cancelled', text: run.text, provider: run.provider || null };
    return { outcome: 'cancelled', provider: run.provider || null };
  }

  async function playRemote(run, token) {
    updateControl(run, '⏹', '正在生成语音…');
    const response = await fetchImpl('/api/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: run.text, language: run.language }),
      signal: run.controller.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `TTS Provider returned ${response.status}`);
    }
    const blob = await response.blob();
    if (!blob.size || !blob.type.startsWith('audio/')) throw new Error('TTS Provider returned invalid audio');
    if (token !== generation) throw new DOMException('cancelled', 'AbortError');
    run.audioUrl = URLRef.createObjectURL(blob);
    const audio = new AudioType(run.audioUrl);
    run.audio = audio;
    run.provider = 'remote_tts';
    state = { phase: 'playing', text: run.text, provider: run.provider };
    updateControl(run, '⏹', '正在朗读（远端语音）');
    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (callback, value) => {
        if (settled) return;
        settled = true;
        run.stopAudio = undefined;
        callback(value);
      };
      audio.onended = () => settle(resolve);
      audio.onerror = () => settle(reject, new Error('Audio playback failed'));
      run.stopAudio = () => {
        audio.pause();
        settle(reject, new DOMException('cancelled', 'AbortError'));
      };
      Promise.resolve(audio.play()).catch(error => settle(reject, error));
    });
  }

  async function playBrowser(run, token, fallback) {
    if (!speechSynthesisRef || !SpeechSynthesisUtteranceType) {
      throw new Error('Browser speech synthesis unavailable');
    }
    const utterance = new SpeechSynthesisUtteranceType(run.text);
    utterance.lang = run.language;
    run.provider = 'browser_tts';
    state = { phase: 'playing', text: run.text, provider: run.provider };
    updateControl(
      run,
      '⏹',
      fallback ? '远端语音不可用，正在使用浏览器朗读' : '正在使用浏览器朗读',
    );
    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (callback, value) => {
        if (settled) return;
        settled = true;
        run.stopBrowser = undefined;
        callback(value);
      };
      utterance.onend = () => settle(resolve);
      utterance.onerror = event => settle(reject, new Error(event.error || 'Browser speech failed'));
      run.stopBrowser = () => {
        speechSynthesisRef.cancel();
        settle(reject, new DOMException('cancelled', 'AbortError'));
      };
      if (token !== generation) {
        settle(reject, new DOMException('cancelled', 'AbortError'));
        return;
      }
      speechSynthesisRef.cancel();
      speechSynthesisRef.speak(utterance);
    });
  }

  async function speak(text, controls = {}) {
    const normalizedText = String(text || '').trim();
    if (!normalizedText || controls.textElement?.isConnected === false) {
      report(controls, '文字尚未显示，未启动朗读');
      return { outcome: 'text_only', provider: null };
    }
    if (current) cancel('已被新的朗读替换');
    const token = ++generation;
    const run = {
      token,
      text: normalizedText,
      language: /[\u3400-\u9fff]/.test(normalizedText) ? 'zh-CN' : 'en-GB',
      button: controls.button,
      status: controls.status,
      controller: new AbortController(),
      provider: null,
    };
    current = run;
    state = { phase: 'synthesizing', text: normalizedText, provider: null };

    let remoteFailed = false;
    try {
      if (remoteAvailable && fetchImpl && AudioType && URLRef) {
        try {
          await playRemote(run, token);
        } catch (error) {
          if (token !== generation || error?.name === 'AbortError') {
            return { outcome: 'cancelled', provider: run.provider };
          }
          remoteFailed = true;
          revokeAudioUrl(run);
          await playBrowser(run, token, true);
        }
      } else {
        await playBrowser(run, token, false);
      }
      if (token !== generation) return { outcome: 'cancelled', provider: run.provider };
      state = { phase: 'completed', text: normalizedText, provider: run.provider };
      report(run, run.provider === 'remote_tts' ? '远端朗读完成' : '浏览器朗读完成');
      return { outcome: 'played', provider: run.provider };
    } catch (error) {
      if (token !== generation || error?.name === 'AbortError') {
        return { outcome: 'cancelled', provider: run.provider };
      }
      state = { phase: 'text_only', text: normalizedText, provider: null };
      report(run, remoteFailed
        ? '远端和浏览器语音均不可用，回答文字仍可正常使用'
        : '语音不可用，回答文字仍可正常使用');
      return { outcome: 'text_only', provider: null };
    } finally {
      revokeAudioUrl(run);
      if (token === generation) {
        resetControl(run);
        current = undefined;
      }
    }
  }

  function attach({ button, status, text, textElement }) {
    button.textContent = '🔊';
    button.title = '朗读这段回答';
    button.onclick = () => {
      if (current?.button === button) cancel();
      else void speak(text, { button, status, textElement });
    };
  }

  return {
    attach,
    speak,
    cancel,
    getState: () => ({ ...state }),
  };
}
