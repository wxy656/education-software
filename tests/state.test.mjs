import assert from 'node:assert/strict';
import test from 'node:test';
import {
  STORAGE_KEY, MAX_HEARTS, MAX_STAGES, MAX_LOGS, MAX_COOLDOWN_SECONDS, DEFAULT_SETTINGS_PASSWORD,
  createDefaultState, loadState, saveState, addHeart, undoHeart, undoMedal, promoteStage,
  applyFullReset, toggleLock, toggleSound, setProgress, applySettings,
  appendLog, clearLogs, formatTimestamp, getHeartCooldownRemainingMs, formatCooldown
} from '../src/state.js';

const date = new Date(2026, 11, 9, 8, 7, 6);
const empty = () => setProgress(createDefaultState(date), 0, 0);

function memoryStorage() {
  const data = new Map();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
}

test('defaults match the prototype and each state has its own dated log', () => {
  const state = createDefaultState(date);
  assert.deepEqual(state, {
    hearts: 5, unlockedStages: 1, locked: false, soundEnabled: true, lockSmashed: false,
    allowUndoHeart: true, allowUndoMedal: false, heartCooldownEnabled: false,
    heartCooldownSeconds: 3600, lastHeartAddedAt: null, resetHoldDuration: 1,
    settingsPassword: DEFAULT_SETTINGS_PASSWORD,
    logs: [{ text: '圣殿仪轨已初始化（古钥匙已点亮）', time: '12-09 08:07:06' }]
  });
  assert.notEqual(state.logs, createDefaultState(date).logs);
  assert.equal(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5)), '01-02 03:04:05');
});

test('state persists under the prototype key and fills missing fields in old saves', () => {
  const storage = memoryStorage();
  assert.equal(loadState(storage).hearts, 5);
  const state = appendLog(toggleSound(toggleLock(empty())), '测试记录', date);
  saveState(state, storage);
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), state);
  assert.deepEqual(loadState(storage), state);

  storage.setItem(STORAGE_KEY, '{"hearts":2,"unlockedStages":0,"logs":[]}');
  const restored = loadState(storage);
  assert.equal(restored.hearts, 2);
  assert.equal(restored.unlockedStages, 0);
  assert.equal(restored.allowUndoHeart, true);
  assert.equal(restored.allowUndoMedal, false);
  assert.equal(restored.heartCooldownEnabled, false);
  assert.equal(restored.heartCooldownSeconds, 3600);
  assert.equal(restored.lastHeartAddedAt, null);
  assert.equal(restored.settingsPassword, DEFAULT_SETTINGS_PASSWORD);
  assert.deepEqual(restored.logs, []);
});

test('settings password restores a saved string and defaults for invalid values', () => {
  const storage = memoryStorage();
  saveState({ ...createDefaultState(date), settingsPassword: 'sanctuary' }, storage);
  assert.equal(loadState(storage).settingsPassword, 'sanctuary');

  for (const settingsPassword of ['', ' \t ', 1234, null, {}]) {
    storage.setItem(STORAGE_KEY, JSON.stringify({ settingsPassword }));
    assert.equal(loadState(storage).settingsPassword, DEFAULT_SETTINGS_PASSWORD);
  }
});

test('invalid or unavailable storage leaves the game playable', () => {
  const storage = memoryStorage();
  storage.setItem(STORAGE_KEY, '{broken');
  assert.equal(loadState(storage).hearts, 5);

  storage.setItem(STORAGE_KEY, JSON.stringify({
    hearts: 900, unlockedStages: -1, allowUndoHeart: 'false',
    allowUndoMedal: 'true', heartCooldownEnabled: 1,
    heartCooldownSeconds: MAX_COOLDOWN_SECONDS + 1, lastHeartAddedAt: -1,
    resetHoldDuration: 0, logs: [null, { text: '有效', time: '12-09 08:07:06' }]
  }));
  const restored = loadState(storage);
  assert.equal(restored.hearts, 5);
  assert.equal(restored.unlockedStages, 1);
  assert.equal(restored.allowUndoHeart, true);
  assert.equal(restored.allowUndoMedal, false);
  assert.equal(restored.heartCooldownEnabled, false);
  assert.equal(restored.heartCooldownSeconds, 3600);
  assert.equal(restored.lastHeartAddedAt, null);
  assert.equal(restored.resetHoldDuration, 1);
  assert.deepEqual(restored.logs, [{ text: '有效', time: '12-09 08:07:06' }]);

  const unavailable = {
    getItem() { throw new Error('unavailable'); },
    setItem() { throw new Error('unavailable'); }
  };
  assert.equal(loadState(unavailable).hearts, 5);
  assert.doesNotThrow(() => saveState(restored, unavailable));
});

