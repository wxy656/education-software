import {
  MAX_HEARTS, MAX_STAGES, DEFAULT_SETTINGS_PASSWORD, loadState, saveState, addHeart, undoHeart, undoMedal,
  getHeartCooldownRemainingMs, formatCooldown, promoteStage,
  applyFullReset, toggleLock, toggleSound, normalizeSettings, applySettings, appendLog, clearLogs
} from './state.js';
import { createSfx } from './audio.js';
import { createFx, MEDAL_COLORS } from './fx.js';

const byId = (id) => document.getElementById(id);
const stage = byId('stage');
const world = byId('world');
const wallLight = byId('wallLight');
const tray = world.querySelector('.top-bar-tray');
const status = byId('status');
const heartsContainer = byId('heartsContainer');
const cooldownBadge = byId('cooldownBadge');
const cooldownText = byId('cooldownText');
const btnPromo = byId('btnPromo');
const btnReset = byId('btnReset');
const resetHelp = byId('resetHelp');
const resetProgressArc = byId('resetProgressArc');
const btnControlsMenu = byId('btnControlsMenu');
const cornerControls = btnControlsMenu.parentElement;
const controlsTray = byId('controlsTray');
const btnSound = byId('btnSound');
const btnLock = byId('btnLock');
const btnSettings = byId('btnSettings');
const btnLog = byId('btnLog');
const modalSettings = byId('modalSettings');
const modalLog = byId('modalLog');
const modalConfirm = byId('modalConfirm');
const modalPassword = byId('modalPassword');
const btnConfirmOk = byId('btnConfirmOk');
const btnConfirmSettings = byId('btnConfirmSettings');
const inputSettingsPassword = byId('inputSettingsPassword');
const passwordError = byId('passwordError');
const optUndoHeart = byId('optUndoHeart');
const optUndoMedal = byId('optUndoMedal');
const optHeartCooldown = byId('optHeartCooldown');
const cooldownDuration = byId('cooldownDuration');
const optCooldownValue = byId('optCooldownValue');
const optCooldownUnit = byId('optCooldownUnit');
const optResetSec = byId('optResetSec');
const optResetSecLabel = byId('optResetSecLabel');
const logList = byId('logList');
const optProgressHearts = byId('optProgressHearts');
const optProgressStages = byId('optProgressStages');
const optNewPassword = byId('optNewPassword');
const medals = ['medal1', 'medal2', 'medal3'].map(byId);
const rails = ['rail1', 'rail2', 'rail3'].map(byId);
const railsByStage = [[], rails.slice(0, 1), rails.slice(1)];
const names = ['古钥匙', '船舵罗盘', '圣翼通道'];
const cooldownUnits = { days: 86400, hours: 3600, minutes: 60, seconds: 1 };
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

let state = loadState();
let isAnimating = false;
let chargingStar = false;
let lastHeartTap = -Infinity;
let lastMedalTap = -Infinity;
let lastMedalIndex = -1;
let cooldownTimer = null;
let hold = null;
let pendingConfirm = null;
let pendingSettingsDraft = null;

const sfx = createSfx(() => state.soundEnabled, () => state.resetHoldDuration);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const heartSlots = Array.from({ length: MAX_HEARTS }, (_, index) => {
  const slot = document.createElement('button');
  const image = document.createElement('img');
  slot.type = 'button';
  slot.className = 'heart-slot';
  slot.style.setProperty('--i', index);
  slot.style.setProperty('--consume-delay', `${index * 35}ms`);
  slot.style.setProperty('--restore-delay', `${index * 34}ms`);
  image.src = './assets/heart_filled.png';
  image.alt = '';
  image.draggable = false;
  image.className = 'heart-filled-img';
  slot.append(image);
  slot.addEventListener('click', () => handleHeart(index));
  heartsContainer.append(slot);
  return slot;
});
const fx = createFx(byId('fxCanvas'), byId('scene'), byId('poolReflect'));

function announce(message) {
  status.textContent = message;
}

function animate(element, effect, ...otherEffects) {
  element.classList.remove(effect, ...otherEffects);
  void element.offsetWidth;
  element.classList.add(effect);
}

function isBlocked() {
  return state.locked || isAnimating;
}

