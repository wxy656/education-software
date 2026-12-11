import assert from 'node:assert/strict';
import test from 'node:test';
import { createSfx } from '../src/audio.js';

class Param {
  lastTime = -Infinity;
  events = [];
  get value() { return this.initial; }
  set value(value) {
    assert.ok(Number.isFinite(value));
    this.initial = value;
  }
  record(value, time) {
    assert.ok(Number.isFinite(value) && Number.isFinite(time));
    assert.ok(time >= this.lastTime, `non-monotonic AudioParam event: ${time} < ${this.lastTime}`);
    this.lastTime = time;
    this.events.push({ value, time });
  }
  setValueAtTime(value, time) { this.record(value, time); }
  linearRampToValueAtTime(value, time) { this.record(value, time); }
  exponentialRampToValueAtTime(value, time) {
    this.record(value, time);
    assert.ok(value > 0);
  }
  setTargetAtTime(value, time, constant) {
    this.record(value, time);
    assert.ok(Number.isFinite(constant) && constant > 0);
  }
}

function node(...params) {
  return Object.assign({ connect: target => target, disconnect() {} },
    Object.fromEntries(params.map(name => [name, new Param()])));
}

function setup(t, enabled = () => true, holdDuration = () => 1) {
  const timers = new Map(), contexts = [];
  let nextTimer = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    timers.set(++nextTimer, { callback, ms });
    return nextTimer;
  });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));

  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  globalThis.AudioContext = class {
    sampleRate = 8000;
    currentTime = 10;
    state = 'suspended';
    destination = node();
    starts = 0;
    doubleStops = 0;
    pending = new Set();
    buffers = [];
    filters = [];

    constructor() { contexts.push(this); }
    async resume() { this.state = 'running'; }
    createGain() { return node('gain'); }
    createConvolver() { return node(); }
    createDynamicsCompressor() { return node('threshold', 'knee', 'ratio', 'attack', 'release'); }
    createBiquadFilter() {
      const filter = node('frequency', 'Q');
      this.filters.push(filter);
      return filter;
    }
    createStereoPanner() { return node('pan'); }
    createWaveShaper() { return node(); }
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      const buffer = {
        length, sampleRate, duration: length / sampleRate, numberOfChannels: channels,
        getChannelData: index => data[index]
      };
      this.buffers.push(buffer);
      return buffer;
    }
    source(...params) {
      const source = node(...params);
      source.start = (at, offset) => {
        assert.ok(Number.isFinite(at) && at >= this.currentTime);
        assert.equal(source.at, undefined);
        if (offset !== undefined) assert.ok(Number.isFinite(offset) && offset >= 0);
        source.at = at;
        source.offset = offset;
        this.starts++;
        this.pending.add(source);
      };
      source.stop = end => {
        assert.ok(Number.isFinite(end) && end > source.at);
        if (source.end !== undefined) {
          this.doubleStops++;
          throw new DOMException('Stop already scheduled', 'InvalidStateError');
        }
        source.end = end;
      };
      return source;
    }
    createOscillator() { return this.source('frequency', 'detune'); }
    createConstantSource() { return this.source('offset'); }
    createBufferSource() { return this.source('playbackRate'); }
    advance(seconds) {
      this.currentTime += seconds;
      for (const source of this.pending) {
        if (source.end <= this.currentTime) {
          this.pending.delete(source);
          source.onended?.();
        }
      }
    }
  };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'AudioContext', original);
    else delete globalThis.AudioContext;
  });
  return { sfx: createSfx(enabled, holdDuration), timers, contexts };
}