test('hearts fill sequentially, restore smashed locks, and stop at seven', () => {
  const original = applyFullReset(createDefaultState(date));
  let state = original;
  for (let count = 1; count <= MAX_HEARTS; count++) {
    state = addHeart(state);
    assert.equal(state.hearts, count);
    assert.equal(state.lockSmashed, false);
  }
  assert.strictEqual(addHeart(state), state);
  assert.equal(original.hearts, 0);
  assert.equal(original.lockSmashed, true);
});

test('undo is gated by its setting and the interface lock', () => {
  const start = empty();
  assert.strictEqual(undoHeart(start), start);
  const one = addHeart(start);
  assert.equal(undoHeart(one).hearts, 0);
  const undoOff = { ...one, allowUndoHeart: false };
  assert.strictEqual(undoHeart(undoOff), undoOff);
  const locked = toggleLock(one);
  assert.strictEqual(undoHeart(locked), locked);
  assert.strictEqual(addHeart(locked), locked);
  assert.deepEqual(toggleLock(locked), one);
  assert.equal(toggleSound(one).soundEnabled, false);
});

test('medal undo requires permission and a lit medal on an unlocked interface', () => {
  const initial = createDefaultState(date);
  assert.strictEqual(undoMedal(initial), initial);

  const enabled = { ...initial, allowUndoMedal: true, lockSmashed: true, lastHeartAddedAt: 1000 };
  assert.deepEqual(undoMedal(enabled), {
    ...enabled, unlockedStages: 0, hearts: MAX_HEARTS - 1, lockSmashed: false, lastHeartAddedAt: null
  });
  const locked = toggleLock(enabled);
  assert.strictEqual(undoMedal(locked), locked);
  const noMedals = setProgress(enabled, 0, 0);
  assert.strictEqual(undoMedal(noMedals), noMedals);
});

test('heart cooldown survives saving and allows an addition at the exact deadline', () => {
  const storage = memoryStorage();
  const initial = { ...empty(), allowUndoMedal: true, heartCooldownEnabled: true, heartCooldownSeconds: 45 };
  assert.equal(getHeartCooldownRemainingMs(initial, 10_000), 0);
  const one = addHeart(initial, 10_000);
  assert.equal(one.hearts, 1);
  assert.equal(one.lastHeartAddedAt, 10_000);
  saveState(one, storage);
  const restored = loadState(storage);
  assert.deepEqual(restored, one);
  assert.equal(getHeartCooldownRemainingMs(restored, 54_999), 1);
  assert.strictEqual(addHeart(restored, 54_999), restored);
  assert.equal(getHeartCooldownRemainingMs(restored, 55_000), 0);
  assert.deepEqual(addHeart(restored, 55_000), { ...restored, hearts: 2, lastHeartAddedAt: 55_000 });

  const disabled = { ...restored, heartCooldownEnabled: false };
  assert.equal(addHeart(disabled, 10_001).hearts, 2);
});

test('undo, reset, and manual progress clear the cooldown while promotion preserves it', () => {
  const initial = { ...createDefaultState(date), hearts: MAX_HEARTS - 1, heartCooldownEnabled: true, allowUndoMedal: true };
  const full = addHeart(initial, 0);
  for (const cleared of [undoHeart(full), applyFullReset(full), setProgress(full, 5, 1)]) {
    assert.equal(cleared.lastHeartAddedAt, null);
    assert.equal(cleared.heartCooldownEnabled, true);
    assert.equal(addHeart(cleared, 1).hearts, cleared.hearts + 1);
  }
  const promoted = promoteStage(full);
  assert.equal(promoted.hearts, 0);
  assert.equal(promoted.lastHeartAddedAt, 0);
  assert.strictEqual(addHeart(promoted, 1), promoted);
  assert.deepEqual(undoMedal(promoted), { ...initial, hearts: MAX_HEARTS - 1, lastHeartAddedAt: null });
});

test('cooldown formatting rounds up and switches units at minute, hour, and day boundaries', () => {
  for (const [ms, expected] of [
    [0, '0 秒'], [1, '1 秒'], [59_001, '01:00'], [3_582_000, '59:42'],
    [3_599_001, '1时 00分 00秒'], [3_784_000, '1时 03分 04秒'],
    [86_399_001, '1天 00时 00分'], [180_184_000, '2天 02时 03分']
  ]) {
    assert.equal(formatCooldown(ms), expected);
  }
});

test('promotion consumes seven hearts, advances each medal, and celebrates at max stage', () => {
  let state = empty();
  assert.strictEqual(promoteStage(state), state);
  for (let stage = 1; stage <= MAX_STAGES + 1; stage++) {
    for (let count = 0; count < MAX_HEARTS - 1; count++) state = addHeart(state);
    assert.strictEqual(promoteStage(state), state);
    state = addHeart(state);
    const locked = toggleLock(state);
    assert.strictEqual(promoteStage(locked), locked);
    const promoted = promoteStage(state);
    assert.equal(promoted.unlockedStages, Math.min(stage, MAX_STAGES));
    assert.equal(promoted.hearts, 0);
    assert.equal(state.hearts, MAX_HEARTS);
    state = promoted;
  }
});