function syncSettingsInputs() {
  optUndoHeart.checked = state.allowUndoHeart;
  optUndoMedal.checked = state.allowUndoMedal;
  optHeartCooldown.checked = state.heartCooldownEnabled;
  cooldownDuration.disabled = !optHeartCooldown.checked;
  const [unit, seconds] = Object.entries(cooldownUnits).find(([, scale]) => state.heartCooldownSeconds % scale === 0);
  optCooldownUnit.value = unit;
  optCooldownValue.value = state.heartCooldownSeconds / seconds;
  optResetSec.value = state.resetHoldDuration;
  optResetSecLabel.value = `${state.resetHoldDuration.toFixed(1)} 秒`;
  optProgressHearts.value = state.hearts;
  optProgressStages.value = state.unlockedStages;
  optNewPassword.value = '';
}

function openConfirmation(title, message, action, confirm) {
  byId('confirmTitle').textContent = title;
  byId('confirmMessage').textContent = message;
  btnConfirmOk.textContent = action;
  pendingConfirm = confirm;
  sfx.cornerClick(310);
  modalConfirm.showModal();
}

function render() {
  const blocked = isBlocked();
  const remaining = state.hearts < MAX_HEARTS ? getHeartCooldownRemainingMs(state) : 0;
  const cooldown = remaining > 0 ? formatCooldown(remaining) : '';
  cooldownBadge.hidden = !cooldown;
  cooldownText.textContent = cooldown ? `爱心冷却 · ${cooldown}` : '';
  if (cooldown && cooldownTimer === null) {
    cooldownTimer = setInterval(render, 1000);
  } else if (!cooldown && cooldownTimer !== null) {
    clearInterval(cooldownTimer);
    cooldownTimer = null;
  }

  stage.classList.toggle('is-locked', state.locked);
  btnControlsMenu.classList.toggle('has-active-status', state.locked || !state.soundEnabled);
  btnSound.classList.toggle('is-muted', !state.soundEnabled);
  btnSound.setAttribute('aria-pressed', state.soundEnabled);
  btnLock.setAttribute('aria-pressed', state.locked);
  btnLock.setAttribute('aria-disabled', isAnimating);

  heartSlots.forEach((slot, index) => {
    const filled = index < state.hearts;
    const canUndo = state.allowUndoHeart && index === state.hearts - 1;
    const cooling = !filled && Boolean(cooldown);
    slot.classList.toggle('is-filled', filled);
    slot.classList.toggle('is-cooling', cooling);
    slot.classList.toggle('is-next-hint', !blocked && !cooling && index === state.hearts);
    slot.setAttribute('aria-disabled', blocked || (filled && !canUndo));
    const hint = canUndo ? '，双击撤回' : cooling ? `，冷却中，还需等待 ${cooldown}` : '';
    slot.setAttribute('aria-label', `第 ${index + 1} 颗爱心，${filled ? '已点亮' : '空槽'}${hint}`);
  });

  tray.style.setProperty('--pulse-period', `${1.17 + state.hearts * .09}s`);
  tray.style.setProperty('--pulse-strength', .22 + state.hearts * .095);
  const ready = state.hearts === MAX_HEARTS && !chargingStar;
  world.dataset.stages = state.unlockedStages;
  world.dataset.hearts = state.hearts;
  world.classList.toggle('is-promo-ready', ready);
  btnPromo.dataset.state = ready ? 'ready' : state.hearts > 0 ? 'charging' : 'dormant';
  btnPromo.setAttribute('aria-label', ready ? '星核晋升，已充满' : `星核晋升，${state.hearts} / ${MAX_HEARTS} 颗爱心`);

  medals.forEach((medal, index) => {
    const lit = index < state.unlockedStages;
    const canUndo = state.allowUndoMedal && index === state.unlockedStages - 1;
    medal.classList.toggle('is-lit', lit);
    medal.setAttribute('aria-label', `${names[index]}，${lit ? '已点亮' : '未点亮'}${canUndo ? '，双击回退' : ''}`);
  });
  railsByStage.forEach((stageRails, index) => {
    stageRails.forEach(rail => rail.classList.toggle('is-lit', index < state.unlockedStages));
  });
  for (const button of [btnPromo, btnReset, ...medals]) button.setAttribute('aria-disabled', blocked);

  const duration = `${state.resetHoldDuration.toFixed(1)} 秒`;
  resetHelp.textContent = `长按按钮，或按住空格键、回车键 ${duration}，清空爱心和勋章。`;
  btnConfirmSettings.disabled = isAnimating;
}

