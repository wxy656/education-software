import assert from 'node:assert/strict';
import test from 'node:test';
import { createSfx } from '../src/audio.js';

class Param {
  set value(value) { this.setValueAtTime(value, 0); }
  setValueAtTime(value, time) { assert.ok(Number.isFinite(value) && Number.isFinite(time)); }
  linearRampToValueAtTime(value, time) { this.setValueAtTime(value, time); }
  exponentialRampToValueAtTime(value, time) {
    this.setValueAtTime(value, time);
    assert.ok(value > 0);
  }
  setTargetAtTime(value, time, constant) {
    this.setValueAtTime(value, time);
    assert.ok(Number.isFinite(constant) && constant > 0);
  }
  setValueCurveAtTime(curve, time, duration) {
    assert.ok(curve.every(Number.isFinite));
    assert.ok(Number.isFinite(time) && Number.isFinite(duration) && duration > 0);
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
    pending = new Set();

    constructor() { contexts.push(this); }
    async resume() { this.state = 'running'; }
    createGain() { return node('gain'); }
    createConvolver() { return node(); }
    createDynamicsCompressor() { return node('threshold', 'knee', 'ratio', 'attack', 'release'); }
    createBiquadFilter() { return node('frequency', 'Q'); }
    createStereoPanner() { return node('pan'); }
    createWaveShaper() { return node(); }
    createBuffer(channels, length) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { getChannelData: index => data[index] };
    }
    source(...params) {
      const source = node(...params);
      source.start = at => {
        assert.ok(Number.isFinite(at) && at >= this.currentTime);
        assert.equal(source.at, undefined);
        source.at = at;
        this.starts++;
        this.pending.add(source);
      };
      source.stop = end => {
        assert.ok(Number.isFinite(end) && end > source.at);
        if (source.end !== undefined) throw new DOMException('Stop already scheduled', 'InvalidStateError');
        source.end = end;
      };
      return source;
    }
    createOscillator() { return this.source('frequency'); }
    createConstantSource() { return this.source('offset'); }
    createBufferSource() { return this.source(); }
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

function playCues(sfx, advance) {
  for (let count = 0; count <= 7; count++) sfx.syncDrone(count);
  for (let count = 1; count <= 7; count++) sfx.heartAdd(count);
  sfx.promoReady();
  advance(2);
  sfx.promoConsume();
  sfx.promoAscend();
  sfx.medalUnlock();
  for (let stage = 1; stage <= 3; stage++) {
    sfx.medalAction(stage);
    sfx.medalAction(stage, true);
    sfx.medalUndo(stage);
  }
  sfx.medalUndo();
  sfx.heartUndo();
  sfx.stoneThud();
  sfx.cornerClick(312);
  sfx.startHold();
  sfx.releaseHold();
  sfx.startHold();
  sfx.silence();
  sfx.hammerSmash();
  sfx.mute();
}

test('all public cues schedule finite audio values and valid source lifetimes', t => {
  let duration = .5;
  const { sfx, timers, contexts } = setup(t, () => true, () => duration);
  assert.equal(sfx.unlock(), true);
  const [ctx] = contexts;
  playCues(sfx, seconds => ctx.advance(seconds));
  duration = 3;
  sfx.startHold();
  sfx.releaseHold();
  sfx.mute();
  ctx.advance(6);
  assert.equal(ctx.pending.size, 0);
  assert.equal(timers.size, 0);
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

  const [id, first] = timers.entries().next().value;
  assert.ok(first.ms >= 1600 && first.ms <= 2200);
  const before = ctx.starts;
  timers.delete(id);
  first.callback();
  assert.ok(ctx.starts > before);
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