test('full reset smashes the lock and preserves settings and records', () => {
  const state = setProgress(toggleSound(createDefaultState(date)), MAX_HEARTS, MAX_STAGES);
  const reset = applyFullReset(state);
  assert.deepEqual(reset, { ...state, hearts: 0, unlockedStages: 0, lockSmashed: true });
});

test('manual progress rounds and clamps each count, preserving settings and logs', () => {
  const state = {
    ...appendLog(createDefaultState(date), '测试记录', date), locked: true, soundEnabled: false,
    allowUndoMedal: true, heartCooldownEnabled: true, lockSmashed: true, lastHeartAddedAt: 1000
  };
  for (const [hearts, stages, expectedHearts, expectedStages] of [
    [4, 2, 4, 2], [5.5, 1.4, 6, 1], [-1, 9, 0, MAX_STAGES], [8, -2, MAX_HEARTS, 0],
    [0, 0, 0, 0], [MAX_HEARTS, MAX_STAGES, MAX_HEARTS, MAX_STAGES],
    [NaN, 2, state.hearts, 2], [3, Infinity, 3, state.unlockedStages],
    [-Infinity, NaN, state.hearts, state.unlockedStages]
  ]) {
    assert.deepEqual(setProgress(state, hearts, stages), {
      ...state, hearts: expectedHearts, unlockedStages: expectedStages, lockSmashed: false, lastHeartAddedAt: null
    });
  }
});

test('settings update toggles and timers while preserving cooldown and lock state when normalized progress is unchanged', () => {
  const state = { ...createDefaultState(date), lockSmashed: true, lastHeartAddedAt: 1000 };
  const next = applySettings(state, {
    ...state, allowUndoHeart: false, allowUndoMedal: true, heartCooldownEnabled: true,
    heartCooldownSeconds: 45.6, resetHoldDuration: 1.26, hearts: 5.2, unlockedStages: 1.4
  });
  assert.deepEqual(next, {
    ...state, allowUndoHeart: false, allowUndoMedal: true, heartCooldownEnabled: true,
    heartCooldownSeconds: 46, resetHoldDuration: 1.3
  });
  assert.equal(getHeartCooldownRemainingMs(next, 2000), 45_000);
});

test('changing either progress count through settings clears the cooldown and smashed lock', () => {
  const state = { ...createDefaultState(date), lockSmashed: true, lastHeartAddedAt: 1000 };
  for (const change of [{ hearts: 6 }, { unlockedStages: 2 }]) {
    assert.deepEqual(applySettings(state, { ...state, ...change }), {
      ...state, ...change, lockSmashed: false, lastHeartAddedAt: null
    });
  }
});

test('settings trim a new password and preserve the current password for blank or non-string values', () => {
  const state = createDefaultState(date);
  const next = applySettings(state, { ...state, newPassword: '  new password  ' });
  assert.deepEqual(next, { ...state, settingsPassword: 'new password' });
  for (const newPassword of ['', ' \t ', 42]) {
    assert.deepEqual(applySettings(next, { ...next, newPassword }), next);
  }
});

test('settings clamp progress, cooldown and reset duration at both bounds', () => {
  const state = createDefaultState(date);
  for (const [value, expected] of [
    [-10, { hearts: 0, unlockedStages: 0, heartCooldownSeconds: 1, resetHoldDuration: 0.5 }],
    [MAX_COOLDOWN_SECONDS + 1, {
      hearts: MAX_HEARTS, unlockedStages: MAX_STAGES, heartCooldownSeconds: MAX_COOLDOWN_SECONDS, resetHoldDuration: 3
    }]
  ]) {
    assert.deepEqual(applySettings(state, {
      ...state, hearts: value, unlockedStages: value, heartCooldownSeconds: value, resetHoldDuration: value
    }), { ...state, ...expected });
  }
});

test('logs keep the 40 most recent entries in reverse chronological order', () => {
  const initial = createDefaultState(date);
  let state = initial;
  for (let index = 0; index < MAX_LOGS + 5; index++) state = appendLog(state, `记录 ${index}`, date);
  assert.equal(state.logs.length, MAX_LOGS);
  assert.equal(state.logs[0].text, '记录 44');
  assert.equal(state.logs.at(-1).text, '记录 5');
  assert.deepEqual(clearLogs(state).logs, []);
  assert.equal(state.logs.length, MAX_LOGS);
  assert.equal(initial.logs.length, 1);
});