function commit(nextState, message) {
  const previousLogs = state.logs;
  if (state.unlockedStages !== nextState.unlockedStages || state.locked !== nextState.locked || state.allowUndoMedal !== nextState.allowUndoMedal) {
    lastMedalTap = -Infinity;
    lastMedalIndex = -1;
  }
  const heartsChanged = state.hearts !== nextState.hearts;
  state = message ? appendLog(nextState, message) : nextState;
  if (heartsChanged) sfx.syncDrone(state.hearts);
  saveState(state);
  render();
  if (modalLog.open && state.logs !== previousLogs) renderLogs();
}

function renderLogs() {
  const entries = state.logs.map(({ text, time }) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    const timestamp = document.createElement('span');
    item.className = 'log-item';
    label.textContent = text;
    timestamp.className = 'log-time';
    timestamp.textContent = time;
    item.append(label, timestamp);
    return item;
  });
  if (!entries.length) {
    const empty = document.createElement('li');
    empty.className = 'log-item';
    empty.textContent = '暂无契约记录';
    entries.push(empty);
  }
  logList.replaceChildren(...entries);
}

async function pressHeart(index) {
  const slot = heartSlots[index];
  sfx.heartAdd(index + 1);
  if (!reducedMotion.matches) {
    animate(slot, 'just-settled', 'just-undone', 'just-restored');
    animate(world, 'press-jolt', 'collapse-jolt');
    fx.spawnHeartForge(fx.getPoint(slot));
  }
  if (index !== MAX_HEARTS - 1) return;

  await wait(95);
  sfx.promoReady();
  const animated = !reducedMotion.matches;
  if (animated) {
    world.classList.add('is-eclipse');
    fx.spawnTraySurge(fx.getPoint(heartSlots[0]), fx.getPoint(btnPromo));
  }
  await wait(animated ? 400 : 420);
  if (animated && !reducedMotion.matches) {
    animate(tray, 'tray-recoil');
    fx.spawnFlare(fx.getPoint(btnPromo));
    fx.disturbCaustics(1120);
  }
  chargingStar = false;
  render();
  if (animated && !reducedMotion.matches) await wait(1500);
  world.classList.remove('is-eclipse', 'press-jolt');
  isAnimating = false;
  render();
  announce('爱心已满，可以晋升。');
}

function handleHeart(index) {
  if (isBlocked()) return;
  cancelResetHold();
  sfx.unlock();
  if (index >= state.hearts) {
    lastHeartTap = -Infinity;
    const now = Date.now();
    const remaining = getHeartCooldownRemainingMs(state, now);
    if (remaining > 0) {
      sfx.stoneThud();
      animate(heartSlots[state.hearts], 'flash-warn');
      animate(cooldownBadge, 'warn-pulse');
      announce(`爱心冷却中，还需等待 ${formatCooldown(remaining)}。`);
      return;
    }
    const next = addHeart(state, now);
    if (next.hearts === MAX_HEARTS) {
      chargingStar = true;
      isAnimating = true;
    }
    commit(next, `点亮第 ${next.hearts} / ${MAX_HEARTS} 颗生命爱心`);
    announce(`已点亮 ${next.hearts} 颗爱心。`);
    void pressHeart(next.hearts - 1);
  } else if (state.allowUndoHeart && index === state.hearts - 1) {
    const now = performance.now();
    if (now - lastHeartTap < 360) {
      lastHeartTap = -Infinity;
      openConfirmation(
        '确认撤回爱心',
        `确定要撤回第 ${state.hearts} 颗爱心吗？撤回后当前将变为 ${state.hearts - 1} / ${MAX_HEARTS} 颗爱心。`,
        '确认撤回',
        () => {
          if (isBlocked() || !state.allowUndoHeart || state.hearts === 0) return;
          const removedIndex = state.hearts - 1;
          const slot = heartSlots[removedIndex];
          if (!reducedMotion.matches) {
            animate(slot, 'just-undone', 'just-settled', 'just-restored');
            const star = removedIndex === MAX_HEARTS - 1 ? fx.getPoint(btnPromo) : undefined;
            fx.spawnHeartUndo(fx.getPoint(slot), star);
          }
          const next = undoHeart(state);
          commit(next, `撤回 1 颗爱心（当前 ${next.hearts} / ${MAX_HEARTS}）`);
          announce(`已撤回一颗爱心，当前 ${next.hearts} 颗。`);
          sfx.heartUndo();
        }
      );
    } else {
      lastHeartTap = now;
    }
  } else {
    lastHeartTap = -Infinity;
  }
}

