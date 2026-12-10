const D2 = 73.42, A2 = 110, D3 = 146.83, E3 = 164.81, Fs3 = 185, A3 = 220;
const D4 = 293.66, E4 = 329.63, Fs4 = 369.99, A4 = 440, B4 = 493.88;
const D5 = 587.33, E5 = 659.25, Fs5 = 739.99, A5 = 880, D6 = 1174.66, E6 = 1318.51;
const heartNotes = [D4, E4, Fs4, A4, B4, D5, Fs5];
const hallPhrases = [
  [[D4, A4], [A4, D5], [D4, E4]],
  [[D4, A4, D5], [E4, A4, Fs5], [Fs4, A4, D5]],
  [[D4, A4, Fs5, E5], [E4, B4, D5, Fs5], [D4, E4, A4, D5], [Fs4, A4, D5, E5]]
];
const bronzeModes = [.5, 1, 1.5, 2, 2.5, 3, 4.02];
const bronzeLevels = [.48, 1, .28, .38, .13, .10, .045];
const earlyReflections = [.018, .026, .035, .045, .057, .069];
const clip = Float32Array.from({ length: 257 }, (_, i) => Math.tanh(1.7 * (i / 128 - 1)));
const outputCeiling = Float32Array.from({ length: 1025 }, (_, i) => {
  const sample = i / 256 - 2, level = Math.abs(sample);
  if (level <= .80) return sample;
  return Math.sign(sample) * (.80 + .19 * (1 - Math.exp((.80 - level) / .19)));
});

export const POOL_SPLASH_TIMES = [.581, .642, .713, .746, .838, .929, 1.037];

function stoneHall(ctx) {
  const rate = ctx.sampleRate;
  const impulse = ctx.createBuffer(2, Math.floor(rate * 2.2), rate);
  const preDelay = Math.ceil(rate * .016);
  const highpass = 1 - Math.exp(-2 * Math.PI * 95 / rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    const reflections = earlyReflections.map((time, i) => Math.round((time + (i % 2 ? ch : -ch) * .0015) * rate));
    let low = 0, bass = 0;
    for (let i = preDelay; i < data.length; i++) {
      const t = (i - preDelay) / rate;
      const cutoff = 630 + 5400 * Math.exp(-t * 3.6);
      low += (1 - Math.exp(-2 * Math.PI * cutoff / rate)) * (Math.random() * 2 - 1 - low);
      bass += highpass * (low - bass);
      data[i] = (low - bass) * .22 * (1 - Math.exp(-t * 23)) * Math.exp(-t * 3.3)
        * Math.min(1, (data.length - i) / (rate * .11));
    }
    for (const [j, onset] of reflections.entries()) {
      const length = Math.round(rate * (.004 + j * .00035));
      let scatter = 0;
      for (let i = 0; i < length; i++) {
        scatter = scatter * .62 + (Math.random() * 2 - 1) * .38;
        data[onset + i] += scatter * Math.sin(Math.PI * i / length) * (.19 - j * .017);
      }
    }
  }
  return impulse;
}

