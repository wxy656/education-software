(() => {
  'use strict';

  const STORAGE_KEY = 'paladin_sanctuary_state_v1';
  const MAX_HEARTS = 7;
  const MAX_STAGES = 3;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 82; // r=82 -> 515.22

  // ==================== 默认状态（首次打开呈现 5/7 心 + 1/3 勋章） ====================
  const defaultState = {
    hearts: 5,
    unlockedStages: 1,
    locked: false,
    soundEnabled: true,
    lockSmashed: false,
    allowUndoHeart: true,
    resetHoldDuration: 1.0,
    logs: [
      { text: '圣殿仪轨已初始化（古钥匙已点亮）', time: formatNow() }
    ]
  };

  let state = loadState();
  let isAnimating = false;
  let lastHeartTapTime = 0;

  // ==================== DOM 引用 ====================
  const stageEl = document.getElementById('stage');
  const centerPulseEl = document.getElementById('centerPulse');
  const heartsContainer = document.getElementById('heartsContainer');
  const btnPromo = document.getElementById('btnPromo');
  const btnSound = document.getElementById('btnSound');
  const btnLock = document.getElementById('btnLock');
  const btnSettings = document.getElementById('btnSettings');
  const btnLog = document.getElementById('btnLog');
  const btnReset = document.getElementById('btnReset');
  const resetProgressArc = document.getElementById('resetProgressArc');
  const warhammerWrap = document.getElementById('warhammerWrap');

  const rails = [
    document.getElementById('rail1'),
    document.getElementById('rail2')
  ];
  const medals = [
    document.getElementById('medal1'),
    document.getElementById('medal2'),
    document.getElementById('medal3')
  ];

  const modalSettings = document.getElementById('modalSettings');
  const modalLog = document.getElementById('modalLog');
  const optUndoHeart = document.getElementById('optUndoHeart');
  const optResetSec = document.getElementById('optResetSec');
  const optResetSecLabel = document.getElementById('optResetSecLabel');
  const logList = document.getElementById('logList');
  const btnClearLogs = document.getElementById('btnClearLogs');

  // ==================== Web Audio 圣殿程序化音效引擎 ====================
  const SFX = (() => {
    let ctx = null;
    let holdOsc = null;
    let holdGain = null;

    function ensureCtx() {
      if (!state.soundEnabled) return null;
      if (!ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        ctx = new AudioCtx();
      }
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      return ctx;
    }

    function playTone(freq, duration, type = 'sine', vol = 0.14, delay = 0, slideTo = null) {
      const c = ensureCtx();
      if (!c) return;
      const now = c.currentTime + delay;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (slideTo) {
        osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
      }
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(vol, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(now);
      osc.stop(now + duration + 0.03);
    }

    function playNoise(duration, vol = 0.2, filterFreq = 1200) {
      const c = ensureCtx();
      if (!c) return;
      const bufSize = Math.floor(c.sampleRate * duration);
      const buffer = c.createBuffer(1, bufSize, c.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < bufSize; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufSize * 0.35));
      }
      const src = c.createBufferSource();
      src.buffer = buffer;

      const filter = c.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = filterFreq;

      const gain = c.createGain();
      gain.gain.setValueAtTime(vol, c.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, c.currentTime + duration);

      src.connect(filter);
      filter.connect(gain);
      gain.connect(c.destination);
      src.start();
    }

    return {
      unlock() { ensureCtx(); },
      heartAdd(index) {
        // 五声音阶温润圣铃（随心数递增升高音高）
        const notes = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66];
        const f = notes[Math.min(index, notes.length - 1)];
        playTone(f, 0.42, 'triangle', 0.14);
        playTone(f * 2, 0.3, 'sine', 0.06, 0.04);
      },
      heartUndo() {
        playTone(440, 0.22, 'sine', 0.1, 0, 310);
      },
      promoReady() {
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
          playTone(f, 0.65, 'triangle', 0.12, i * 0.07);
        });
      },
      promoAscend() {
        [392, 523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => {
          playTone(f, 0.9, 'triangle', 0.12, i * 0.065);
        });
      },
      medalUnlock() {
        playTone(196, 0.75, 'triangle', 0.2);
        playTone(392, 0.95, 'sine', 0.16, 0.03);
        playTone(587.33, 1.0, 'triangle', 0.12, 0.08);
        playTone(783.99, 1.1, 'sine', 0.1, 0.14);
      },
      medalAction(stage) {
        if (stage === 1) {
          // 钥匙金属开锁声
          playTone(640, 0.14, 'square', 0.06);
          playTone(960, 0.35, 'triangle', 0.14, 0.08);
        } else if (stage === 2) {
          // 罗盘水晶共鸣
          playTone(587.33, 0.6, 'sine', 0.12);
          playTone(880, 0.7, 'sine', 0.09, 0.1);
        } else {
          // 圣翼空灵和弦
          playTone(523.25, 0.85, 'sine', 0.11);
          playTone(783.99, 0.9, 'sine', 0.09, 0.06);
          playTone(1046.5, 0.95, 'triangle', 0.08, 0.12);
        }
      },
      stoneThud() {
        playTone(110, 0.22, 'triangle', 0.18, 0, 52);
        playNoise(0.14, 0.12, 420);
      },
      cornerClick(pitch = 480) {
        playTone(pitch, 0.16, 'triangle', 0.11);
      },
      startHold() {
        const c = ensureCtx();
        if (!c) return;
        this.stopHold();
        holdOsc = c.createOscillator();
        holdGain = c.createGain();
        holdOsc.type = 'sawtooth';
        holdOsc.frequency.setValueAtTime(75, c.currentTime);
        holdOsc.frequency.linearRampToValueAtTime(190, c.currentTime + state.resetHoldDuration);

        const filter = c.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 340;

        holdGain.gain.setValueAtTime(0.001, c.currentTime);
        holdGain.gain.linearRampToValueAtTime(0.08, c.currentTime + state.resetHoldDuration);

        holdOsc.connect(filter);
        filter.connect(holdGain);
        holdGain.connect(c.destination);
        holdOsc.start();
      },
      stopHold() {
        if (holdOsc) {
          try { holdOsc.stop(); } catch (_) {}
          holdOsc.disconnect();
          holdOsc = null;
        }
        if (holdGain) {
          holdGain.disconnect();
          holdGain = null;
        }
      },
      hammerSmash() {
        // 低频铁锤重击 + 高频红珐琅瓷釉崩碎
        playTone(135, 0.52, 'sawtooth', 0.24, 0, 32);
        playNoise(0.32, 0.34, 600);
        playNoise(0.24, 0.24, 2800);
        playTone(1480, 0.14, 'triangle', 0.09, 0.04, 720);
        playTone(1890, 0.18, 'triangle', 0.08, 0.09, 980);
      }
    };
  })();

  // ==================== Canvas 2D Retina 粒子与飞行光轨引擎 ====================
  const FX = (() => {
    const canvas = document.getElementById('fxCanvas');
    const ctx = canvas.getContext('2d');
    const particles = [];
    const projectiles = [];
    const ripples = [];
    let width = 0;
    let height = 0;

    function resize() {
      const rect = stageEl.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = rect.width;
      height = rect.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function getCenter(el) {
      const stageRect = stageEl.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return {
        x: r.left - stageRect.left + r.width / 2,
        y: r.top - stageRect.top + r.height / 2
      };
    }

    function spawnBurst(x, y, options = {}) {
      const {
        count = 16,
        colors = ['#ffd87a', '#ff9b52', '#fff3c8'],
        speedMin = 1.6,
        speedMax = 5.4,
        sizeMin = 2.5,
        sizeMax = 6.5,
        gravity = 0.06,
        lifeMin = 26,
        lifeMax = 52,
        shape = 'circle' // 'circle' | 'shard' | 'feather'
      } = options;

      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = speedMin + Math.random() * (speedMax - speedMin);
        particles.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - (shape === 'shard' ? 2.2 : 0.6),
          size: sizeMin + Math.random() * (sizeMax - sizeMin),
          color: colors[i % colors.length],
          alpha: 1,
          life: 0,
          maxLife: lifeMin + Math.random() * (lifeMax - lifeMin),
          gravity,
          shape,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 0.26
        });
      }
    }

    function spawnRipple(x, y, color = 'rgba(255, 224, 138, 0.85)', maxRadius = 110) {
      ripples.push({ x, y, r: 10, maxRadius, color, alpha: 0.95 });
    }

    // 贝塞尔弧线光球飞行（爱心 -> 花萼 / 花萼 -> 勋章）
    function launchOrb(from, to, options = {}) {
      const {
        color = '#ff9868',
        coreColor = '#fff7d6',
        size = 6,
        duration = 520,
        arcHeight = -65,
        onArrive = null
      } = options;

      projectiles.push({
        startX: from.x,
        startY: from.y,
        ctrlX: (from.x + to.x) / 2 + (Math.random() - 0.5) * 40,
        ctrlY: Math.min(from.y, to.y) + arcHeight,
        endX: to.x,
        endY: to.y,
        color,
        coreColor,
        size,
        startTime: performance.now(),
        duration,
        onArrive,
        trail: []
      });
    }

    function loop(now) {
      ctx.clearRect(0, 0, width, height);

      // 满充能时在升级花萼周围持续飘升微量星尘
      if (state.hearts >= MAX_HEARTS && !state.locked && Math.random() < 0.25) {
        const c = getCenter(btnPromo);
        particles.push({
          x: c.x + (Math.random() - 0.5) * 34,
          y: c.y + 8,
          vx: (Math.random() - 0.5) * 0.6,
          vy: -1.1 - Math.random() * 1.4,
          size: 1.8 + Math.random() * 2.5,
          color: Math.random() < 0.5 ? '#ffe79e' : '#ffffff',
          alpha: 0.9,
          life: 0,
          maxLife: 38 + Math.random() * 22,
          gravity: -0.01,
          shape: 'circle',
          rot: 0,
          vrot: 0
        });
      }

      // 更新与绘制扩散波纹
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i];
        rp.r += (rp.maxRadius - rp.r) * 0.14 + 1.2;
        rp.alpha *= 0.91;
        ctx.save();
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.strokeStyle = rp.color;
        ctx.globalAlpha = Math.max(0, rp.alpha);
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.restore();
        if (rp.alpha < 0.03 || rp.r >= rp.maxRadius) ripples.splice(i, 1);
      }

      // 更新与绘制飞行光球
      for (let i = projectiles.length - 1; i >= 0; i--) {
        const p = projectiles[i];
        const t = Math.min(1, (now - p.startTime) / p.duration);
        const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        const inv = 1 - ease;
        const x = inv * inv * p.startX + 2 * inv * ease * p.ctrlX + ease * ease * p.endX;
        const y = inv * inv * p.startY + 2 * inv * ease * p.ctrlY + ease * ease * p.endY;

        p.trail.push({ x, y });
        if (p.trail.length > 10) p.trail.shift();

        // 拖尾光带
        for (let k = 0; k < p.trail.length; k++) {
          const pt = p.trail[k];
          const ratio = (k + 1) / p.trail.length;
          ctx.save();
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, p.size * ratio * 0.85, 0, Math.PI * 2);
          ctx.fillStyle = p.color;
          ctx.globalAlpha = ratio * 0.55;
          ctx.fill();
          ctx.restore();
        }

        // 核心亮球
        ctx.save();
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 16;
        ctx.beginPath();
        ctx.arc(x, y, p.size, 0, Math.PI * 2);
        ctx.fillStyle = p.coreColor;
        ctx.fill();
        ctx.restore();

        if (t >= 1) {
          projectiles.splice(i, 1);
          if (typeof p.onArrive === 'function') p.onArrive();
        }
      }

      // 更新与绘制粒子
      for (let i = particles.length - 1; i >= 0; i--) {
        const pt = particles[i];
        pt.life++;
        pt.x += pt.vx;
        pt.y += pt.vy;
        pt.vy += pt.gravity;
        pt.vx *= 0.985;
        pt.rot += pt.vrot;
        pt.alpha = Math.max(0, 1 - pt.life / pt.maxLife);

        ctx.save();
        ctx.translate(pt.x, pt.y);
        ctx.rotate(pt.rot);
        ctx.globalAlpha = pt.alpha;
        ctx.fillStyle = pt.color;

        if (pt.shape === 'shard') {
          // 锋利珐琅瓷片多边形
          ctx.beginPath();
          ctx.moveTo(-pt.size, -pt.size * 0.4);
          ctx.lineTo(pt.size * 0.9, -pt.size * 0.7);
          ctx.lineTo(pt.size * 0.5, pt.size * 0.85);
          ctx.lineTo(-pt.size * 0.6, pt.size * 0.5);
          ctx.closePath();
          ctx.fill();
        } else if (pt.shape === 'feather') {
          // 圣翼光羽椭圆
          ctx.beginPath();
          ctx.ellipse(0, 0, pt.size * 1.9, pt.size * 0.55, 0, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.shadowColor = pt.color;
          ctx.shadowBlur = 8;
          ctx.beginPath();
          ctx.arc(0, 0, pt.size, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        if (pt.life >= pt.maxLife) particles.splice(i, 1);
      }

      requestAnimationFrame(loop);
    }

    window.addEventListener('resize', resize);
    resize();
    requestAnimationFrame(loop);

    return { resize, getCenter, spawnBurst, spawnRipple, launchOrb };
  })();

  // ==================== 辅助工具 ====================
  function formatNow() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...defaultState };
      return { ...defaultState, ...JSON.parse(raw) };
    } catch (_) {
      return { ...defaultState };
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
  }

  function addLog(text) {
    state.logs.unshift({ text, time: formatNow() });
    if (state.logs.length > 40) state.logs.pop();
    saveState();
    renderLogs();
  }

  function triggerStageShake(heavy = false) {
    const cls = heavy ? 'shake-heavy' : 'shake-light';
    stageEl.classList.remove('shake-heavy', 'shake-light');
    void stageEl.offsetWidth;
    stageEl.classList.add(cls);
  }

  function triggerCenterPulse(type = 'gold') {
    centerPulseEl.className = 'center-pulse';
    void centerPulseEl.offsetWidth;
    centerPulseEl.classList.add(`pulse-${type}`);
  }

  // ==================== 渲染 UI 状态 ====================
  const heartSlots = [];

  function initHearts() {
    heartsContainer.innerHTML = '';
    const rootStyle = getComputedStyle(document.documentElement);
    const startX = parseFloat(rootStyle.getPropertyValue('--heart-start-x')) || 13.8;
    const stepX = parseFloat(rootStyle.getPropertyValue('--heart-step-x')) || 9.65;

    for (let i = 0; i < MAX_HEARTS; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'heart-slot';
      btn.style.left = `${startX + i * stepX}%`;
      btn.dataset.index = String(i);
      btn.setAttribute('aria-label', `第 ${i + 1} 颗爱心槽`);

      const img = document.createElement('img');
      img.src = './assets/heart_filled.png';
      img.alt = '';
      img.className = 'heart-filled-img';
      img.draggable = false;

      btn.appendChild(img);
      btn.addEventListener('click', () => handleHeartClick(i));
      heartsContainer.appendChild(btn);
      heartSlots.push(btn);
    }
  }

  function renderAll() {
    // 锁定与静音态
    stageEl.classList.toggle('is-locked', state.locked);
    btnSound.classList.toggle('is-muted', !state.soundEnabled);

    // 爱心槽
    heartSlots.forEach((slot, idx) => {
      slot.classList.toggle('is-filled', idx < state.hearts);
      slot.classList.toggle('is-next-hint', !state.locked && idx === state.hearts && state.hearts < MAX_HEARTS);
    });

    // 升级花萼三态：0 无光 / 1~6 蓄能微光 / 7 满槽破框
    if (state.hearts <= 0) {
      btnPromo.dataset.state = 'dormant';
    } else if (state.hearts < MAX_HEARTS) {
      btnPromo.dataset.state = 'charging';
      const ratio = state.hearts / (MAX_HEARTS - 1);
      btnPromo.style.setProperty('--charge-glow', (0.18 + ratio * 0.45).toFixed(2));
      btnPromo.style.setProperty('--charge-speed', `${(3.1 - ratio * 1.3).toFixed(2)}s`);
    } else {
      btnPromo.dataset.state = 'ready';
    }

    // 中部三枚勋章与导轨
    medals.forEach((medal, idx) => {
      medal.classList.toggle('is-lit', idx < state.unlockedStages);
    });
    rails[0].classList.toggle('is-lit', state.unlockedStages >= 1);
    rails[1].classList.toggle('is-lit', state.unlockedStages >= 2);

    // 底部红珐琅心锁完好/报废态
    btnReset.classList.toggle('is-smashed', state.lockSmashed);

    // 设置控件同步
    optUndoHeart.checked = state.allowUndoHeart;
    optResetSec.value = String(state.resetHoldDuration);
    optResetSecLabel.textContent = `${state.resetHoldDuration.toFixed(1)} 秒`;

    renderLogs();
    saveState();
  }

  function renderLogs() {
    if (!state.logs.length) {
      logList.innerHTML = '<li class="log-item"><span>暂无契约记录</span></li>';
      return;
    }
    logList.innerHTML = state.logs
      .map((item) => `<li class="log-item"><span>${item.text}</span><span class="log-time">${item.time}</span></li>`)
      .join('');
  }

  // ==================== 交互逻辑 1：点击爱心槽 ====================
  function handleHeartClick(clickedIndex) {
    SFX.unlock();
    if (state.locked || isAnimating) return;

    // 防误触：点击任何空心槽都严格按顺序点亮“下一个空槽” (+1)
    if (clickedIndex >= state.hearts) {
      if (state.hearts >= MAX_HEARTS) return;

      const targetIdx = state.hearts;
      state.hearts += 1;
      // 只要重新注入生命力，已砸碎的心锁自动重铸复原
      if (state.lockSmashed) state.lockSmashed = false;

      renderAll();

      const slotEl = heartSlots[targetIdx];
      slotEl.classList.remove('just-popped');
      void slotEl.offsetWidth;
      slotEl.classList.add('just-popped');

      const from = FX.getCenter(slotEl);
      const promoCenter = FX.getCenter(btnPromo);

      SFX.heartAdd(targetIdx);
      FX.spawnRipple(from.x, from.y, 'rgba(255, 210, 122, 0.9)', 56);
      FX.spawnBurst(from.x, from.y, {
        count: 14,
        colors: ['#ff8566', '#ffd980', '#fff4d6'],
        speedMin: 1.5,
        speedMax: 4.2,
        sizeMin: 2.5,
        sizeMax: 5.2
      });

      // 5 颗心光微粒沿弧线飞向右侧花萼
      for (let k = 0; k < 5; k++) {
        setTimeout(() => {
          FX.launchOrb(from, promoCenter, {
            color: '#ff966b',
            coreColor: '#fff6d6',
            size: 5,
            duration: 460 + k * 45,
            arcHeight: -55 - k * 12,
            onArrive: k === 4 ? () => {
              btnPromo.classList.remove('pulse-hit');
              void btnPromo.offsetWidth;
              btnPromo.classList.add('pulse-hit');
              FX.spawnBurst(promoCenter.x, promoCenter.y, {
                count: state.hearts === MAX_HEARTS ? 28 : 12,
                colors: ['#ffe89e', '#ffbe4f', '#ffffff'],
                speedMin: 2,
                speedMax: state.hearts === MAX_HEARTS ? 6.5 : 4.0
              });
              if (state.hearts === MAX_HEARTS) {
                SFX.promoReady();
                FX.spawnRipple(promoCenter.x, promoCenter.y, 'rgba(255, 228, 130, 0.95)', 115);
              }
            } : null
          });
        }, k * 45);
      }

      addLog(`点亮第 ${state.hearts} / ${MAX_HEARTS} 颗生命爱心`);
      return;
    }

    // 双击最后一颗已点亮爱心：撤回 -1（可在设置中关闭）
    if (state.allowUndoHeart && clickedIndex === state.hearts - 1) {
      const now = Date.now();
      if (now - lastHeartTapTime < 360) {
        lastHeartTapTime = 0;
        state.hearts = Math.max(0, state.hearts - 1);
        SFX.heartUndo();
        renderAll();
        addLog(`撤回 1 颗爱心（当前 ${state.hearts} / ${MAX_HEARTS}）`);
      } else {
        lastHeartTapTime = now;
      }
    }
  }

  // ==================== 交互逻辑 2：点击顶部升级徽章 ====================
  btnPromo.addEventListener('click', () => {
    SFX.unlock();
    if (state.locked || isAnimating) return;

    // 未满 7 颗心：拒绝轻晃 + 闪烁提示空槽
    if (state.hearts < MAX_HEARTS) {
      SFX.stoneThud();
      btnPromo.classList.remove('shake-deny');
      void btnPromo.offsetWidth;
      btnPromo.classList.add('shake-deny');

      heartSlots.forEach((slot, idx) => {
        if (idx >= state.hearts) {
          slot.classList.remove('flash-warn');
          void slot.offsetWidth;
          slot.classList.add('flash-warn');
        }
      });
      return;
    }

    // 7/7 满槽晋升全屏大动效！
    isAnimating = true;
    SFX.promoAscend();
    const promoCenter = FX.getCenter(btnPromo);

    // 阶段 1：7 颗红心依次化作流光汇入花萼
    heartSlots.forEach((slot, idx) => {
      const pos = FX.getCenter(slot);
      setTimeout(() => {
        slot.classList.remove('is-filled');
        FX.launchOrb(pos, promoCenter, {
          color: '#ff7052',
          coreColor: '#ffe9a8',
          size: 7,
          duration: 420,
          arcHeight: -42
        });
      }, idx * 70);
    });

    // 阶段 2：星核升空化作圣光流星，砸向下一枚未点亮勋章（或已满 3 阶时触发圆满巡礼）
    setTimeout(() => {
      state.hearts = 0;
      const nextStageIdx = state.unlockedStages < MAX_STAGES ? state.unlockedStages : MAX_STAGES - 1;
      const targetMedal = medals[nextStageIdx];
      const targetPos = FX.getCenter(targetMedal);

      FX.spawnBurst(promoCenter.x, promoCenter.y, {
        count: 34,
        colors: ['#ffffff', '#ffe794', '#ffbe45'],
        speedMin: 2.5,
        speedMax: 8
      });

      FX.launchOrb(promoCenter, targetPos, {
        color: '#ffd466',
        coreColor: '#ffffff',
        size: 11,
        duration: 620,
        arcHeight: -95,
        onArrive: () => {
          const wasNewUnlock = state.unlockedStages < MAX_STAGES;
          if (wasNewUnlock) {
            state.unlockedStages += 1;
          }
          renderAll();

          SFX.medalUnlock();
          triggerStageShake(false);
          triggerCenterPulse('gold');

          targetMedal.classList.remove('unlock-burst');
          void targetMedal.offsetWidth;
          targetMedal.classList.add('unlock-burst');

          // 石壳崩散 + 圣光炸裂粒子
          const stagePalette = [
            ['#ff9838', '#ffd875', '#8c857d'],
            ['#6cd8ff', '#d6f5ff', '#8c857d'],
            ['#68f0b0', '#dfffe8', '#8c857d']
          ][state.unlockedStages - 1];

          FX.spawnRipple(targetPos.x, targetPos.y, 'rgba(255, 224, 130, 0.95)', 140);
          FX.spawnBurst(targetPos.x, targetPos.y, {
            count: 38,
            colors: stagePalette,
            speedMin: 2.4,
            speedMax: 8.5,
            sizeMin: 3,
            sizeMax: 7.5,
            shape: 'shard'
          });

          const stageNames = ['古钥匙', '船舵罗盘', '圣翼通道'];
          addLog(
            wasNewUnlock
              ? `星核晋升成功：点亮【${stageNames[state.unlockedStages - 1]}】勋章`
              : '满槽圣光圆满巡礼（全三阶勋章共鸣）'
          );

          setTimeout(() => { isAnimating = false; }, 450);
        }
      });
    }, 620);
  });

  // ==================== 交互逻辑 3：点击中部三枚勋章 ====================
  medals.forEach((medal, idx) => {
    const stageNum = idx + 1;
    medal.addEventListener('click', () => {
      SFX.unlock();
      if (state.locked || isAnimating) return;
      const pos = FX.getCenter(medal);

      // 未点亮灰色勋章：沉重石震 + 灰尘颗粒
      if (stageNum > state.unlockedStages) {
        SFX.stoneThud();
        medal.classList.remove('stone-thud');
        void medal.offsetWidth;
        medal.classList.add('stone-thud');
        FX.spawnBurst(pos.x, pos.y, {
          count: 10,
          colors: ['#7d7974', '#5c5854', '#9e9992'],
          speedMin: 1,
          speedMax: 3,
          sizeMin: 2,
          sizeMax: 4.5,
          gravity: 0.14
        });
        return;
      }

      // 已点亮勋章：专属大动效
      SFX.medalAction(stageNum);
      if (stageNum === 1) {
        medal.classList.remove('action-key');
        void medal.offsetWidth;
        medal.classList.add('action-key');
        FX.spawnRipple(pos.x, pos.y, 'rgba(255, 146, 52, 0.95)', 125);
        FX.spawnBurst(pos.x, pos.y, {
          count: 24,
          colors: ['#ff8826', '#ffd26b', '#fff0c4'],
          speedMin: 2,
          speedMax: 6.2
        });
      } else if (stageNum === 2) {
        medal.classList.remove('action-compass');
        void medal.offsetWidth;
        medal.classList.add('action-compass');
        triggerCenterPulse('cyan');
        FX.spawnRipple(pos.x, pos.y, 'rgba(108, 218, 255, 0.95)', 155);
        FX.spawnBurst(pos.x, pos.y, {
          count: 26,
          colors: ['#70dcff', '#c9f3ff', '#ffffff'],
          speedMin: 1.8,
          speedMax: 5.8
        });
      } else {
        medal.classList.remove('action-wings');
        void medal.offsetWidth;
        medal.classList.add('action-wings');
        FX.spawnRipple(pos.x, pos.y, 'rgba(98, 242, 174, 0.95)', 145);
        FX.spawnBurst(pos.x, pos.y, {
          count: 20,
          colors: ['#7ef7be', '#d8ffea', '#ffeaa0'],
          speedMin: 1.4,
          speedMax: 5.2,
          sizeMin: 3.5,
          sizeMax: 6.5,
          gravity: -0.02,
          shape: 'feather'
        });
      }
    });
  });

  // ==================== 交互逻辑 4：长按战锤砸红珐琅心锁（全部清零） ====================
  let holdRaf = null;
  let holdStartTime = 0;
  let isHoldingReset = false;

  function cancelResetHold() {
    if (!isHoldingReset) return;
    isHoldingReset = false;
    if (holdRaf) cancelAnimationFrame(holdRaf);
    holdRaf = null;
    SFX.stopHold();
    btnReset.classList.remove('is-holding');
    resetProgressArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    warhammerWrap.style.transform = '';
  }

  function executeFullReset() {
    isHoldingReset = false;
    isAnimating = true;
    SFX.stopHold();
    btnReset.classList.remove('is-holding');
    resetProgressArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE);

    // 战锤轰然斜挥砸下！
    warhammerWrap.style.transform = '';
    btnReset.classList.add('hammer-slam');

    setTimeout(() => {
      SFX.hammerSmash();
      triggerStageShake(true);
      triggerCenterPulse('crimson');

      // 全部归零：爱心归 0 + 三枚勋章全部重置为未点亮 + 心锁切为报废态
      state.hearts = 0;
      state.unlockedStages = 0;
      state.lockSmashed = true;
      renderAll();

      // 撞击点迸射亮红珐琅碎瓷片与暗灰生铁火星
      const lockPos = FX.getCenter(btnReset);
      FX.spawnRipple(lockPos.x, lockPos.y, 'rgba(224, 48, 34, 0.95)', 160);
      FX.spawnBurst(lockPos.x + 8, lockPos.y - 6, {
        count: 34,
        colors: ['#d9231a', '#ff473a', '#a11610', '#4a4a4d', '#ffd280'],
        speedMin: 3.2,
        speedMax: 10.5,
        sizeMin: 3.5,
        sizeMax: 8.5,
        gravity: 0.24,
        shape: 'shard'
      });

      // 中部三枚勋章同时飘散灰色石化余烬
      medals.forEach((m) => {
        const mp = FX.getCenter(m);
        FX.spawnBurst(mp.x, mp.y, {
          count: 14,
          colors: ['#736e69', '#4a4744', '#b84836'],
          speedMin: 1.2,
          speedMax: 4.0,
          gravity: 0.1
        });
      });

      addLog('圣骑士战锤碎锁：爱心与全部阶段勋章已彻底清零');

      setTimeout(() => {
        btnReset.classList.remove('hammer-slam');
        isAnimating = false;
      }, 420);
    }, 115);
  }

  function startResetHold(e) {
    SFX.unlock();
    if (state.locked || isAnimating) return;
    if (e.button !== undefined && e.button !== 0) return;

    // 若已经处于全归零且锁已碎裂状态，点击只轻震提示
    if (state.hearts === 0 && state.unlockedStages === 0 && state.lockSmashed) {
      SFX.stoneThud();
      triggerStageShake(false);
      return;
    }

    isHoldingReset = true;
    holdStartTime = performance.now();
    btnReset.classList.add('is-holding');
    SFX.startHold();

    const durationMs = state.resetHoldDuration * 1000;

    function tick(now) {
      if (!isHoldingReset) return;
      const progress = Math.min(1, (now - holdStartTime) / durationMs);

      // 顺时针填充暗红刻度进度弧
      resetProgressArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - progress));

      // 战锤随蓄力进度向右上高高扬起
      const liftDeg = 12 + progress * 38;
      const shiftX = 4 + progress * 10;
      const shiftY = -4 - progress * 12;
      warhammerWrap.style.transform = `rotate(${liftDeg.toFixed(1)}deg) translate(${shiftX.toFixed(1)}%, ${shiftY.toFixed(1)}%)`;

      if (progress >= 1) {
        executeFullReset();
        return;
      }
      holdRaf = requestAnimationFrame(tick);
    }

    holdRaf = requestAnimationFrame(tick);
  }

  btnReset.addEventListener('pointerdown', startResetHold);
  btnReset.addEventListener('pointerup', cancelResetHold);
  btnReset.addEventListener('pointerleave', cancelResetHold);
  btnReset.addEventListener('pointercancel', cancelResetHold);

  // ==================== 交互逻辑 5：四角系统按钮 ====================
  btnSound.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    renderAll();
    if (state.soundEnabled) {
      SFX.unlock();
      SFX.cornerClick(620);
      btnSound.classList.remove('wave-burst');
      void btnSound.offsetWidth;
      btnSound.classList.add('wave-burst');
    }
  });

  btnLock.addEventListener('click', () => {
    SFX.unlock();
    state.locked = !state.locked;
    SFX.cornerClick(state.locked ? 310 : 540);
    renderAll();
    const pos = FX.getCenter(btnLock);
    FX.spawnRipple(pos.x, pos.y, 'rgba(255, 224, 145, 0.9)', 85);
    addLog(state.locked ? '已锁定圣殿界面（防误触）' : '已解除界面锁定');
  });

  btnSettings.addEventListener('click', () => {
    SFX.unlock();
    SFX.cornerClick(460);
    btnSettings.classList.add('gear-spin');
    setTimeout(() => {
      btnSettings.classList.remove('gear-spin');
      modalSettings.hidden = false;
    }, 240);
  });

  btnLog.addEventListener('click', () => {
    SFX.unlock();
    SFX.cornerClick(520);
    btnLog.classList.remove('scroll-pop');
    void btnLog.offsetWidth;
    btnLog.classList.add('scroll-pop');
    const pos = FX.getCenter(btnLog);
    FX.spawnBurst(pos.x, pos.y, {
      count: 12,
      colors: ['#ffe8a6', '#d8b467'],
      speedMin: 1,
      speedMax: 3.4,
      gravity: -0.02
    });
    renderLogs();
    setTimeout(() => { modalLog.hidden = false; }, 180);
  });

  // ==================== 弹窗与设置事件 ====================
  document.querySelectorAll('[data-close]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-close');
      document.getElementById(id).hidden = true;
    });
  });

  optUndoHeart.addEventListener('change', () => {
    state.allowUndoHeart = optUndoHeart.checked;
    saveState();
  });

  optResetSec.addEventListener('input', () => {
    state.resetHoldDuration = parseFloat(optResetSec.value);
    optResetSecLabel.textContent = `${state.resetHoldDuration.toFixed(1)} 秒`;
    saveState();
  });

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.getAttribute('data-preset');
      if (preset === 'empty') {
        state.hearts = 0;
        state.unlockedStages = 0;
        state.lockSmashed = false;
      } else if (preset === 'mid') {
        state.hearts = 5;
        state.unlockedStages = 1;
        state.lockSmashed = false;
      } else if (preset === 'ready') {
        state.hearts = 7;
        state.unlockedStages = 1;
        state.lockSmashed = false;
      } else if (preset === 'all') {
        state.hearts = 7;
        state.unlockedStages = 3;
        state.lockSmashed = false;
      }
      renderAll();
      modalSettings.hidden = true;
      SFX.cornerClick(600);
    });
  });

  btnClearLogs.addEventListener('click', () => {
    state.logs = [];
    saveState();
    renderLogs();
    SFX.cornerClick(380);
  });

  // ==================== 注册 Service Worker ====================
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  // ==================== 初始化 ====================
  initHearts();
  renderAll();
})();