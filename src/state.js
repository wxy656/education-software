export const STORAGE_KEY = 'paladin_sanctuary_state_v1';
export const MAX_HEARTS = 7;
export const MAX_STAGES = 3;
export const MAX_LOGS = 40;
export const MAX_COOLDOWN_SECONDS = 30 * 86400;
export const DEFAULT_SETTINGS_PASSWORD = '1234';

const pad = (value) => String(value).padStart(2, '0');
const roundAndClamp = (value, min, max, fallback, scale = 1) => Number.isFinite(value)
  ? Math.round(Math.min(max, Math.max(min, value)) * scale) / scale
  : fallback;

export function formatTimestamp(date = new Date()) {
  const day = [date.getMonth() + 1, date.getDate()].map(pad).join('-');
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
  return `${day} ${time}`;
}

export function createDefaultState(date = new Date()) {
  return {
    hearts: 5,
    unlockedStages: 1,
    locked: false,
    soundEnabled: true,
    lockSmashed: false,
    allowUndoHeart: true,
    allowUndoMedal: false,
    heartCooldownEnabled: false,
    heartCooldownSeconds: 3600,
    lastHeartAddedAt: null,
    resetHoldDuration: 1,
    settingsPassword: DEFAULT_SETTINGS_PASSWORD,
    logs: [{ text: '圣殿仪轨已初始化（古钥匙已点亮）', time: formatTimestamp(date) }]
  };
}

export function loadState(storage) {
  const state = createDefaultState();
  try {
    const saved = JSON.parse((storage ?? globalThis.localStorage)?.getItem(STORAGE_KEY) ?? 'null');
    if (!saved || typeof saved !== 'object') return state;

    for (const key of ['locked', 'soundEnabled', 'lockSmashed', 'allowUndoHeart', 'allowUndoMedal', 'heartCooldownEnabled']) {
      if (typeof saved[key] === 'boolean') state[key] = saved[key];
    }
    if (Number.isInteger(saved.hearts) && saved.hearts >= 0 && saved.hearts <= MAX_HEARTS) {
      state.hearts = saved.hearts;
    }
    if (Number.isInteger(saved.unlockedStages) && saved.unlockedStages >= 0 && saved.unlockedStages <= MAX_STAGES) {
      state.unlockedStages = saved.unlockedStages;
    }
    if (Number.isInteger(saved.heartCooldownSeconds) && saved.heartCooldownSeconds >= 1 && saved.heartCooldownSeconds <= MAX_COOLDOWN_SECONDS) {
      state.heartCooldownSeconds = saved.heartCooldownSeconds;
    }
    if (Number.isFinite(saved.lastHeartAddedAt) && saved.lastHeartAddedAt >= 0) {
      state.lastHeartAddedAt = saved.lastHeartAddedAt;
    }
    if (typeof saved.resetHoldDuration === 'number' && saved.resetHoldDuration >= 0.5 && saved.resetHoldDuration <= 3) {
      state.resetHoldDuration = Math.round(saved.resetHoldDuration * 10) / 10;
    }
    if (typeof saved.settingsPassword === 'string' && saved.settingsPassword.trim().length > 0) {
      state.settingsPassword = saved.settingsPassword;
    }
    if (Array.isArray(saved.logs)) {
      state.logs = saved.logs.filter((entry) => typeof entry?.text === 'string' && typeof entry.time === 'string')
        .slice(0, MAX_LOGS);
    }
  } catch {
    // Storage may be unavailable or contain invalid JSON.
  }
  return state;
}

export function saveState(state, storage) {
  try {
    (storage ?? globalThis.localStorage)?.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Play can continue in memory when storage is unavailable.
  }
}

export function getHeartCooldownRemainingMs(state, now = Date.now()) {
  if (!state.heartCooldownEnabled || state.lastHeartAddedAt === null) return 0;
  return Math.max(0, state.lastHeartAddedAt + state.heartCooldownSeconds * 1000 - now);
}

export function formatCooldown(ms) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const ss = pad(seconds % 60);
  const mm = pad(Math.floor(seconds / 60) % 60);
  if (seconds < 3600) return `${mm}:${ss}`;
  const hours = Math.floor(seconds / 3600);
  if (seconds < 86400) return `${hours}时 ${mm}分 ${ss}秒`;
  return `${Math.floor(hours / 24)}天 ${pad(hours % 24)}时 ${mm}分`;
}

export function addHeart(state, now = Date.now()) {
  if (state.locked || state.hearts >= MAX_HEARTS || getHeartCooldownRemainingMs(state, now) > 0) return state;
  return { ...state, hearts: state.hearts + 1, lockSmashed: false, lastHeartAddedAt: now };
}

export function undoHeart(state) {
  if (state.locked || !state.allowUndoHeart || state.hearts === 0) return state;
  return { ...state, hearts: state.hearts - 1, lastHeartAddedAt: null };
}

export function undoMedal(state) {
  if (state.locked || !state.allowUndoMedal || state.unlockedStages === 0) return state;
  return setProgress(state, MAX_HEARTS - 1, state.unlockedStages - 1);
}

export function promoteStage(state) {
  if (state.locked || state.hearts < MAX_HEARTS) return state;
  return { ...state, hearts: 0, unlockedStages: Math.min(state.unlockedStages + 1, MAX_STAGES) };
}

export function applyFullReset(state) {
  return { ...state, hearts: 0, unlockedStages: 0, lockSmashed: true, lastHeartAddedAt: null };
}

export function toggleLock(state) {
  return { ...state, locked: !state.locked };
}

export function toggleSound(state) {
  return { ...state, soundEnabled: !state.soundEnabled };
}

export function setProgress(state, hearts, unlockedStages) {
  const nextHearts = roundAndClamp(hearts, 0, MAX_HEARTS, state.hearts);
  const nextStages = roundAndClamp(unlockedStages, 0, MAX_STAGES, state.unlockedStages);
  return { ...state, hearts: nextHearts, unlockedStages: nextStages, lockSmashed: false, lastHeartAddedAt: null };
}

export function normalizeSettings(state, draft) {
  return {
    allowUndoHeart: Boolean(draft.allowUndoHeart),
    allowUndoMedal: Boolean(draft.allowUndoMedal),
    heartCooldownEnabled: Boolean(draft.heartCooldownEnabled),
    heartCooldownSeconds: roundAndClamp(draft.heartCooldownSeconds, 1, MAX_COOLDOWN_SECONDS, state.heartCooldownSeconds),
    resetHoldDuration: roundAndClamp(draft.resetHoldDuration, 0.5, 3, state.resetHoldDuration, 10),
    hearts: roundAndClamp(draft.hearts, 0, MAX_HEARTS, state.hearts),
    unlockedStages: roundAndClamp(draft.unlockedStages, 0, MAX_STAGES, state.unlockedStages),
    newPassword: typeof draft.newPassword === 'string' ? draft.newPassword.trim() : ''
  };
}

export function applySettings(state, draft) {
  const { hearts, unlockedStages, newPassword, ...settings } = normalizeSettings(state, draft);
  const next = { ...state, ...settings, settingsPassword: newPassword || state.settingsPassword };
  if (hearts !== state.hearts || unlockedStages !== state.unlockedStages) {
    return setProgress(next, hearts, unlockedStages);
  }
  return next;
}

export function appendLog(state, text, date = new Date()) {
  const entry = { text, time: formatTimestamp(date) };
  return { ...state, logs: [entry, ...state.logs.slice(0, MAX_LOGS - 1)] };
}

export function clearLogs(state) {
  return { ...state, logs: [] };
}
