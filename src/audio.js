const A1 = 55, D2 = 73.42, A2 = 110, D3 = 146.83, E3 = 164.81, Fs3 = 185, A3 = 220;
const D4 = 293.66, E4 = 329.63, Fs4 = 369.99, A4 = 440, B4 = 493.88;
const D5 = 587.33, E5 = 659.25, Fs5 = 739.99, A5 = 880, B5 = 987.77, D6 = 1174.66;
const forgeNotes = [D3, E3, A3, D4, E4, A4];
const SAMPLE_URLS = {
  heart: './assets/sfx_wav/blacksmith_hammer.wav',
  promoReady: './assets/sfx_wav/three_units_upgrade.wav',
  promoAscend: './assets/sfx_wav/map_levelup_upgrade.wav'
};
const HEART_RATES = [.96, .99, 1.02, 1.05, 1.08, 1.11, 1.15];
const SMASH_LEAD = .05;
export const MEDAL_ECHO_DELAY = .60;
const hallPhrases = [
  [[D3, A3], [A3, D4], [D4, A3]],
  [[D3, A3, D4], [E4, A3, D4], [D3, A3, E4]],
  [[D3, A3, D4, E4], [A3, E4, D4, A3], [D3, E3, A3, D4]]
];
const crystalModes = [1, 2, 3.01, 4.18];
const crystalLevels = [1, .46, .24, .13];
const bronzeModes = [
  // Frequency, decay, and level relative to the bell's prime.
  [.5, 1, .67], [1, .88, 1], [1.5, .65, .27], [2, .42, .23], [2.4, .25, .15], [3, .15, .09]
];
const earlyReflections = [.018, .026, .035, .045, .057, .069];
const clip = Float32Array.from({ length: 257 }, (_, i) => Math.tanh(1.7 * (i / 128 - 1)));
const outputCeiling = Float32Array.from({ length: 1025 }, (_, i) => {
  const sample = i / 256 - 2, level = Math.abs(sample);
  if (level <= .80) return sample;
  return Math.sign(sample) * (.80 + .19 * (1 - Math.exp((.80 - level) / .19)));
});

function harpString(ctx, hz) {
  const rate = ctx.sampleRate;
  const buffer = ctx.createBuffer(1, Math.round(rate * 1.5), rate);
  const samples = buffer.getChannelData(0);
  // Compensate for the phase delay of the damping filter in the string loop.
  const damping = hz === D4 ? .54 : .62;
  const period = rate / hz - (1 - damping) / damping;
  const whole = Math.floor(period), fraction = period - whole;
  const string = new Float32Array(whole + 2);
  let seed = Math.round(hz * 100);
  const excitation = Float32Array.from(string, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  });
  const pluck = Math.round(period * .23);
  const body = [185, 410].map(frequency => {
    const angle = 2 * Math.PI * frequency / rate;
    const decay = Math.exp(-angle / 5);
    return { coefficient: 2 * decay * Math.cos(angle), decay: decay ** 2, drive: 1 - decay, a: 0, b: 0 };
  });
  let wood = 0, feedback = 0, peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const index = i % string.length;
    const delayed = string[(index + 2) % string.length] * (1 - fraction)
      + string[(index + 1) % string.length] * fraction;
    feedback += damping * (delayed - feedback);
    const signal = i < string.length
      ? excitation[i] - excitation[(i + pluck) % string.length]
      : feedback * .987;
    string[index] = signal;
    wood += .18 * (signal - wood);
    let resonance = 0;
    for (const mode of body) {
      const next = mode.coefficient * mode.a - mode.decay * mode.b + mode.drive * signal;
      mode.b = mode.a;
      mode.a = next;
      resonance += next;
    }
    const attack = Math.min(1, i / (rate * .0012));
    const tail = Math.min(1, (samples.length - 1 - i) / (rate * .12));
    samples[i] = (.31 * signal + .69 * wood + .026 * resonance) * attack * tail;
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  for (let i = 0; i < samples.length; i++) samples[i] *= .96 / peak;
  return { buffer, hz };
}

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