export function createSfx(isSoundEnabled, getResetHoldDuration) {
  let ctx, outlet, dry, hallSend, mixBus, impulse, noiseBuffer;
  let voices = new Map();
  let ambience, hold, motifTimer = null;
  let heartCount = 0, quietUntil = 0;

  function gain(level) {
    const node = ctx.createGain();
    node.gain.value = level;
    return node;
  }
  function mix() {
    mixBus = gain(1);
    dry = gain(1);
    hallSend = gain(.80);
    const hall = ctx.createConvolver();
    hall.buffer = impulse;
    dry.connect(mixBus);
    dry.connect(gain(.24)).connect(hall);
    hallSend.connect(hall).connect(gain(.30)).connect(mixBus).connect(outlet);
  }
  function ensureAudio() {
    if (!isSoundEnabled()) return false;
    if (!ctx) {
      const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Audio) return false;
      ctx = new Audio();
      outlet = gain(.78);
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -8;
      compressor.knee.value = 12;
      compressor.ratio.value = 3.5;
      compressor.attack.value = .004;
      compressor.release.value = .14;
      const ceiling = ctx.createWaveShaper();
      ceiling.curve = outputCeiling;
      // The half-gain maps peaks up to twice full scale into the ceiling curve.
      outlet.connect(compressor).connect(gain(.5)).connect(ceiling).connect(ctx.destination);
      const rate = ctx.sampleRate;
      noiseBuffer = ctx.createBuffer(1, rate, rate);
      const samples = noiseBuffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
      impulse = stoneHall(ctx);
    }
    if (!mixBus) mix();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return true;
  }
  function unlock() {
    if (!ensureAudio()) return false;
    syncDrone(heartCount);
    return true;
  }
  function start(source, at, end = Infinity, group = voices) {
    group.set(source, { at, end });
    source.onended = () => { group.delete(source); source.disconnect(); };
    source.start(at);
    if (end < Infinity) source.stop(end);
  }
  function stop(group, when) {
    for (const [source, { at, end }] of group) {
      if (when >= end) continue;
      // WebKit can reject a second stop on a source with a scheduled end.
      try { source.stop(Math.min(end, Math.max(at + .001, when))); } catch {}
    }
    group.clear();
  }
  // Use the audio clock for fades and eclipse recovery, even if the tab is throttled.
  function after(when, callback) {
    const clock = ctx.createConstantSource();
    clock.offset.value = 0;
    clock.connect(outlet);
    clock.onended = () => { clock.disconnect(); callback(); };
    clock.start(ctx.currentTime);
    clock.stop(when);
  }
  function cut() {
    stopAmbience();
    if (!mixBus) return;
    const bus = mixBus, now = ctx.currentTime, end = now + .035;
    bus.gain.setValueAtTime(1, now);
    bus.gain.linearRampToValueAtTime(0, end);
    stop(voices, end);
    if (hold) stop(hold.sources, end);
    hold = mixBus = null;
    voices = new Map();
    after(end, () => bus.disconnect());
  }
  function eclipse(seconds) {
    const until = quietUntil = ctx.currentTime + seconds;
    stopAmbience();
    after(until, () => {
      if (quietUntil === until) syncDrone(heartCount);
    });
  }

  function oscillator(hz, type = 'sine') {
    const source = ctx.createOscillator();
    source.type = type;
    source.frequency.value = hz;
    return source;
  }
  function panner(bus, from, to = from, seconds = 0) {
    const node = ctx.createStereoPanner();
    node.pan.value = from;
    if (seconds) {
      const now = ctx.currentTime;
      node.pan.setValueAtTime(from, now);
      node.pan.linearRampToValueAtTime(to, now + seconds);
    }
    node.connect(bus);
    return node;
  }
  function connect(amp, bus, pan, space) {
    const output = pan ? panner(bus, pan) : bus;
    amp.connect(output);
    if (space) (pan ? output : amp).connect(hallSend);
  }
  function envelope(param, at, seconds, volume, attack, sustain) {
    const end = at + seconds;
    param.setValueAtTime(.00001, at);
    param.linearRampToValueAtTime(volume, at + attack);
    if (sustain) param.setValueAtTime(volume, at + sustain);
    param.exponentialRampToValueAtTime(volume * .008, end - .002);
    param.linearRampToValueAtTime(0, end);
  }
  // Cue delays are relative to the audio clock.
  function voice(hz, seconds, volume, { delay = 0, type = 'sine', to = hz, attack = .006, sustain = 0,
    cutoff = 5000, damp = cutoff, bus = dry, group = voices, pan = 0, space = false, grit = false, overtone = 0 } = {}) {
    const at = ctx.currentTime + delay, end = at + seconds;
    const source = oscillator(hz, type), filter = ctx.createBiquadFilter(), amp = gain(0);
    if (to !== hz) {
      source.frequency.setValueAtTime(hz, at);
      source.frequency.exponentialRampToValueAtTime(to, end);
    }
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff, at);
    if (damp !== cutoff) filter.frequency.exponentialRampToValueAtTime(damp, end);
    source.connect(filter);
    if (grit) {
      const shaper = ctx.createWaveShaper();
      shaper.curve = clip;
      filter.connect(shaper).connect(amp);
    } else filter.connect(amp);
    if (overtone) {
      const upper = oscillator(hz * 2);
      upper.connect(gain(overtone)).connect(filter);
      start(upper, at, end, group);
    }
    envelope(amp.gain, at, seconds, volume, attack, sustain);
    connect(amp, bus, pan, space);
    start(source, at, end, group);
  }
  function noise(seconds, volume, hz, to, { delay = 0, type = 'bandpass', attack = .006, sustain = 0,
    bus = dry, group = voices, pan = 0, space = false, q = 1 } = {}) {
    const at = ctx.currentTime + delay;
    const source = ctx.createBufferSource(), filter = ctx.createBiquadFilter(), amp = gain(0);
    source.buffer = noiseBuffer;
    source.loop = true;
    filter.type = type;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(hz, at);
    if (to !== hz) filter.frequency.exponentialRampToValueAtTime(to, at + seconds);
    envelope(amp.gain, at, seconds, volume, attack, sustain);
    source.connect(filter).connect(amp);
    connect(amp, bus, pan, space);
    start(source, at, at + seconds, group);
  }
  function modalBell(hz, seconds, volume, delay = 0) {
    bronzeModes.forEach((ratio, i) => {
      const length = seconds / (1 + i * .32);
      voice(hz * ratio, length, volume * bronzeLevels[i], { delay, attack: .012, space: true });
      if (i === 1 || i === 3) {
        voice(hz * ratio + (i === 1 ? .52 : -.66), length, volume * bronzeLevels[i] * .23,
          { delay, attack: .019, pan: i === 1 ? -.24 : .24, space: true });
      }
    });
    noise(.044, volume * .24, hz * 7, hz * 4, { delay, attack: .004, q: .8 });
  }
  function harpPluck(hz, seconds, volume, opts = {}) {
    voice(hz, seconds, volume, { type: 'triangle', overtone: .18, cutoff: hz * 5.2,
      damp: hz * 1.35, attack: .009, ...opts });
    noise(.019, volume * .12, hz * 4.2, hz * 2.3, { ...opts, attack: .003, q: .7 });
  }
  function thud(hz, volume, { delay = 0, bus = dry, group = voices } = {}) {
    voice(hz, .24, volume, { to: hz * .44, cutoff: 440, grit: true, delay, bus, group });
    noise(.067, volume * .60, 830, 230, { type: 'lowpass', attack: .003, delay, bus, group });
  }
  function mechClick(hz, volume, { delay = 0, pan = 0 } = {}) {
    noise(.024, volume * .56, hz * 9, hz * 5, { delay, pan, attack: .0015, q: .85 });
    voice(hz * 4, .030, volume * .48, { delay, pan, attack: .002, cutoff: 3200 });
    voice(hz * 1.5, .048, volume * .42, { delay, pan, attack: .004, cutoff: 1700 });
  }
  function beats(delay, bus, volume, group = voices) {
    voice(D2, .19, volume, { delay, to: 52, cutoff: 210, grit: true, bus, group });
    voice(55, .16, volume * .77, { delay: delay + .15, to: 42, cutoff: 190, grit: true, bus, group });
  }

  function buildAmbience(now) {
    const ambienceBus = gain(0), filter = ctx.createBiquadFilter(), sources = new Map();
    const lfo = oscillator(.11);
    filter.type = 'lowpass';
    filter.frequency.value = 760;
    filter.connect(ambienceBus).connect(dry);
    ambienceBus.connect(gain(.48)).connect(hallSend);
    lfo.connect(gain(115)).connect(filter.frequency);
    start(lfo, now, Infinity, sources);
    const layers = [D3, A3, D4, E4, Fs4, A4].map((hz, i) => {
      const amp = gain(0);
      const osc = oscillator(hz, i < 2 ? 'triangle' : 'sine');
      osc.connect(i === 2 ? panner(amp, -.31) : amp);
      amp.connect(filter);
      start(osc, now, Infinity, sources);
      if (i === 0 || i === 2) {
        const companion = oscillator(i === 0 ? D2 : D4 + .36);
        companion.connect(gain(i === 0 ? .14 : .72)).connect(i === 2 ? panner(amp, .34) : amp);
        start(companion, now, Infinity, sources);
      }
      return amp.gain;
    });
    return { bus: ambienceBus, layers, sources, phraseIndex: 0 };
  }
  function stopAmbience() {
    if (motifTimer !== null) {
      clearTimeout(motifTimer);
      motifTimer = null;
    }
    if (!ambience) return;
    const now = ctx.currentTime;
    ambience.bus.gain.setTargetAtTime(0, now, .070);
    stop(ambience.sources, now + .48);
    ambience = null;
  }
  function ambienceActive() {
    return heartCount >= 1 && heartCount <= 6 && isSoundEnabled() && !hold && ctx.currentTime >= quietUntil;
  }
  function scheduleMotif(first = false) {
    motifTimer = setTimeout(() => {
      motifTimer = null;
      if (!ambienceActive()) { stopAmbience(); return; }
      const tier = Math.floor((heartCount - 1) / 2);
      const phrases = hallPhrases[tier];
      const phrase = phrases[ambience.phraseIndex++ % phrases.length];
      const spacing = .46 + Math.random() * .08;
      // Route the plucks through the same hall send and fade as the drone.
      phrase.forEach((hz, i) => harpPluck(hz, 1.24, [.044, .034, .040, .032][i] + tier * .002, {
        bus: ambience.bus, group: ambience.sources, pan: (i - (phrase.length - 1) / 2) * .13, delay: i * spacing
      }));
      scheduleMotif();
    }, first ? 1600 + Math.random() * 600 : 4200 + Math.random() * 1400);
  }
  function syncDrone(count) {
    heartCount = count;
    if (!ctx || !ambienceActive()) { stopAmbience(); return; }
    const now = ctx.currentTime;
    if (!mixBus) mix();
    if (!ambience) {
      ambience = buildAmbience(now);
      ambience.bus.gain.setTargetAtTime(1, now, .18);
      scheduleMotif(true);
    }
    ambience.layers.forEach((amp, i) => amp.setTargetAtTime(i < count ? .033 / (1 + i * .32) : 0, now, .19));
  }

  function audible() { return unlock() && ctx.currentTime >= quietUntil; }
  function heartAdd(count) {
    if (!audible()) return;
    noise(.08, .18, 850, 3500, { attack: .061, q: 1.6 });
    thud(104, .38, { delay: .08 });
    noise(.058, .09, 3200, 4650, { delay: .082, attack: .003, q: 1.25 });
    modalBell(heartNotes[count - 1], .39, .105, .085);
    if (count < 7) beats(.23, dry, .23);
  }
  function promoReady() {
    if (!ensureAudio()) return;
    eclipse(.42);
    noise(.40, .283, 320, 2100, { attack: .31, sustain: .35, q: 1.7 });
    [D4, E4, Fs4, A4, D5, E5].forEach((hz, i) =>
      harpPluck(hz, .24, .040 + i * .004, { delay: .032 + i * .054, pan: (i - 2.5) * .17 }));
    voice(D2, 2.7, .19, { delay: .40, attack: .044, cutoff: 280, space: true });
    modalBell(D3, 3.4, .31, .40);
    [D5, Fs5, A5, D6, E6].forEach((hz, i) =>
      harpPluck(hz, 1.9 - i * .14, .091 - i * .009,
        { delay: [.40, .45, .51, .57, .64][i], pan: (i - 2) * .26, space: true }));
  }
  function promoConsume() {
    if (!ensureAudio()) return;
    const bus = panner(dry, -.53, .24, .55);
    noise(.55, .43, 540, 1660, { bus, attack: .29, sustain: .46, q: .85 });
    voice(D3, .55, .255, { bus, attack: .23, sustain: .39, cutoff: 420 });
    [D4, E4, Fs4, A4, B4, D5, E5].forEach((hz, i) =>
      harpPluck(hz, .23 - i * .014, .106 + i * .008,
        { bus, delay: [.014, .127, .219, .295, .355, .400, .433][i] }));
  }
  function promoAscend() {
    if (!audible()) return;
    const bus = panner(dry, -.76, .76, .72);
    bus.connect(hallSend);
    noise(.72, .46, 490, 2450, { bus, attack: .29, sustain: .55, q: 1.15 });
    noise(.72, .37, 205, 710, { bus, type: 'lowpass', attack: .32, sustain: .55, q: .75 });
    voice(D3, .72, .269, { bus, type: 'triangle', cutoff: 520, attack: .26, sustain: .53 });
    [D4, Fs4, A4, D5, Fs5].forEach((hz, i) =>
      harpPluck(hz, .38, .14 + i * .017, { bus, delay: .08 + i * .082 }));
  }
  function medalUnlock() {
    if (!audible()) return;
    thud(116, .32);
    mechClick(D3, .18, { delay: .035 });
  }
  function medalAction(stage, focused = false) {
    if (!audible()) return;
    const v = focused ? .76 : 1, tail = focused ? .84 : 1;
    if (stage === 1) {
      [D3, Fs3, A3].forEach((hz, i) =>
        mechClick(hz, (.17 + i * .06) * v, { delay: [0, .11, .24][i], pan: (i - 1) * .18 }));
      thud(94, .55 * v, { delay: .255 });
      [D3, A3, D4, Fs4].forEach((hz, i) => voice(hz, 1.42 * tail, [.25, .16, .13, .06][i] * v,
        { delay: .28 + i * .024, type: 'triangle', cutoff: 680, attack: .052, space: true }));
      noise(.94 * tail, .17 * v, 640, 300, { delay: .24, type: 'lowpass', attack: .16, q: .65 });
    } else if (stage === 2) {
      [0, .034, .084, .152].forEach((delay, i) =>
        mechClick(A3 + i * 11, (.10 + i * .018) * v, { delay, pan: i * .14 - .27 }));
      voice(E6 * 2, .071, .065 * v, { delay: .18, attack: .003, space: true });
      [0, .34, .68].forEach((offset, echo) => {
        [A4, E5, A5, D6].forEach((hz, i) =>
          voice(hz, (.98 - i * .15) * tail, .27 * v * .52 ** echo / (1 + i * 1.45),
            { delay: .18 + offset, attack: .008, pan: (echo === 1 ? -.32 : .24) * echo, space: true }));
      });
      [A2, E3, A3].forEach((hz, i) => voice(hz, 1.85 * tail, .13 * v / (1 + i * .65),
        { delay: .17, attack: .31, sustain: .47, cutoff: 480, space: true }));
    } else {
      const bus = panner(dry, -.73, .73, 1.18 * tail);
      noise(1.18 * tail, .29 * v, 280, 1340, { bus, attack: .23, q: .72 });
      [D4, Fs4, A4, B4, D5, E5, Fs5, A5].forEach((hz, i) =>
        harpPluck(hz, 1.08 * tail, .143 * v, { delay: .06 + i * .055, pan: (i - 3.5) * .19, space: true }));
      [D3, A3, Fs4, D5].forEach((hz, i) => voice(hz, 1.65 * tail, .144 * v / (1 + i * .5),
        { delay: .08, attack: .28, sustain: .48, cutoff: 690, space: true }));
    }
  }

  function startHold() {
    if (hold || !ensureAudio() || ctx.currentTime < quietUntil) return;
    stopAmbience();
    const bus = gain(1), group = new Map();
    bus.connect(dry);
    hold = { bus, sources: group };
    const duration = getResetHoldDuration(), now = ctx.currentTime;
    // Two octave crossings under a stationary Gaussian spectrum create the Shepard rise.
    for (let octave = -2; octave <= 4; octave++) {
      const hz = D2 * 2 ** octave, osc = oscillator(hz), amp = gain(0);
      osc.frequency.setValueAtTime(hz, now);
      osc.frequency.exponentialRampToValueAtTime(hz * 4, now + duration);
      const levels = Float32Array.from({ length: 96 }, (_, i) => {
        const t = i / 95;
        return (.08 + t * .06) * Math.exp(-.65 * (octave + 2 * t - 1.8) ** 2);
      });
      amp.gain.setValueCurveAtTime(levels, now, duration);
      amp.gain.linearRampToValueAtTime(0, now + duration + .085);
      osc.connect(amp).connect(bus);
      start(osc, now, now + duration + .09, group);
    }
    noise(duration, .49, 135, 860, { attack: duration * .65, sustain: duration * .91, q: 2.2, bus, group });
    voice(46, duration, .19, { type: 'triangle', to: 62, cutoff: 290, attack: duration * .69, grit: true, bus, group });
    for (let t = 0; t < duration; t += .48 - .25 * t / duration) beats(t, bus, .17 + .19 * t / duration, group);
  }
  function releaseHold() {
    if (!hold) return;
    const now = ctx.currentTime;
    hold.bus.gain.setTargetAtTime(0, now, .009);
    stop(hold.sources, now + .045);
    hold = null;
    if (!unlock()) return;
    [0, .031, .076, .125].forEach((delay, i) => mechClick(A3 - i * 22, .18 / (1 + i * .48), { delay }));
    thud(120, .21, { delay: .127 });
    noise(.21, .12, 910, 400, { q: .72 });
  }
  function silence() {
    cut();
    if (ctx) eclipse(.05);
  }
  function hammerSmash() {
    if (!unlock()) return;
    const delay = Math.max(0, quietUntil - ctx.currentTime);
    const strike = delay + .018, impact = gain(.80);
    // Soften the combined crest before the strike reaches the main compressor.
    const shaper = ctx.createWaveShaper();
    shaper.curve = clip;
    impact.connect(shaper).connect(gain(.705)).connect(dry);
    thud(108, 1.28, { delay: strike, bus: impact });
    voice(82, .24, .86, { to: 26, grit: true, cutoff: 255, attack: .038, delay: strike + .018, bus: impact });
    noise(.24, .92, 2900, 280, { delay: strike, q: .70, bus: impact });
    [520, 770, 1120, 1790, 2520].forEach((hz, i) => {
      const hit = delay + .016 + i * .022;
      noise(.037, .13, hz * 1.6, hz, { delay: hit, pan: i * .26 - .52, attack: .003, q: 1.35 });
      voice(hz, .091, .065, { delay: hit, pan: i * .26 - .52, attack: .003 });
    });
    noise(1.26, .36, 190, 100, { delay: delay + .04, type: 'lowpass', attack: .039, q: .7, space: true });
    voice(D2, 1.09, .23, { delay: delay + .04, cutoff: 200, attack: .045, space: true });
    noise(.42, .108, 1550, 620, { delay: delay + .28, attack: .060, q: .75 });
    POOL_SPLASH_TIMES.forEach((time, i) => {
      const hz = [2320, 3540, 2810, 4180, 1930, 3310, 2670][i];
      const pan = [-.49, .23, -.13, .47, -.30, .11, .35][i];
      const level = [.112, .193, .190, .175, .215, .196, .190][i];
      noise([.029, .019, .026, .017, .031, .020, .024][i], level,
        hz, hz, { delay: delay + time, pan, attack: .002, sustain: .007, q: .95 });
      voice([3120, 3700, 2640, 3880, 2480, 3430, 2920][i], .025, .045 - i * .002,
        { delay: delay + time + .003, pan, attack: .002 });
    });
  }
  function heartUndo() {
    if (!audible()) return;
    mechClick(D4, .32);
    harpPluck(Fs4, .30, .357, { delay: .024 });
    harpPluck(D4, .29, .25, { delay: .105 });
    noise(.23, .12, 1280, 450, { delay: .031, q: .77 });
  }
  function medalUndo(stage = 1) {
    if (!audible()) return;
    const bezelNote = [D3, A3, D4][stage - 1];
    thud(96, .93);
    mechClick(bezelNote, .34, { delay: .048 });
    mechClick(D3, .26, { delay: .094 });
    noise(.35, .235, 1250, 360, { delay: .046, attack: .053, q: .86, space: true });
    voice(bezelNote, .32, .25, { delay: .055, attack: .037, space: true });
    heartNotes.slice(0, 6).forEach((hz, i) =>
      harpPluck(hz, .22, .176 - i * .006, { delay: .22 + i * .04, pan: (i - 2.5) * .14 }));
  }
  function stoneThud() {
    if (!audible()) return;
    thud(88, .82);
    noise(.037, .20, 2050, 790, { attack: .002, q: .85 });
  }
  return {
    unlock, syncDrone, heartAdd, promoReady, promoConsume, promoAscend, medalUnlock, medalAction,
    startHold, releaseHold, silence, hammerSmash, heartUndo, medalUndo,
    mute() { cut(); quietUntil = 0; },
    stoneThud,
    cornerClick(hz = 320) { if (audible()) mechClick(hz * (.97 + Math.random() * .06), .93); }
  };
}