function playCues(sfx, advance, play = (cue, ...args) => sfx[cue](...args)) {
  for (let count = 0; count <= 7; count++) sfx.syncDrone(count);
  for (let count = 1; count <= 7; count++) play('heartAdd', count);
  play('promoReady');
  advance(2);
  play('promoConsume');
  play('promoAscend');
  play('medalUnlock');
  for (let stage = 1; stage <= 3; stage++) {
    play('medalAction', stage);
    play('medalAction', stage, true);
    play('medalUndo', stage);
  }
  play('medalUndo');
  play('heartUndo');
  play('stoneThud');
  play('cornerClick', 312);
  play('startHold');
  play('releaseHold');
  play('startHold');
  sfx.silence();
  play('hammerSmash');
  sfx.mute();
}

test('all public cues schedule finite audio values and valid source lifetimes', t => {
  let duration = .5;
  const { sfx, timers, contexts } = setup(t, () => true, () => duration);
  assert.equal(sfx.unlock(), true);
  const [ctx] = contexts;
  playCues(sfx, seconds => ctx.advance(seconds), (cue, ...args) => {
    const before = ctx.starts;
    sfx[cue](...args);
    assert.ok(ctx.starts > before, cue);
  });
  duration = 3;
  sfx.startHold();
  sfx.releaseHold();
  sfx.mute();
  ctx.advance(6);
  assert.equal(ctx.pending.size, 0);
  assert.equal(timers.size, 0);
  assert.ok(ctx.doubleStops > 0, 'the simulated WebKit stop rejection is exercised');
});

test('two tuned harp buffers are synthesized once and reused at the glissando pitches', t => {
  const { sfx, contexts } = setup(t);
  sfx.unlock();
  const [ctx] = contexts;
  const harps = ctx.buffers.filter(buffer => buffer.numberOfChannels === 1 && buffer.length === 1.5 * ctx.sampleRate);
  assert.equal(harps.length, 2);
  harps.forEach((buffer, i) => {
    const samples = buffer.getChannelData(0);
    assert.ok(samples.every(Number.isFinite));
    const lag = Math.round(buffer.sampleRate / [293.66, 587.33][i]);
    const phrase = samples.slice(300, 800);
    const power = values => values.reduce((sum, value) => sum + value ** 2, 0);
    const dot = phrase.reduce((sum, value, j) => sum + value * samples[300 + j + lag], 0);
    const correlation = dot / Math.sqrt(power(phrase) * power(samples.slice(300 + lag, 800 + lag)));
    assert.ok(correlation > .85, 'the ringing string repeats at its tuned period');
    assert.ok(power(samples.slice(-500)) < power(phrase) * .01, 'the pluck decays');
  });
  const created = ctx.buffers.length;
  sfx.promoReady();
  const plucks = [...ctx.pending].filter(source => harps.includes(source.buffer));
  [293.66, 329.63, 369.99, 440, 493.88, 587.33, 659.25, 739.99, 880, 987.77, 1174.66].forEach((hz, i) => {
    const { buffer, playbackRate, at } = plucks[i];
    assert.ok(Math.abs(playbackRate.value * (buffer === harps[0] ? 293.66 : 587.33) - hz) < .001);
    assert.equal(at, ctx.currentTime + i * .032);
  });
  sfx.mute();
  sfx.unlock();
  sfx.medalAction(3);
  assert.equal(ctx.buffers.length, created);
});

test('artifact contact and brass fanfare start on their beats', t => {
  const { sfx, contexts } = setup(t);
  sfx.heartAdd(1);
  const [ctx] = contexts;
  const sourcesAt = offset => [...ctx.pending].filter(source => Math.abs(source.at - ctx.currentTime - offset) < .00001);
  const pitchesAt = offset => sourcesAt(offset).map(source => source.frequency?.value);
  assert.ok(pitchesAt(0).includes(125));
  assert.ok(pitchesAt(.017).includes(104 * 4));
  assert.deepEqual(pitchesAt(.04).filter(Boolean), [.5, 1, 1.5, 2, 2.4, 3].map(ratio => 146.83 * ratio));
  ctx.advance(1);
  sfx.promoReady();
  const fanfare = sourcesAt(.40).filter(source => source.type === 'sawtooth');
  assert.equal(fanfare.length, 24);
  assert.deepEqual(fanfare.slice(0, 3).map(source => source.detune.value), [-7, 0, 8]);
});