heartsContainer.addEventListener('animationend', (event) => {
  if (event.animationName === 'heart-press') event.target.parentElement.classList.remove('just-settled');
  if (event.animationName === 'heart-undo') event.target.parentElement.classList.remove('just-undone');
  if (event.animationName === 'heart-restore') event.target.parentElement.classList.remove('just-restored');
  if (event.animationName === 'flash-warn') event.target.classList.remove('flash-warn');
});
reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) heartSlots.forEach(slot => slot.classList.remove('just-settled', 'just-undone', 'just-restored'));
});

function medalRim(medal, toward) {
  const center = fx.getPoint(medal);
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  const direction = .45 / Math.hypot(dx, dy);
  return fx.getPoint(medal, .5 + dx * direction, .5 + dy * direction);
}

function chargeRails(activeRails) {
  const horizontal = activeRails[0] === rails[0];
  const duration = horizontal ? 1050 : 720;
  // Start at the visible edge of the inlet medal.
  const inlet = horizontal ? 10 : 20;
  return new Promise(resolve => {
    let previousFrame;
    let elapsed = 0;
    function frame(now) {
      previousFrame ??= now;
      elapsed += Math.min(80, Math.max(0, now - previousFrame));
      previousFrame = now;
      const progress = Math.min(elapsed / duration, 1);
      const reveal = reducedMotion.matches ? Math.floor(progress * 3) / 3 : progress;
      activeRails.forEach(rail => {
        rail.style.setProperty('--rail-progress', `${inlet + (100 - inlet) * reveal}%`);
        rail.style.setProperty('--rail-glow', Math.min(1, (1 - progress) * 8));
        if (progress === 0) rail.classList.add('rail-charging');
      });
      if (progress < 1) requestAnimationFrame(frame);
      // Give the full-width rail a frame before committing the medal.
      else requestAnimationFrame(resolve);
    }
    requestAnimationFrame(frame);
  });
}

btnPromo.addEventListener('click', async () => {
  if (isBlocked()) return;
  cancelResetHold();
  lastHeartTap = -Infinity;
  sfx.unlock();
  if (state.hearts < MAX_HEARTS) {
    sfx.stoneThud();
    animate(btnPromo, 'shake-deny');
    heartSlots.slice(state.hearts).forEach((slot) => animate(slot, 'flash-warn'));
    announce(`还需点亮 ${MAX_HEARTS - state.hearts} 颗爱心。`);
    return;
  }

  isAnimating = true;
  const unlocked = state.unlockedStages < MAX_STAGES;
  const index = Math.min(state.unlockedStages, MAX_STAGES - 1);
  render();
  heartSlots.forEach(slot => slot.classList.add('is-consuming'));
  sfx.promoConsume();
  await wait(570);

  const medal = medals[index];
  const activeRails = unlocked ? railsByStage[index] : [];
  const star = fx.getPoint(btnPromo);
  const target = fx.getPoint(medal);
  const sources = activeRails.map((_, i) => medals[i]);
  const entries = sources.length ? sources.map(source => medalRim(medal, fx.getPoint(source))) : [medalRim(medal, star)];
  if (activeRails.length) {
    const inlets = sources.map(source => medalRim(source, target));
    inlets.forEach(inlet => fx.spawnTraySurge(star, inlet, 220));
    await wait(220);
    inlets.forEach(inlet => fx.spawnSparks(inlet, 4));
  } else {
    fx.spawnTraySurge(star, entries[0], 720);
  }
  const playedUpgradeSample = sfx.promoAscend();
  if (activeRails.length) {
    await chargeRails(activeRails);
  } else {
    await wait(720);
  }
  entries.forEach(entry => fx.spawnSparks(entry, activeRails.length ? 4 : 8));
  const message = unlocked ? `星核晋升成功：点亮【${names[index]}】勋章` : '满槽圣光圆满巡礼（全三阶勋章共鸣）';
  heartSlots.forEach(slot => slot.classList.remove('is-consuming', 'just-settled'));
  commit(promoteStage(state), message);
  activeRails.forEach(rail => {
    rail.classList.remove('rail-charging');
    rail.style.removeProperty('--rail-progress');
    rail.style.removeProperty('--rail-glow');
  });
  announce(message);
  if (!playedUpgradeSample) sfx.medalUnlock();
  illuminate(index, false, { silentAudio: playedUpgradeSample });
  isAnimating = false;
  render();
});

