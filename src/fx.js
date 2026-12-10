import { POOL_SPLASH_TIMES } from './audio.js';

// Effects share the artwork's 4:3 coordinate system, even while the camera moves.
const W = 1000;
const H = 750;
const POOL = H * .94;
const TAU = 2 * Math.PI;
export const MEDAL_COLORS = ['#e6a34a', '#6fbef2', '#4ec8a4'];
const random = (min, max) => min + Math.random() * (max - min);
const burst = (count, make) => Array.from({ length: count }, (_, i) => make(i));

export function createFx(canvas, world) {
  const ctx = canvas.getContext('2d');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let effects = [];
  let frame = 0;
  let frozenAt = null;

  function resize() {
    const ratio = Math.min(devicePixelRatio, 2);
    canvas.width = Math.round(world.clientWidth * ratio);
    canvas.height = Math.round(world.clientHeight * ratio);
    ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
  }
  function getPoint(element, x = .5, y = .5) {
    const bounds = world.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return { x: (rect.left + rect.width * x - bounds.left) * W / bounds.width,
      y: (rect.top + rect.height * y - bounds.top) * H / bounds.height };
  }
  function draw(now) {
    frame = 0;
    ctx.clearRect(0, 0, W, H);
    effects = effects.filter(({ start, ms, paint }) => {
      const t = Math.max(0, (now - start) / ms);
      if (t >= 1) return false;
      ctx.save();
      paint(t);
      ctx.restore();
      return true;
    });
    if (effects.length) frame = requestAnimationFrame(draw);
  }
  function effect(ms, paint, medalAction = false) {
    if (!ctx || motion.matches) return;
    effects.push({ start: performance.now(), ms, paint, medalAction });
    if (!frame && frozenAt === null) frame = requestAnimationFrame(draw);
  }
  function freeze(on) {
    if (on) {
      frozenAt = performance.now();
      cancelAnimationFrame(frame);
      frame = 0;
    } else if (frozenAt !== null) {
      const elapsed = performance.now() - frozenAt;
      effects.forEach(item => { item.start += elapsed; });
      frozenAt = null;
      if (effects.length) frame = requestAnimationFrame(draw);
    }
  }
  if (ctx) {
    new ResizeObserver(resize).observe(world);
    motion.addEventListener('change', () => {
      if (motion.matches) { effects = []; ctx.clearRect(0, 0, W, H); }
    });
    resize();
  }

  function ellipse(x, y, rx, ry, color, width = 1) {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, TAU);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  function ring({ x, y }, from, to, color, ms, { alpha = .65, medalAction = false } = {}) {
    effect(ms, t => {
      const r = to + (from - to) * (1 - t) ** 2;
      const band = ctx.createRadialGradient(x, y, r * .72, x, y, r);
      band.addColorStop(0, 'transparent');
      band.addColorStop(.88, color);
      band.addColorStop(1, 'transparent');
      ctx.globalAlpha = alpha * (1 - t);
      ctx.fillStyle = band;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
      ellipse(x, y, r, r, color, 1.6);
    }, medalAction);
  }
  function spawnHeatwave(point, furnace = false) {
    ring(point, 12, furnace ? 592 : 96, furnace ? '#ffab36' : '#950f2b', furnace ? 1000 : 490,
      { medalAction: furnace });
  }
  function clearMedalAction() {
    effects = effects.filter(effect => !effect.medalAction);
  }
  function undoMotes({ x, y }, count, ms, radius, colors) {
    const motes = burst(count, i => ({
      angle: random(0, TAU), radius: random(radius * .35, radius), drift: random(9, 26),
      rise: random(22, 55), size: random(.75, 2.2), color: colors[i % colors.length]
    }));
    effect(ms, t => {
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = .74 * (1 - t) ** 1.45;
      for (const p of motes) {
        const r = p.radius + p.drift * t;
        const px = x + Math.cos(p.angle) * r + Math.sin(p.angle + 4 * t) * 6 * t;
        const py = y + Math.sin(p.angle) * r * .75 - p.rise * t;
        ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(px, py, p.size * (1 - t * .46), 0, TAU); ctx.fill();
      }
    });
  }
  function spawnHeartUndo(point, star) {
    ring(point, 56, 8, '#db514f', 360);
    ring(point, 51, 8, '#ffcd85', 360, { alpha: .28 });
    undoMotes(point, 14, 680, 19, ['#ed6760', '#f5ac83', '#ffd28e']);
    if (star) ring(star, 86, 24, '#f3c776', 360, { alpha: .40 });
    disturbCaustics(320, .38);
  }
  function spawnMedalUndo(point, index) {
    const color = MEDAL_COLORS[index];
    ring(point, 92, 33, color, 420);
    undoMotes(point, 22, 610, 61, [color, '#fff0cd', color]);
  }
  function spawnReturnStream(from, to, color, ms = 320) {
    const control = { x: from.x + (to.x - from.x) * .18 + 75, y: to.y - 76 };
    const at = t => ({
      x: (1 - t) ** 2 * from.x + 2 * (1 - t) * t * control.x + t * t * to.x,
      y: (1 - t) ** 2 * from.y + 2 * (1 - t) * t * control.y + t * t * to.y
    });
    effect(ms, t => {
      const head = Math.min(1, t * 1.55), tail = Math.max(0, (t - .21) / .79);
      const start = at(tail), end = at(head);
      const light = ctx.createLinearGradient(start.x, start.y, end.x, end.y);
      light.addColorStop(0, 'transparent');
      light.addColorStop(.49, color);
      light.addColorStop(1, '#fff4d9');
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      for (let i = 1; i <= 16; i++) {
        const p = at(tail + (head - tail) * i / 16);
        ctx.lineTo(p.x, p.y);
      }
      ctx.lineCap = 'round';
      ctx.strokeStyle = light;
      ctx.shadowColor = color; ctx.shadowBlur = 10;
      ctx.globalAlpha = Math.min(1, t * 12, (1 - t) * 4);
      ctx.lineWidth = 2.5;
      ctx.stroke();
    });
  }
  function spawnDust() {
    const dust = burst(36, () => ({ x: random(90, 910), y: random(30, 68), v: random(12, 60), size: random(.65, 2) }));
    effect(950, t => {
      ctx.fillStyle = '#f2e4c9';
      ctx.globalAlpha = .82 * (1 - t);
      for (const p of dust) ctx.fillRect(p.x + 4 * Math.sin(t * 5 + p.x), p.y + p.v * t + 75 * t * t, p.size, p.size);
    });
  }
  function disturbCaustics(ms = 500, strength = .7) {
    effect(ms, t => {
      ctx.translate(655, 585);
      ctx.rotate(-.45);
      ctx.scale(1, .72);
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = strength * Math.sin(Math.PI * t);
      for (let i = 0; i < 22; i++) {
        const x = Math.sin(i * 7.6 + t * 13) * (62 + i * 2);
        const y = Math.cos(i * 3.9 + t * 9) * 85;
        ctx.beginPath();
        ctx.moveTo(x - 28, y + 13);
        ctx.bezierCurveTo(x + 12, y - 18, x - 5, y + 24, x + 37, y - 15);
        ctx.strokeStyle = '#ffe8a4';
        ctx.lineWidth = .8 + Math.sin(t * 21 + i) ** 2 * 1.8;
        ctx.stroke();
      }
    });
  }
  function spawnTraySurge(from, to, ms = 400) {
    effect(ms, t => {
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      ctx.translate(x, y);
      ctx.rotate(Math.atan2(to.y - from.y, to.x - from.x));
      const tail = Math.min(180, Math.max(1, Math.hypot(to.x - from.x, to.y - from.y) * t));
      const g = ctx.createLinearGradient(-tail, 0, 0, 0);
      g.addColorStop(0, 'transparent'); g.addColorStop(.7, '#ffb134'); g.addColorStop(1, '#ffffe8');
      ctx.fillStyle = g;
      ctx.shadowColor = '#ff991c'; ctx.shadowBlur = 13;
      ctx.beginPath(); ctx.moveTo(-tail, 0); ctx.lineTo(-4, -4); ctx.lineTo(4, 0); ctx.lineTo(-4, 4); ctx.fill();
    });
  }
  function spawnFlare({ x, y }) {
    effect(1120, t => {
      ctx.globalAlpha = (1 - t) ** 2;
      const wash = ctx.createRadialGradient(x, y, 2, x, y, 540);
      wash.addColorStop(0, '#fffccf'); wash.addColorStop(.2, '#ffd37699'); wash.addColorStop(1, 'transparent');
      ctx.fillStyle = wash; ctx.fillRect(0, 0, W, H);
      const g = ctx.createLinearGradient(x - 10, 0, x + 10, 0);
      g.addColorStop(0, 'transparent'); g.addColorStop(.49, '#fffbd6'); g.addColorStop(.51, 'white'); g.addColorStop(1, 'transparent');
      ctx.fillStyle = g; ctx.fillRect(x - 10, 0, 20, H);
      ctx.fillStyle = '#fff'; ctx.fillRect(x - .85, 0, 1.7, H);
    });
  }
  function spawnSparks({ x, y }, count) {
    const sparks = burst(count, () => ({ vx: random(-64, 64), vy: random(-150, -42) }));
    effect(610, t => {
      ctx.globalAlpha = 1 - t;
      ctx.strokeStyle = '#ffe9a0'; ctx.shadowColor = '#ff7813'; ctx.shadowBlur = 4;
      for (const { vx, vy } of sparks) {
        const px = x + vx * t, py = y + vy * t + 160 * t * t;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px - vx * .034, py - (vy + 320 * t) * .034); ctx.stroke();
      }
    });
  }
  function spawnSonarChart({ x, y }, focused) {
    effect(focused ? 920 : 1500, t => {
      const r = 6 + 980 * t;
      ctx.globalAlpha = Math.min(1, (1 - t) * 3);
      ellipse(x, y, r, r, '#7bceff', 2);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.arc(x, y, Math.max(0, r - 200), 0, TAU, true);
      ctx.clip('evenodd');
      ctx.translate(x, y);
      ctx.strokeStyle = '#c1e4ff99';
      for (let i = 1; i < 13; i++) ellipse(0, 0, i * 76, i * 76, '#bcdfff9c', .8);
      for (let i = 0; i < 48; i++) {
        ctx.rotate(TAU / 48);
        ctx.beginPath(); ctx.moveTo(70, 0); ctx.lineTo(920, 0); ctx.stroke();
        for (let j = 1; j < 10; j++) {
          const k = j * 76;
          ctx.beginPath(); ctx.moveTo(k, 0); ctx.lineTo(k + 59, 41); ctx.stroke();
          ctx.fillStyle = '#e3f4ff'; ctx.fillRect(k - 1.4, -1.4, 2.8, 2.8);
        }
      }
    }, true);
  }
  function spawnCourtyardWind({ x, y }, focused) {
    const feathers = burst(46, () => ({ x: random(-600, 1020), y: random(25, 730), len: random(22, 85), speed: random(650, 1100) }));
    effect(focused ? 950 : 1600, t => {
      ctx.globalAlpha = Math.sin(Math.PI * t);
      const ink = ctx.createRadialGradient(x, y, 1, x, y, 12 + t * 570);
      ink.addColorStop(0, '#082c2777'); ink.addColorStop(.72, '#14866977'); ink.addColorStop(1, 'transparent');
      ctx.fillStyle = ink; ctx.fillRect(0, 0, W, H);
      for (const [i, p] of feathers.entries()) {
        const px = p.x + p.speed * t, py = p.y - 220 * t + 12 * Math.sin(t * 5 + i);
        ctx.fillStyle = i % 3 ? '#b2fce6' : '#ffe3a5';
        ctx.beginPath(); ctx.moveTo(px, py);
        ctx.quadraticCurveTo(px - p.len * .45, py + 15, px - p.len, py + 22);
        ctx.quadraticCurveTo(px - p.len * .4, py + 7, px, py); ctx.fill();
      }
      for (let i = 0; i < 9; i++) ellipse((t * 520 + i * 134) % W, POOL + i % 4 * 4, 15 + t * 100, 1 + t * 5, '#b6ead4b0');
    }, true);
  }
  function spawnDrainFilament(from, to) {
    const bow = random(-65, 65);
    effect(340, t => {
      ctx.strokeStyle = '#9a0928'; ctx.lineWidth = 1.2; ctx.globalAlpha = Math.sin(Math.PI * t);
      ctx.beginPath();
      for (let i = 0; i <= 14; i++) {
        const k = Math.max(0, t - .38 + i / 14 * .38);
        const x = from.x + (to.x - from.x) * k + bow * Math.sin(Math.PI * k);
        const y = from.y + (to.y - from.y) * k ** 1.35;
        if (!i) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
  }
  function spawnGlassShardsWithSplash({ x, y }, impactPause = 0) {
    const gravity = 790;
    const shards = burst(36, i => {
      const vx = random(-225, 225), size = random(2, 6);
      // Anchor the seven audible impacts to real shard trajectories.
      const flight = i < POOL_SPLASH_TIMES.length ? POOL_SPLASH_TIMES[i] - impactPause : 0;
      const vy = flight ? (POOL - y) / flight - gravity * flight / 2 : random(-235, 15);
      const hit = flight || (-vy + Math.sqrt(vy * vy + 2 * gravity * (POOL - y))) / gravity;
      return { vx, vy, hit, size, spin: random(-9, 9), color: ['#690e20', '#a02232', '#410c1a'][i % 3] };
    });
    effect(1930, t => {
      const seconds = t * 1.93;
      for (const p of shards) {
        const since = seconds - p.hit;
        if (since >= .75) continue;
        ctx.save();
        if (since < 0) {
          ctx.translate(x + p.vx * seconds, y + p.vy * seconds + .5 * gravity * seconds ** 2);
          ctx.rotate(seconds * p.spin);
          ctx.fillStyle = p.color; ctx.strokeStyle = '#ee8994'; ctx.lineWidth = .65;
          ctx.beginPath(); ctx.moveTo(-p.size, -p.size); ctx.lineTo(p.size * 1.6, 0);
          ctx.lineTo(-p.size * .6, p.size * .6); ctx.closePath(); ctx.fill(); ctx.stroke();
        } else {
          const px = x + p.vx * p.hit;
          ctx.globalAlpha = 1 - since / .75;
          ellipse(px, POOL, 1 + since * 43, .6 + since * 6, '#f3f3da');
          ctx.fillStyle = '#fffdf0';
          for (let i = -2; i <= 2; i++) {
            const dy = -(68 - Math.abs(i) * 8 + p.size * 4) * since + 230 * since * since;
            if (dy < 0) ctx.fillRect(px + i * since * 34, POOL + dy, 1.6, 2.3);
          }
        }
        ctx.restore();
      }
    });
  }
  function spawnHeartAsh({ x, y }) {
    const ash = burst(16, () => ({ x: random(-19, 19), rise: random(24, 78), size: random(.8, 2.6) }));
    effect(960, t => {
      ctx.globalAlpha = 1 - t;
      for (const [i, p] of ash.entries()) {
        const px = x + p.x * (1 + t) + 5 * Math.sin(t * 8 + i), py = y - t * p.rise;
        ctx.fillStyle = '#302926'; ctx.fillRect(px, py, p.size, p.size);
        if (i % 4 === 0) {
          const r = 1 + t * 16, g = ctx.createRadialGradient(px, py, 0, px, py, r);
          g.addColorStop(0, '#44343577'); g.addColorStop(1, 'transparent');
          ctx.fillStyle = g; ctx.fillRect(px - r, py - r, 2 * r, 2 * r);
        }
      }
    });
  }
  return { getPoint, freeze, spawnHeatwave, spawnDust, disturbCaustics, spawnTraySurge, spawnFlare,
    spawnSparks, spawnSonarChart, spawnCourtyardWind, spawnDrainFilament, spawnGlassShardsWithSplash,
    spawnHeartAsh, spawnHeartUndo, spawnMedalUndo, spawnReturnStream, clearMedalAction,
    spawnShockwave: point => ring(point, 12, 992, '#f3e8d6', 750) };
}