test('reset plays both masonry slams, six pool droplets and the low brass and bell cadence', t => {
  const { sfx, contexts } = setup(t);
  sfx.hammerSmash();
  const [ctx] = contexts;
  const near = (a, b) => Math.abs(a - b) < .00001;
  const sources = [...ctx.pending];
  const impact = ctx.currentTime + .05;
  const sourcesAt = offset => sources.filter(source => near(source.at, impact + offset));
  const pitchesAt = (offset, type) => sourcesAt(offset)
    .filter(source => !type || source.type === type).map(source => source.frequency?.value).filter(Boolean);
  assert.ok(pitchesAt(0).includes(106));
  assert.ok(pitchesAt(.13).includes(91));
  assert.deepEqual(pitchesAt(.26, 'sawtooth'), [110, 110, 110]);
  assert.deepEqual(pitchesAt(.46, 'sawtooth'), [73.42, 73.42, 73.42]);
  assert.deepEqual(pitchesAt(.46, 'sine'), [.5, 1, 1.5, 2, 2.4, 3].map(ratio => 73.42 * ratio));
  assert.ok(sourcesAt(.46).some(source => source.frequency?.value === 73.42 / 2 && near(source.end - source.at, 1.05)));
  assert.equal(sourcesAt(.30).length, 0);
  assert.equal(sourcesAt(.309).length, 0);
  assert.ok(ctx.filters.every(filter => filter.frequency.events[0]?.value !== 2800));
  assert.ok(sources.filter(source => source.frequency && source.at >= impact + .30)
    .every(source => near(source.at, impact + .46)), 'no descending crystal voices');

  const droplets = sources.filter(source => source.buffer && source.at >= impact + .46 - .00001
    && source.end - source.at < .03);
  assert.equal(droplets.length, 6);
  for (const source of droplets) {
    const duration = source.end - source.at;
    assert.ok(duration >= .018 - .00001 && duration <= .026 + .00001);
    assert.ok(source.end <= impact + .92 + .00001);
    assert.ok(ctx.filters.some(filter => {
      const [onset] = filter.frequency.events;
      return filter.type === 'bandpass' && filter.frequency.events.length === 1
        && near(onset.time, source.at) && onset.value >= 2100 && onset.value <= 3800;
    }));
  }
});

test('promoAscend returns false and plays the forge fallback when the WAV is unavailable', t => {
  const { sfx, contexts } = setup(t);
  assert.equal(sfx.promoAscend(), false);
  const [ctx] = contexts;
  assert.ok([...ctx.pending].some(source => source.frequency?.value === 9));
  assert.ok([...ctx.pending].some(source => source.frequency?.value === 440));
});

