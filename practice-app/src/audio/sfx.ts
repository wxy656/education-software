export type SoundCue = 'move' | 'toggle' | 'correct' | 'incorrect' | 'complete';

type Tone = [frequency: number, duration: number, delay: number, gain: number, type?: OscillatorType];

const CUES: Record<SoundCue, Tone[]> = {
  move: [[520, 0.045, 0, 0.06, 'sine']],
  toggle: [[660, 0.06, 0, 0.09, 'triangle'], [880, 0.07, 0.045, 0.08, 'triangle']],
  correct: [[523.25, 0.09, 0, 0.11, 'triangle'], [659.25, 0.11, 0.08, 0.11, 'triangle'], [783.99, 0.16, 0.16, 0.1, 'triangle']],
  incorrect: [[340, 0.12, 0, 0.08, 'sine'], [280, 0.18, 0.11, 0.07, 'sine']],
  complete: [
    [523.25, 0.1, 0, 0.1, 'triangle'],
    [659.25, 0.1, 0.09, 0.1, 'triangle'],
    [783.99, 0.12, 0.18, 0.1, 'triangle'],
    [1046.5, 0.24, 0.28, 0.11, 'triangle'],
  ],
};

let audioContext: AudioContext | null = null;

function getContext() {
  const Ctor = window.AudioContext
    ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioContext || audioContext.state === 'closed') audioContext = new Ctor();
  return audioContext;
}

export function playSoundCue(cue: SoundCue) {
  try {
    const ctx = getContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') void ctx.resume();
    const base = ctx.currentTime + 0.005;
    for (const [frequency, duration, delay, peak, type = 'sine'] of CUES[cue]) {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = type;
      oscillator.frequency.setValueAtTime(frequency, base + delay);
      gain.gain.setValueAtTime(0.0001, base + delay);
      gain.gain.linearRampToValueAtTime(peak, base + delay + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, base + delay + duration);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(base + delay);
      oscillator.stop(base + delay + duration + 0.02);
    }
  } catch {
    // Sound feedback is purely optional and must never disrupt practice.
  }
}