const climates = ['climate-key', 'climate-compass', 'climate-wings'];

function illuminate(index, focused, { silentAudio = false } = {}) {
  const medal = medals[index];
  const point = fx.getPoint(medal);
  wallLight.className = focused ? 'focused' : '';
  animate(wallLight, climates[index]);
  animate(world, 'sunlit-wall');
  animate(medal.querySelector('.medal-bezel'), 'bezel-lock');
  if (!silentAudio) sfx.medalAction(index + 1, focused);
  fx.spawnMedalSparkles(point, MEDAL_COLORS[index], focused);
  if (index === 0) fx.spawnHeatwave(point, focused);
  if (index === 1) fx.spawnShroudClearing(point, focused);
  if (index === 2) fx.spawnCourtyardWind(point, focused);
}

async function retractMedal(index) {
  if (isBlocked() || !state.allowUndoMedal || state.unlockedStages !== index + 1) return;
  isAnimating = true;
  lastHeartTap = -Infinity;
  const medal = medals[index];
  const bezel = medal.querySelector('.medal-bezel');
  const activeRails = railsByStage[index];
  const animated = !reducedMotion.matches;
  render();
  sfx.medalUndo(index + 1);
  wallLight.className = '';
  world.classList.remove('sunlit-wall');
  fx.clearMedalAction();
  if (animated) {
    animate(bezel, 'bezel-unlock', 'bezel-lock');
    activeRails.forEach(rail => rail.classList.add('rail-drain'));
    const point = fx.getPoint(medal);
    fx.spawnMedalUndo(point, index);
    fx.spawnReturnStream(point, fx.getPoint(heartSlots[0]), MEDAL_COLORS[index]);
    await wait(210);
  }
  const next = undoMedal(state);
  const message = `回退【${names[index]}】勋章（当前 ${next.unlockedStages} / ${MAX_STAGES} 阶，${next.hearts} / ${MAX_HEARTS} 心）`;
  commit(next, message);
  if (animated && !reducedMotion.matches) {
    heartSlots.slice(0, next.hearts).forEach(slot => {
      slot.classList.remove('just-undone', 'just-settled');
      slot.classList.add('just-restored');
    });
  }
  announce(message);
  if (animated && !reducedMotion.matches) await wait(250);
  bezel.classList.remove('bezel-unlock');
  activeRails.forEach(rail => rail.classList.remove('rail-drain'));
  isAnimating = false;
  render();
}

medals.forEach((medal, index) => medal.addEventListener('click', () => {
  if (isBlocked()) return;
  cancelResetHold();
  sfx.unlock();
  const canUndo = state.allowUndoMedal && index === state.unlockedStages - 1;
  const now = performance.now();
  const undo = canUndo && index === lastMedalIndex && now - lastMedalTap <= 380;
  lastMedalTap = canUndo && !undo ? now : -Infinity;
  lastMedalIndex = canUndo && !undo ? index : -1;

  if (undo) {
    openConfirmation(
      '确认回退勋章',
      `确定要回退【${names[index]}】勋章吗？回退后勋章将熄灭，下方爱心将恢复为 ${MAX_HEARTS - 1} / ${MAX_HEARTS} 颗。`,
      '确认回退',
      () => void retractMedal(index)
    );
    return;
  }
  if (index >= state.unlockedStages) {
    sfx.stoneThud();
    announce(`${names[index]}尚未点亮。`);
    animate(medal, 'stone-thud');
    return;
  }
  illuminate(index, true);
}));