test('medals resolve on low open brass chords and retain a shorter bell on re-click', t => {
  const { sfx, contexts } = setup(t);
  sfx.unlock();
  const [ctx] = contexts;
  const sourcesAt = (delay, type) => [...ctx.pending]
    .filter(source => Math.abs(source.at - ctx.currentTime - delay) < .00001 && source.type === type);
  const pitchesAt = (delay, type) => [...new Set(sourcesAt(delay, type).map(source => source.frequency.value))];
  const lasts = (source, seconds) => Math.abs(source.end - source.at - seconds) < .00001;
  const medals = [
    { onset: .22, chord: [73.42, 110, 146.83, 220], brass: 1.78, bell: 146.83, tail: 2.15 },
    { onset: .18, chord: [110, 164.81, 220, 329.63], brass: 1.88, bell: 110, tail: 2.20 },
    { onset: .28, chord: [73.42, 110, 146.83, 220, 293.66, 329.63, 440], brass: 2.05, bell: 146.83, tail: 2.40 }
  ];
  medals.forEach(({ onset, chord, brass, bell, tail }, index) => {
    for (const focused of [false, true]) {
      const scale = focused ? .8 : 1;
      sfx.medalAction(index + 1, focused);
      assert.deepEqual(pitchesAt(onset, 'sawtooth'), chord);
      assert.ok(sourcesAt(onset, 'sawtooth').every(source => lasts(source, brass * scale)));
      assert.ok(sourcesAt(onset, 'sine').some(source => source.frequency.value === bell / 2 && lasts(source, tail * scale)));
      const upperPartials = [...ctx.pending].filter(source => source.frequency?.value > 450);
      assert.deepEqual(upperPartials.map(source => source.frequency.value), index === 0 ? [540, 620] : []);
      upperPartials.forEach((source, i) => {
        assert.ok(sourcesAt(i * .11, 'sine').includes(source));
        assert.ok(Math.abs(source.end - source.at - .03) < .00001);
      });
      if (index === 0) {
        assert.ok(pitchesAt(.11, 'sine').includes(103));
        assert.ok(pitchesAt(.22, 'sine').includes(83));
      }
      if (index === 1) {
        assert.deepEqual([0, .049, .102, .16].flatMap(delay => pitchesAt(delay, 'triangle')), [112, 104, 96, 88]);
        assert.deepEqual(pitchesAt(.60, 'sawtooth'), [220]);
        assert.ok(sourcesAt(.60, 'sawtooth').every(source => lasts(source, 1.38 * scale)));
        assert.ok(sourcesAt(.60, 'sine').some(source => source.frequency.value === 55 && lasts(source, 1.45 * scale)));
      }
      if (index === 2) {
        assert.deepEqual(pitchesAt(.14, 'sawtooth'), [110, 164.81, 220]);
        assert.deepEqual(pitchesAt(0, 'triangle'), [110 * 1.18]);
        assert.deepEqual(pitchesAt(.14, 'triangle'), [73.42 * 1.18]);
        const plucks = [...ctx.pending].filter(source => source.playbackRate && !source.loop);
        assert.equal(plucks.length, 3);
        assert.ok(plucks.every(source => lasts(source, 1.15 * scale)));
      }
      ctx.advance(3);
    }
  });
});

test('ambience keeps one motif timer and cancels it whenever the hall goes quiet', t => {
  const { sfx, timers, contexts } = setup(t);
  sfx.syncDrone(1);
  assert.equal(contexts.length, 0);
  sfx.unlock();
  const [ctx] = contexts;
  assert.ok(ctx.starts > 0);
  for (let count = 1; count <= 6; count++) {
    sfx.syncDrone(count);
    assert.equal(timers.size, 1, `count ${count}`);
  }
  assert.deepEqual([...ctx.pending].map(source => source.frequency.value),
    [.11, 146.83, 73.42, 220, 293.66, 293.66 + .36, 329.63, 440, 587.33]);

  const [id, first] = timers.entries().next().value;
  assert.ok(first.ms >= 1600 && first.ms <= 2200);
  const before = ctx.starts;
  timers.delete(id);
  first.callback();
  assert.ok(ctx.starts > before);
  const plucks = [...ctx.pending].filter(source => source.playbackRate);
  assert.deepEqual(plucks.map(source => Math.round(source.playbackRate.value * 293.66 * 100)),
    [14683, 22000, 29366, 32963]);
  assert.equal(timers.size, 1);
  const [next] = timers.values();
  assert.ok(next.ms >= 4200 && next.ms <= 5600);

  for (const deactivate of [() => sfx.syncDrone(0), () => sfx.syncDrone(7), sfx.mute, sfx.startHold, sfx.promoReady, sfx.silence]) {
    sfx.syncDrone(4);
    assert.equal(timers.size, 1);
    deactivate();
    assert.equal(timers.size, 0);
    sfx.mute();
  }
});