function decodePcmWav(ctx, arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 44 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) return null;
  let format = 0, channels = 0, sampleRate = 0, bits = 0, dataOffset = 0, dataSize = 0;
  for (let pos = 12; pos + 8 <= arrayBuffer.byteLength;) {
    const id = view.getUint32(pos), size = view.getUint32(pos + 4, true);
    if (id === 0x666d7420) {
      format = view.getUint16(pos + 8, true);
      channels = view.getUint16(pos + 10, true);
      sampleRate = view.getUint32(pos + 12, true);
      bits = view.getUint16(pos + 22, true);
    } else if (id === 0x64617461) {
      dataOffset = pos + 8;
      dataSize = Math.min(size, arrayBuffer.byteLength - dataOffset);
      break;
    }
    pos += 8 + size + (size & 1);
  }
  if (format !== 1 || bits !== 16 || !channels || !sampleRate || !dataSize) return null;
  const frames = Math.floor(dataSize / (channels * 2));
  const buffer = ctx.createBuffer(channels, frames, sampleRate);
  for (let ch = 0; ch < channels; ch++) {
    const out = buffer.getChannelData(ch);
    for (let i = 0; i < frames; i++) out[i] = view.getInt16(dataOffset + (i * channels + ch) * 2, true) / 32768;
  }
  return buffer;
}