function endHoldInput() {
  const { frame, pointerId } = hold;
  hold = null;
  cancelAnimationFrame(frame);
  if (pointerId !== undefined && btnReset.hasPointerCapture(pointerId)) btnReset.releasePointerCapture(pointerId);
}

function clearCharge() {
  world.classList.remove('is-holding-reset', 'is-strained');
  world.style.removeProperty('--hold');
  resetProgressArc.style.strokeDashoffset = '';
}

function cancelResetHold() {
  if (!hold) return;
  endHoldInput();
  clearCharge();
  sfx.releaseHold();
}

async function executeReset() {
  endHoldInput();
  isAnimating = true;
  lastHeartTap = -Infinity;
  heartSlots.forEach(slot => slot.classList.remove('just-undone', 'just-restored', 'just-settled'));
  sfx.syncDrone(0);
  sfx.silence();
  clearCharge();
  wallLight.className = '';
  world.classList.remove('sunlit-wall');
  fx.clearMedalAction();
  sfx.hammerSmash();
  const litMedals = medals.slice(0, state.unlockedStages);
  const litRails = rails.filter(rail => rail.classList.contains('is-lit'));
  const filledHearts = heartSlots.slice(0, state.hearts).reverse();
  if (!reducedMotion.matches) {
    render();
    // The audio graph uses the same lead-in to clear the winch before impact.
    await wait(50);
    animate(world, 'collapse-jolt', 'press-jolt');
    const origin = fx.getPoint(btnReset);
    fx.spawnGlassShardsWithSplash(origin);
    fx.spawnStoneDustPuff(origin);
    await wait(130);
    world.classList.add('is-quenching');
    litRails.forEach(rail => rail.classList.add('is-dispelled'));
    for (const medal of litMedals) {
      medal.classList.add('is-dispelled');
      fx.spawnQuenchAsh(fx.getPoint(medal), 16);
    }
    await wait(110);
    btnPromo.classList.add('is-dispelled');
    for (const [index, slot] of filledHearts.entries()) {
      if (index) await wait(32);
      slot.classList.add('is-dispelled');
      fx.spawnQuenchAsh(fx.getPoint(slot), 12);
    }
    await wait(180);
  }
  const message = '圣骑士战锤碎锁：爱心与全部阶段勋章已彻底清零';
  isAnimating = false;
  commit(applyFullReset(state), message);
  [...litMedals, ...litRails, ...filledHearts, btnPromo].forEach(piece => piece.classList.remove('is-dispelled'));
  world.classList.remove('collapse-jolt', 'is-quenching');
  announce(message);
}

function startResetHold(source) {
  if (hold || isBlocked()) return;
  sfx.unlock();
  if (!state.hearts && !state.unlockedStages) {
    sfx.stoneThud();
    announce('爱心和勋章已清空。');
    return;
  }
  const duration = state.resetHoldDuration * 1000;
  const start = performance.now();
  let filament = 0;
  world.classList.remove('collapse-jolt', 'press-jolt');
  world.classList.add('is-holding-reset');
  sfx.startHold();
  if (source.pointerId !== undefined) btnReset.setPointerCapture(source.pointerId);

  function tick(now) {
    const progress = Math.min(1, (now - start) / duration);
    resetProgressArc.style.strokeDashoffset = 100 * (1 - progress);
    world.style.setProperty('--hold', progress.toFixed(3));
    world.classList.toggle('is-strained', progress > .7);
    if (!reducedMotion.matches && state.hearts && now - start >= filament * 48) {
      const slot = heartSlots[filament % state.hearts];
      fx.spawnDrainFilament(fx.getPoint(slot), fx.getPoint(btnReset));
      filament++;
    }
    if (progress < 1) hold.frame = requestAnimationFrame(tick);
    else void executeReset();
  }
  hold = { ...source, frame: requestAnimationFrame(tick) };
}