test('release and eclipse expiry restore the current count without duplicating the motif', t => {
  const { sfx, timers, contexts } = setup(t);
  sfx.unlock();
  const [ctx] = contexts;
  sfx.syncDrone(4);
  sfx.startHold();
  sfx.syncDrone(3);
  assert.equal(timers.size, 0);
  sfx.releaseHold();
  assert.equal(timers.size, 1);
  sfx.promoReady();
  sfx.syncDrone(6);
  assert.equal(timers.size, 0);
  ctx.advance(.419);
  assert.equal(timers.size, 0);
  ctx.advance(.002);
  assert.equal(timers.size, 1);
  sfx.silence();
  assert.equal(timers.size, 0);
  ctx.advance(.06);
  assert.equal(timers.size, 1);
  sfx.mute();
  ctx.advance(3);
  assert.equal(timers.size, 0);
});

test('disabled sound initializes no AudioContext, voices, or motif', t => {
  const { sfx, timers, contexts } = setup(t, () => false);
  assert.equal(sfx.unlock(), false);
  playCues(sfx, () => {});
  assert.equal(contexts.length, 0);
  assert.equal(timers.size, 0);
});

test('preloaded WAV cues decode synchronously and play at their trimmed offsets', async t => {
  const { readFile } = await import('node:fs/promises');
  const files = {
    './assets/sfx_wav/blacksmith_hammer.wav': await readFile(new URL('../assets/sfx_wav/blacksmith_hammer.wav', import.meta.url)),
    './assets/sfx_wav/three_units_upgrade.wav': await readFile(new URL('../assets/sfx_wav/three_units_upgrade.wav', import.meta.url)),
    './assets/sfx_wav/map_levelup_upgrade.wav': await readFile(new URL('../assets/sfx_wav/map_levelup_upgrade.wav', import.meta.url))
  };
  const origLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  globalThis.location = { href: 'http://localhost/' };
  const fetch = t.mock.method(globalThis, 'fetch', async url => ({
    ok: Boolean(files[url]),
    arrayBuffer: async () => files[url].buffer.slice(files[url].byteOffset, files[url].byteOffset + files[url].byteLength)
  }));
  t.after(() => {
    if (origLocation) Object.defineProperty(globalThis, 'location', origLocation);
    else delete globalThis.location;
  });

  const { sfx, contexts } = setup(t);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), Object.keys(files));
  assert.equal(contexts.length, 0);

  assert.equal(sfx.promoAscend(), true);
  const [ctx] = contexts;
  assert.equal(ctx.pending.size, 1, 'the WAV plays without synth voices');
  const [ascend] = ctx.pending;
  assert.equal(ascend.offset, .08);
  assert.ok(Math.abs(ascend.end - ascend.at - 2.38) < .00001);
  assert.equal(ascend.buffer.sampleRate, 44100);
  assert.equal(ascend.buffer.numberOfChannels, 2);
  assert.ok(ascend.buffer.getChannelData(0).some(value => Math.abs(value) > .28));

  ctx.advance(3);
  sfx.heartAdd(1);
  const heartSrc = [...ctx.pending].find(s => s.offset === .978);
  assert.ok(heartSrc, 'blacksmith_hammer Strike 2 should play immediately on first click');
  assert.equal(heartSrc.buffer.sampleRate, 44100);
  assert.equal(heartSrc.buffer.numberOfChannels, 2);
  assert.ok(Math.abs(heartSrc.playbackRate.value - .96) < .001);

  ctx.advance(1);
  sfx.promoReady();
  const promoSrc = [...ctx.pending].find(s => s.offset === .068);
  assert.ok(promoSrc, 'three_units_upgrade should play for 7th heart promoReady');
  assert.equal(promoSrc.buffer.sampleRate, 44100);
  assert.ok(promoSrc.end - promoSrc.at > 1.5);
  sfx.mute();
});