export function createSfx(isSoundEnabled, getResetHoldDuration) {
  let ctx, outlet, dry, hallSend, mixBus, impulse, noiseBuffer, harpStrings;
  let voices = new Map();
  let ambience, hold, motifTimer = null;
  let heartCount = 0, quietUntil = 0;
  const rawSamples = {}, decodedSamples = {};

  function decodeSample(key) {
    if (decodedSamples[key]) return decodedSamples[key];
    const raw = rawSamples[key];
    if (!ctx || !raw) return null;
    const pcm = decodePcmWav(ctx, raw);
    if (pcm) return (decodedSamples[key] = pcm);
    if (ctx.decodeAudioData) {
      ctx.decodeAudioData(raw.slice(0)).then(buf => { decodedSamples[key] = buf; }).catch(() => {});
    }
    return null;
  }
  if (typeof location !== 'undefined' && typeof fetch === 'function') {
    for (const [key, url] of Object.entries(SAMPLE_URLS)) {
      fetch(url).then(res => (res.ok ? res.arrayBuffer() : null)).then(buf => {
        if (!buf) return;
        rawSamples[key] = buf;
        if (ctx) decodeSample(key);
      }).catch(() => {});
    }
  }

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
      // Keep layered transients repeatable across audio sessions.
      let seed = 1;
      for (let i = 0; i < samples.length; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        samples[i] = seed / 2 ** 31 - 1;
      }
      impulse = stoneHall(ctx);
      harpStrings = [harpString(ctx, D4), harpString(ctx, D5)];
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
  function start(source, at, end = Infinity, group = voices, offset) {
    group.set(source, { at, end });
    source.onended = () => { group.delete(source); source.disconnect(); };
    if (offset !== undefined) source.start(at, offset);
    else source.start(at);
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
    glide = seconds, cutoff = 5000, bus = dry, group = voices, pan = 0, space = false, grit = false } = {}) {
    const at = ctx.currentTime + delay, end = at + seconds;
    const source = oscillator(hz, type), filter = ctx.createBiquadFilter(), amp = gain(0);
    if (to !== hz) {
      source.frequency.setValueAtTime(hz, at);
      source.frequency.exponentialRampToValueAtTime(to, at + glide);
    }
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff, at);
    source.connect(filter);
    if (grit) {
      const shaper = ctx.createWaveShaper();
      shaper.curve = clip;
      filter.connect(shaper).connect(amp);
    } else filter.connect(amp);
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
  function crystal(hz, seconds, volume, { delay = 0, pan = 0, space = true, bus = dry } = {}) {
    crystalModes.forEach((ratio, i) => voice(hz * ratio, seconds / (1 + i * .62), volume * crystalLevels[i],
      { delay, pan, space, bus, attack: .0025 + i * .001 }));
  }
  function forgeBell(hz, seconds, volume, { delay = 0, pan = 0, bus = dry, space = true } = {}) {
    bronzeModes.forEach(([ratio, decay, level]) =>
      voice(hz * ratio, seconds * decay, volume * level,
        { delay, pan, bus, space, cutoff: 1280, attack: .004 + .004 / ratio }));
    noise(.054, volume * .86, 820, 290, { delay, pan, bus, space, attack: .002, q: .85 });
  }
  function timpani(hz, seconds, volume, { delay = 0, pan = 0 } = {}) {
    // The base hall return is enough for the crown percussion and bell attacks.
    voice(hz * 1.18, seconds, volume, { delay, pan, to: hz, glide: .055, type: 'triangle',
      attack: .009, sustain: .039, cutoff: 310, grit: true });
    noise(.069, volume * .61, 460, 175, { delay, pan, attack: .003, q: .85 });
  }
  function harpPluck(hz, seconds, volume, { delay = 0, bus = dry, group = voices, pan = 0, space = false, cutoff } = {}) {
    const string = harpStrings[hz < A4 ? 0 : 1];
    const source = ctx.createBufferSource(), amp = gain(volume);
    const at = ctx.currentTime + delay;
    source.buffer = string.buffer;
    source.playbackRate.value = hz / string.hz;
    amp.gain.setValueAtTime(volume, at + seconds * .64);
    amp.gain.linearRampToValueAtTime(0, at + seconds);
    if (cutoff) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = cutoff;
      source.connect(filter).connect(amp);
    } else source.connect(amp);
    connect(amp, bus, pan, space);
    start(source, at, at + seconds, group);
  }
  function brassNote(hz, seconds, volume, { delay = 0, pan = 0, cutoff = 1500, bright = 2600, sustain = .36 } = {}) {
    const at = ctx.currentTime + delay, end = at + seconds;
    const filter = ctx.createBiquadFilter(), amp = gain(0);
    filter.type = 'lowpass';
    filter.Q.value = 2;
    filter.frequency.setValueAtTime(280, at);
    filter.frequency.exponentialRampToValueAtTime(bright, at + Math.min(.055, seconds * .65));
    filter.frequency.exponentialRampToValueAtTime(cutoff, at + Math.min(.16, seconds * .88));
    for (const detune of [-7, 0, 8]) {
      const horn = oscillator(hz, 'sawtooth');
      horn.detune.value = detune;
      horn.connect(filter);
      start(horn, at, end);
    }
    filter.connect(amp);
    const attack = Math.min(.047, seconds * .28);
    envelope(amp.gain, at, seconds, volume / 3, attack, Math.max(attack, seconds * sustain));
    connect(amp, dry, pan, true);
  }
  function thud(hz, volume, { delay = 0, bus = dry, group = voices } = {}) {
    voice(hz, .24, volume, { to: hz * .44, cutoff: 440, grit: true, delay, bus, group });
    noise(.067, volume * .60, 830, 230, { type: 'lowpass', attack: .003, delay, bus, group });
  }
  function mechClick(hz, volume, { delay = 0, pan = 0, bus = dry, group = voices } = {}) {
    noise(.024, volume * .56, hz * 9, hz * 5, { delay, pan, bus, group, attack: .0015, q: .85 });
    voice(hz * 4, .030, volume * .48, { delay, pan, bus, group, attack: .002, cutoff: 3200 });
    voice(hz * 1.5, .048, volume * .42, { delay, pan, bus, group, attack: .004, cutoff: 1700 });
  }

  function buildAmbience(now) {
    const ambienceBus = gain(0), filter = ctx.createBiquadFilter(), sources = new Map();
    const lfo = oscillator(.11);
    filter.type = 'lowpass';
    filter.frequency.value = 560;
    filter.connect(ambienceBus).connect(dry);
    ambienceBus.connect(gain(.48)).connect(hallSend);
    lfo.connect(gain(64)).connect(filter.frequency);
    start(lfo, now, Infinity, sources);
    const layers = [D3, A3, D4, E4, A4, D5].map((hz, i) => {
      const amp = gain(0);
      const osc = oscillator(hz, i < 2 ? 'triangle' : 'sine');
      osc.connect(i === 2 ? panner(amp, -.31) : amp);
      amp.connect(filter);
      start(osc, now, Infinity, sources);
      if (i === 0 || i === 2) {
        const companion = oscillator(i === 0 ? D2 : D4 + .36);
        companion.connect(gain(i === 0 ? .25 : .72)).connect(i === 2 ? panner(amp, .34) : amp);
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
      phrase.forEach((hz, i) => harpPluck(hz, 1.24, [.13, .10, .12, .095][i] + tier * .005, {
        bus: ambience.bus, group: ambience.sources, pan: (i - (phrase.length - 1) / 2) * .13, delay: i * spacing,
        cutoff: 760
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

  function playSample(key, volume, { offset = 0, duration, rate = 1, fadeIn = .003, fadeOut = .09, space = false } = {}) {
    const buffer = decodeSample(key);
    if (!buffer) return false;
    const available = buffer.duration - offset;
    const clipDuration = Math.min(duration ?? available, available);
    if (clipDuration <= 0) return false;
    const playDuration = clipDuration / rate, at = ctx.currentTime;
    const source = ctx.createBufferSource(), hp = ctx.createBiquadFilter(), amp = gain(0);
    source.buffer = buffer;
    source.playbackRate.value = rate;
    hp.type = 'highpass';
    hp.frequency.value = 65;
    const attackEnd = at + Math.min(fadeIn, playDuration * .2);
    const fadeStart = Math.max(attackEnd, at + playDuration - fadeOut);
    amp.gain.setValueAtTime(.00001, at);
    amp.gain.linearRampToValueAtTime(volume, attackEnd);
    amp.gain.setValueAtTime(volume, fadeStart);
    amp.gain.linearRampToValueAtTime(0, at + playDuration);
    source.connect(hp).connect(amp);
    connect(amp, dry, 0, space);
    start(source, at, at + playDuration, voices, offset);
    return true;
  }

  function audible() { return unlock() && ctx.currentTime >= quietUntil; }
  function heartAdd(count) {
    if (!audible()) return;
    if (playSample('heart', 5.4, { offset: .978, duration: .62, rate: HEART_RATES[count - 1], fadeIn: .002, fadeOut: .12 })) return;
    thud(125, .59);
    mechClick(104, .23, { delay: .017 });
    forgeBell(forgeNotes[count - 1] ?? D3, .42, .205, { delay: .04 });
  }
  function promoReady() {
    if (!ensureAudio()) return;
    eclipse(.42);
    if (playSample('promoReady', 4.2, { offset: .068, duration: 1.63, fadeIn: .005, fadeOut: .09, space: true })) return;
    noise(.40, .23, 760, 3120, { attack: .30, sustain: .35, q: 1.25, space: true });
    [D4, E4, Fs4, A4, B4, D5, E5, Fs5, A5, B5, D6].forEach((hz, i) =>
      harpPluck(hz, .26, .26 + i * .012, { delay: i * .032, pan: -.72 + i * .14, space: true }));
    [A3, E4, A4].forEach((hz, i) => brassNote(hz, .12, .12, { delay: .27, pan: (i - 1) * .22 }));
    [D2, A2, D3, Fs3, A3, D4, Fs4, A4].forEach((hz, i) =>
      brassNote(hz, .68 - i * .026, [.42, .28, .31, .22, .26, .22, .17, .20][i],
        { delay: .40, pan: [0, 0, -.23, .28, -.32, .18, -.15, .32][i] }));
    brassNote(D5, .53, .29, { delay: .58, pan: .18 });
    crystal(D5, 1.11, .30, { delay: .40, pan: -.22 });
    crystal(A5, .80, .255, { delay: .40, pan: .24 });
    [D5, Fs5, A5, D6].forEach((hz, i) =>
      harpPluck(hz, .63, .23, { delay: .412 + i * .044, pan: (i - 1.5) * .29, space: true }));
    crystal(D6, .49, .12, { delay: .59, pan: -.18 });
  }
  function promoConsume() {
    if (!ensureAudio()) return;
    const bus = panner(dry, -.56, .19, .55);
    bus.connect(hallSend);
    noise(.56, .16, 82, 230, { type: 'lowpass', attack: .12, sustain: .42, q: 1.45 });
    voice(51, .55, .20, { to: D2, cutoff: 230, attack: .12, sustain: .42, grit: true });
    noise(.51, .13, 245, 620, { bus, attack: .10, sustain: .40, q: .95 });
    forgeNotes.forEach((hz, i) =>
      forgeBell(hz, .23, .084 + i * .011,
        { bus, space: false, delay: [.035, .136, .227, .304, .366, .418][i] }));
  }
  function promoAscend() {
    if (!audible()) return false;
    if (playSample('promoAscend', 2.05, { offset: .08, duration: 2.38, fadeIn: .006, fadeOut: .10, space: true })) return true;
    const level = 1.065;
    const bus = panner(dry, -.76, .76, .72), charge = gain(.74);
    const pulse = oscillator(9), now = ctx.currentTime;
    pulse.connect(gain(.24)).connect(charge.gain);
    charge.connect(bus);
    start(pulse, now, now + .72);
    bus.connect(hallSend);
    noise(.72, .12 * level, 92, 115, { type: 'lowpass', attack: .084, sustain: .56, q: 2.4 });
    noise(.71, .13 * level, 410, 180, { attack: .065, sustain: .51, q: .8 });
    voice(D2, .72, .258 * level, { to: A1, cutoff: 245, attack: .09, sustain: .45, grit: true });
    voice(D3, .72, .11 * level, { bus: charge, type: 'triangle', cutoff: 580, attack: .09, sustain: .55 });
    noise(.72, .15 * level, 240, 760, { bus: charge, attack: .17, sustain: .55, q: .92 });
    [D3, A3, D4, A4].forEach((hz, i) =>
      forgeBell(hz, .32, (.130 + i * .024) * level, { bus, delay: .12 + i * .115, space: false }));
    return false;
  }
  function medalUnlock() {
    if (!audible()) return;
    thud(92, .40);
    mechClick(94, .27, { delay: .018 });
    forgeBell(A2, .35, .17, { delay: .024 });
  }
  function medalAction(stage, focused = false) {
    if (!audible()) return;
    const v = [.65, .55, .70][stage - 1];
    const tail = focused ? .80 : 1;
    if (stage === 1) {
      noise(.108, .52 * v, 390, 170, { attack: .012, q: 1.25, pan: -.24, space: true });
      mechClick(135, .34 * v, { pan: -.21 });
      mechClick(155, .48 * v, { delay: .11, pan: .16 });
      thud(103, .36 * v, { delay: .11 });
      thud(83, .58 * v, { delay: .22 });
      noise(.73 * tail, .38 * v, 155, 76,
        { delay: .22, type: 'lowpass', attack: .046, sustain: .16, q: 1.4, space: true });
      [D2, A2, D3, A3].forEach((hz, i) =>
        brassNote(hz, 1.78 * tail, [.33, .24, .29, .19][i] * v,
          { delay: .22, pan: [0, -.28, .27, -.37][i], cutoff: 1050, bright: 1950, sustain: .48 }));
      forgeBell(D3, 2.15 * tail, .27 * v, { delay: .22, pan: .14 });
    } else if (stage === 2) {
      [0, .049, .102, .16].forEach((delay, i) => {
        const pan = i * .18 - .29, hz = 112 - i * 8;
        mechClick(hz, (.35 + i * .028) * v, { delay, pan });
        voice(hz, .074, .18 * v, { delay, pan, to: hz * .70, type: 'triangle', cutoff: 300 });
      });
      noise(.24, .63 * v, 380, 125,
        { type: 'lowpass', attack: .033, sustain: .15, q: 1.65, space: true });
      thud(81, .53 * v, { delay: .21 });
      voice(A1, 1.25 * tail, .10 * v, { delay: .18, attack: .11, sustain: .47, cutoff: 200 });
      [A2, E3, A3, E4].forEach((hz, i) =>
        brassNote(hz, 1.88 * tail, [.32, .25, .24, .15][i] * v,
          { delay: .18, pan: [-.46, .46, -.64, .64][i], cutoff: 980, bright: 1800, sustain: .53 }));
      forgeBell(A2, 2.20 * tail, .29 * v, { delay: .18, pan: -.10 });
      brassNote(A3, 1.38 * tail, .125 * v, { delay: MEDAL_ECHO_DELAY, pan: .32, cutoff: 680, bright: 920 });
      forgeBell(A2, 1.45 * tail, .11 * v, { delay: MEDAL_ECHO_DELAY, pan: .38 });
    } else {
      timpani(A2, .24 * tail, .28 * v, { pan: -.20 });
      timpani(D2, .40 * tail, .55 * v, { delay: .14, pan: .12 });
      const wings = panner(dry, -.55, .53, .28 * tail);
      wings.connect(hallSend);
      noise(.28 * tail, .68 * v, 150, 640, { bus: wings, attack: .10, sustain: .18 * tail, q: .74 });
      [A2, E3, A3].forEach((hz, i) =>
        brassNote(hz, .19 * tail, [.19, .13, .12][i] * v,
          { delay: .14, pan: (i - 1) * .29, cutoff: 980, bright: 1750 }));
      [D2, A2, D3, A3, D4, E4, A4].forEach((hz, i) =>
        brassNote(hz, 2.05 * tail, [.26, .17, .26, .20, .17, .10, .10][i] * v,
          { delay: .28, pan: [0, -.29, .29, -.43, .43, -.51, .51][i], cutoff: 1280, bright: 2450, sustain: .53 }));
      forgeBell(D3, 2.40 * tail, .33 * v, { delay: .28, space: false });
      [D3, A3, D4].forEach((hz, i) =>
        harpPluck(hz, 1.15 * tail, [.16, .13, .10][i] * v,
          { delay: .28 + i * .012, pan: (i - 1) * .31, cutoff: 1150, space: true }));
    }
  }

  function startHold() {
    if (hold || !ensureAudio() || ctx.currentTime < quietUntil) return;
    stopAmbience();
    const bus = gain(1), group = new Map();
    bus.connect(dry);
    hold = { bus, sources: group };
    const duration = getResetHoldDuration(), now = ctx.currentTime;
    const tremor = ctx.createBufferSource(), earth = ctx.createBiquadFilter(), swell = gain(0);
    tremor.buffer = noiseBuffer;
    tremor.loop = true;
    earth.type = 'lowpass';
    earth.Q.value = 2.3;
    earth.frequency.setValueAtTime(38, now);
    earth.frequency.exponentialRampToValueAtTime(105, now + duration);
    swell.gain.setValueAtTime(.02, now);
    swell.gain.linearRampToValueAtTime(.16, now + duration * .28);
    swell.gain.linearRampToValueAtTime(1.12, now + duration);
    swell.gain.linearRampToValueAtTime(0, now + duration + .04);
    tremor.connect(earth).connect(swell).connect(bus);
    start(tremor, now, now + duration + .04, group);
    const toothGap = Math.min(.33, duration * .40);
    for (let t = 0, i = 0; t < duration; i++) {
      const progress = t / duration, force = .28 + .32 * progress, pan = i % 2 ? .17 : -.17;
      mechClick(114 + 24 * progress, force, { delay: t, bus, group, pan });
      voice(146, .12, force * .60, { delay: t, to: 76, type: 'triangle', cutoff: 360, bus, group });
      noise(.13, force * .65, 480, 970, { delay: t + .031, attack: .020, q: 2.3, bus, group, pan });
      voice(1360 + i % 3 * 210, .068, force * .16,
        { delay: t + .035, attack: .003, bus, group, pan: -pan });
      if (i % 3 === 2) noise(.031, force * .49, 2670, 620, { delay: t + .062, attack: .002, bus, group });
      t += toothGap * (1 - .69 * progress);
    }
  }
  function releaseHold() {
    if (!hold) return;
    const now = ctx.currentTime;
    hold.bus.gain.setTargetAtTime(0, now, .004);
    stop(hold.sources, now + .026);
    hold = null;
    if (!unlock()) return;
    mechClick(D3, .53);
    mechClick(106, .39, { delay: .039 });
    voice(145, .12, .16, { delay: .039, to: 90, type: 'triangle', cutoff: 460 });
  }
  function silence() {
    cut();
    if (ctx) eclipse(SMASH_LEAD);
  }
  function hammerSmash() {
    if (!ensureAudio()) return;
    const delay = Math.max(SMASH_LEAD, quietUntil - ctx.currentTime);
    // Round off the combined masonry and glass transients before the hall mix.
    const strike = ctx.createWaveShaper();
    strike.curve = clip;
    strike.connect(gain(.76)).connect(dry);
    [0, .13].forEach((offset, i) => {
      const hit = delay + offset, weight = 1 - i * .25;
      const impact = gain(.81), shaper = ctx.createWaveShaper();
      shaper.curve = clip;
      impact.connect(shaper).connect(gain(i ? .51 : .96)).connect(strike);
      thud(106 - i * 15, 1.35 * weight, { delay: hit, bus: impact });
      voice(68, .24, .95 * weight, { to: 28, grit: true, cutoff: 215, attack: .014, delay: hit, bus: impact });
      noise(.21, (i ? .68 : .94) * weight, 2100, 220, { delay: hit, attack: .003, q: .78, bus: impact });
    });
    [610, 960, 1380, 1910, 2530, 3410, 4470, 740, 1540, 2960, 4110].forEach((hz, i) => {
      const hit = delay + [0, .008, .017, .027, .045, .071, .096, .13, .153, .187, .221][i];
      const pan = (i % 5 - 2) * .29;
      const weight = 1 - i * .053;
      noise(.047, (i < 7 ? .42 : .29) * weight, hz, hz * .76, { delay: hit, pan, attack: .002, q: 1.35, bus: strike });
      voice(hz, .085, .16 * weight, { delay: hit, pan, attack: .002, space: true, bus: strike });
    });
    noise(.68, .56, 175, 77, { delay: delay + .019, type: 'lowpass', attack: .055, sustain: .22, q: 1.45, space: true });
    [0, .051, .123, .194, .285].forEach((offset, i) =>
      noise(.122, .32 - i * .039, 670 - i * 87, 160, { delay: delay + .118 + offset, pan: (i % 3 - 1) * .52, attack: .003 }));

    const droplets = [
      [.46, .020, 3100, .082, -.23], [.517, .018, 3740, .064, .17],
      [.592, .026, 2180, .094, -.08], [.649, .021, 2960, .071, .28],
      [.778, .019, 3490, .057, -.19], [.894, .026, 2380, .049, .11]
    ];
    for (const [offset, seconds, hz, volume, pan] of droplets) {
      noise(seconds, volume, hz, hz, { delay: delay + offset, pan, attack: .0015, q: .9 });
    }
    brassNote(A2, .42, .22, { delay: delay + .26, pan: -.14, cutoff: 580, bright: 920 });
    brassNote(D2, .76, .30, { delay: delay + .46, pan: .10, cutoff: 480, bright: 760 });
    forgeBell(D2, 1.05, .14, { delay: delay + .46 });
  }
  function heartUndo() {
    if (!audible()) return;
    mechClick(108, .54);
    thud(84, .68, { delay: .018 });
    harpPluck(A3, .36, .32, { delay: .047, pan: .15, cutoff: 760 });
    harpPluck(D3, .45, .34, { delay: .139, pan: -.17, cutoff: 670, space: true });
  }
  function medalUndo(stage = 1) {
    if (!audible()) return;
    const bezelNote = [D3, A3, D4][stage - 1];
    thud(96, stage === 1 ? .96 : .90);
    mechClick(101, .46, { delay: .032 });
    mechClick(82, .25, { delay: .089, pan: -.15 });
    noise(.48, .43, 510, 125, { delay: .045, attack: .042, sustain: .12, q: .86, space: true });
    forgeBell(bezelNote, .39, .16, { delay: .052, pan: .14 });
    forgeNotes.forEach((hz, i) =>
      harpPluck(hz, .34, .36 - i * .035,
        { delay: .207 + i * .068, pan: .36 - i * .14, cutoff: 760, space: true }));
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
    cornerClick(hz = 320) { if (audible()) mechClick(hz * (.97 + Math.random() * .06), .99); }
  };
}