btnReset.addEventListener('pointerdown', (event) => {
  if (event.isPrimary && event.button === 0) startResetHold({ pointerId: event.pointerId });
});
btnReset.addEventListener('pointermove', (event) => {
  if (hold?.pointerId !== event.pointerId) return;
  const rect = btnReset.getBoundingClientRect();
  const x = event.clientX - rect.left - rect.width / 2;
  const y = event.clientY - rect.top - rect.height / 2;
  if (Math.max(Math.abs(x), Math.abs(y)) > Math.max(22, rect.width / 2)) cancelResetHold();
});
for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  btnReset.addEventListener(eventName, (event) => {
    if (hold?.pointerId === event.pointerId) cancelResetHold();
  });
}
btnReset.addEventListener('keydown', (event) => {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  event.preventDefault();
  if (!event.repeat) startResetHold({ key: event.key });
});
btnReset.addEventListener('keyup', (event) => {
  if (hold?.key !== event.key) return;
  event.preventDefault();
  cancelResetHold();
});
for (const eventName of ['contextmenu', 'selectstart']) {
  stage.addEventListener(eventName, (event) => event.preventDefault());
}
stage.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'touch' && !event.isPrimary) cancelResetHold();
});
let initialTouch;
stage.addEventListener('touchstart', ({ touches }) => {
  if (touches.length === 1) initialTouch = touches[0];
}, { passive: true });
stage.addEventListener('touchmove', (event) => {
  const touch = event.touches[0];
  const dragged = initialTouch && touch
    && Math.hypot(touch.clientX - initialTouch.clientX, touch.clientY - initialTouch.clientY) > 6;
  if (event.touches.length > 1 || dragged) event.preventDefault();
}, { passive: false });
// Safari also delivers pinch gestures through these events.
for (const eventName of ['gesturestart', 'gesturechange']) {
  document.addEventListener(eventName, (event) => event.preventDefault(), { passive: false });
}
btnReset.addEventListener('blur', cancelResetHold);
window.addEventListener('blur', cancelResetHold);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelResetHold();
});

function setControlsOpen(open, restoreFocus = false) {
  controlsTray.hidden = !open;
  btnControlsMenu.setAttribute('aria-expanded', open);
  btnControlsMenu.setAttribute('aria-label', open ? '收起圣殿控制' : '展开圣殿控制');
  if (restoreFocus) btnControlsMenu.focus();
}

btnControlsMenu.addEventListener('click', () => {
  setControlsOpen(controlsTray.hidden);
  sfx.cornerClick(330);
});

if (document.fullscreenEnabled && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches) {
  const btnFullscreen = byId('btnFullscreen');
  btnFullscreen.hidden = false;
  btnFullscreen.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      announce('暂时无法切换全屏，可从主屏幕打开游戏。');
    }
  });
  document.addEventListener('fullscreenchange', () => {
    const fullscreen = Boolean(document.fullscreenElement);
    btnFullscreen.setAttribute('aria-pressed', String(fullscreen));
    btnFullscreen.title = fullscreen ? '退出全屏' : '全屏';
  });
}

document.addEventListener('click', event => {
  if (!controlsTray.hidden && !cornerControls.contains(event.target)) setControlsOpen(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !controlsTray.hidden && !document.querySelector('dialog[open]')) {
    setControlsOpen(false, true);
  }
});

btnSound.addEventListener('click', () => {
  commit(toggleSound(state));
  cancelResetHold();
  if (state.soundEnabled) {
    sfx.cornerClick(380);
  } else {
    sfx.mute();
  }
});

btnLock.addEventListener('click', () => {
  if (isAnimating) return;
  cancelResetHold();
  lastHeartTap = -Infinity;
  sfx.unlock();
  const next = toggleLock(state);
  const message = next.locked ? '已锁定圣殿界面（防误触）' : '已解除界面锁定';
  commit(next, message);
  announce(message);
  sfx.cornerClick(state.locked ? 240 : 360);
});

btnSettings.addEventListener('click', () => {
  setControlsOpen(false, true);
  cancelResetHold();
  lastHeartTap = -Infinity;
  sfx.cornerClick(310);
  syncSettingsInputs();
  modalSettings.showModal();
});

btnLog.addEventListener('click', () => {
  setControlsOpen(false, true);
  cancelResetHold();
  lastHeartTap = -Infinity;
  sfx.cornerClick(340);
  renderLogs();
  modalLog.showModal();
});

document.querySelectorAll('[data-close]').forEach((element) => {
  element.addEventListener('click', () => byId(element.dataset.close).close());
});

