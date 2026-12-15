export function createSpokenStream({
  onText,
  onStatus = () => {},
  onDone = () => {},
  synthesis = globalThis.speechSynthesis,
  Utterance = globalThis.SpeechSynthesisUtterance,
}) {
  let text = '';
  let queued = 0;
  let current;
  let finished = false;
  let cancelled = false;
  let silent = !synthesis || !Utterance;
  let timer;
  let startTimer;
  let done = false;
  const clearTimers = () => { clearInterval(timer); clearTimeout(startTimer); };
  const complete = () => {
    if (done || cancelled || !finished || current || queued < text.length) return;
    done = true;
    onStatus(silent ? '文字模式，可点击朗读' : '回答已播完');
    onDone(text);
  };
  function pump() {
    if (cancelled || current) return;
    if (silent) {
      queued = text.length;
      onText(text);
      complete();
      return;
    }
    const pending = text.slice(queued);
    const boundary = /[。！？!?；;\n]|[，,]\s*/.exec(pending);
    let length = boundary ? boundary.index + boundary[0].length : 0;
    if (!length && pending.length >= 60) length = pending.lastIndexOf(' ', 60) + 1 || 60;
    if (!length && finished) length = pending.length;
    if (!length) { complete(); return; }
    const offset = queued;
    const sentence = pending.slice(0, length);
    const utterance = new Utterance(sentence);
    utterance.lang = /[\u3400-\u9fff]/.test(sentence) ? 'zh-CN' : 'en-GB';
    current = utterance;
    queued += length;
    let revealed = 0;
    const reveal = count => {
      if (cancelled || current !== utterance) return;
      revealed = Math.max(revealed, Math.min(sentence.length, count));
      onText(text.slice(0, offset + revealed));
    };
    const fail = () => {
      if (cancelled || current !== utterance) return;
      clearTimers();
      current = undefined;
      silent = true;
      synthesis.cancel();
      pump();
    };
    utterance.onstart = () => {
      if (cancelled || current !== utterance) return;
      clearTimeout(startTimer);
      onStatus('正在朗读');
      const started = performance.now();
      const charsPerSecond = utterance.lang === 'zh-CN' ? 5 : 12;
      timer = setInterval(() => reveal(Math.min(sentence.length - 1, 1 + Math.floor((performance.now() - started) / 1000 * charsPerSecond))), 60);
    };
    utterance.onboundary = event => {
      if (cancelled || current !== utterance || !Number.isFinite(event.charIndex)) return;
      if (event.name === 'sentence' && event.charIndex === 0 && !event.charLength) return;
      clearInterval(timer);
      reveal(event.charIndex + (event.charLength || 1));
    };
    utterance.onend = () => {
      if (cancelled || current !== utterance) return;
      clearTimers();
      reveal(sentence.length);
      current = undefined;
      pump();
    };
    utterance.onerror = fail;
    startTimer = setTimeout(fail, 4000);
    try { synthesis.speak(utterance); } catch { fail(); }
  }
  return {
    push(delta) {
      if (cancelled || finished) return;
      text += delta;
      pump();
    },
    finish() { if (!cancelled) { finished = true; pump(); } },
    mute() {
      if (cancelled) return;
      clearTimers();
      if (current) { current = undefined; synthesis?.cancel(); }
      silent = true;
      pump();
      onStatus('已停止朗读，继续显示文字');
    },
    cancel({ reveal = true } = {}) {
      if (cancelled) return;
      cancelled = true;
      clearTimers();
      if (current) { current = undefined; synthesis?.cancel(); }
      if (reveal) onText(text);
      onStatus('已停止朗读');
    },
    get text() { return text; },
  };
}