modalConfirm.addEventListener('close', () => { pendingConfirm = null; });
btnConfirmOk.addEventListener('click', () => {
  if (!modalConfirm.open) return;
  const confirm = pendingConfirm;
  modalConfirm.close();
  confirm?.();
});

optHeartCooldown.addEventListener('change', () => { cooldownDuration.disabled = !optHeartCooldown.checked; });
optResetSec.addEventListener('input', () => { optResetSecLabel.value = `${optResetSec.valueAsNumber.toFixed(1)} 秒`; });
inputSettingsPassword.addEventListener('input', () => { passwordError.textContent = ''; });
modalSettings.addEventListener('close', () => { pendingSettingsDraft = null; });

byId('settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  if (isAnimating) return;
  const draft = normalizeSettings(state, {
    allowUndoHeart: optUndoHeart.checked,
    allowUndoMedal: optUndoMedal.checked,
    heartCooldownEnabled: optHeartCooldown.checked,
    heartCooldownSeconds: optCooldownValue.valueAsNumber * cooldownUnits[optCooldownUnit.value],
    resetHoldDuration: optResetSec.valueAsNumber,
    hearts: optProgressHearts.valueAsNumber,
    unlockedStages: optProgressStages.valueAsNumber,
    newPassword: optNewPassword.value
  });
  const { newPassword, ...settings } = draft;
  const passwordChanged = newPassword && newPassword !== state.settingsPassword;
  if (!passwordChanged && !Object.keys(settings).some((key) => settings[key] !== state[key])) {
    modalSettings.close();
    return;
  }
  pendingSettingsDraft = draft;
  byId('passwordDefaultHint').hidden = state.settingsPassword !== DEFAULT_SETTINGS_PASSWORD;
  inputSettingsPassword.value = '';
  passwordError.textContent = '';
  modalPassword.showModal();
  inputSettingsPassword.focus();
});

byId('passwordForm').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!modalPassword.open || !pendingSettingsDraft) return;
  if (inputSettingsPassword.value !== state.settingsPassword) {
    passwordError.textContent = '密码错误，请重新输入。';
    sfx.stoneThud();
    animate(inputSettingsPassword, 'warn-pulse');
    inputSettingsPassword.focus();
    inputSettingsPassword.select();
    return;
  }
  const next = applySettings(state, pendingSettingsDraft);
  const changes = ['仪轨设置已生效'];
  if (next.hearts !== state.hearts || next.unlockedStages !== state.unlockedStages) {
    changes.push(`手动设定进度 ${next.hearts} 心 · ${next.unlockedStages} 勋章`);
  }
  if (next.settingsPassword !== state.settingsPassword) changes.push('已修改设置密码');
  modalPassword.close();
  modalSettings.close();
  commit(next, changes.join('，'));
  announce('仪轨设置已生效。');
  sfx.cornerClick(380);
});

byId('btnClearLogs').addEventListener('click', () => {
  commit(clearLogs(state));
  sfx.cornerClick(280);
});

sfx.syncDrone(state.hearts);
render();
saveState(state);

async function registerOffline() {
  const { serviceWorker } = navigator;
  const url = new URL('./sw.js', location.href);
  const hasGameController = () => serviceWorker.controller?.scriptURL === url.href;
  const hadGameController = hasGameController();
  const offlineStatus = byId('offlineStatus');
  const showFailure = () => {
    if (!hasGameController()) offlineStatus.textContent = '离线准备失败，请联网重新打开';
  };

  if (!hadGameController) offlineStatus.textContent = '正在准备离线资源…';
  serviceWorker.addEventListener('controllerchange', () => {
    if (!hasGameController()) return;
    if (hadGameController) {
      location.reload();
      return;
    }
    offlineStatus.textContent = '可离线使用';
    setTimeout(() => { offlineStatus.textContent = ''; }, 6000);
  });

  try {
    const registration = await serviceWorker.register(url, { updateViaCache: 'none' });
    if (registration.active) return;
    const worker = registration.installing ?? registration.waiting;
    const checkInstall = () => {
      if (!worker || worker.state === 'redundant') showFailure();
    };
    worker?.addEventListener('statechange', checkInstall);
    checkInstall();
  } catch {
    showFailure();
  }
}

if ('serviceWorker' in navigator) registerOffline();
