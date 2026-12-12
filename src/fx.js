import { MEDAL_ECHO_DELAY } from './audio.js';

// Effects share the artwork's 4:3 coordinate system, even while the camera moves.
const W = 1000;
const H = 750;
const TAU = 2 * Math.PI;
export const MEDAL_COLORS = ['#e6a34a', '#6fbef2', '#4ec8a4'];
const random = (min, max) => min + Math.random() * (max - min);
const burst = (count, make) => Array.from({ length: count }, (_, i) => make(i));

export function createFx(canvas, scene, pool) {
  const ctx = canvas.getContext('2d');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let effects = [];
  let frame = 0;
  let view;
  let poolY;

  function resize() {
    const ratio = Math.min(devicePixelRatio, 2);
    const scaleX = scene.clientWidth / W;
    const scaleY = scene.clientHeight / H;
    const left = scene.offsetLeft;
    const top = scene.offsetTop;
    canvas.width = Math.round(canvas.clientWidth * ratio);
    canvas.height = Math.round(canvas.clientHeight * ratio);
    ctx.setTransform(scaleX * ratio, 0, 0, scaleY * ratio, left * ratio, top * ratio);
    view = {
      x: -left / scaleX,
      y: -top / scaleY,
      width: canvas.width / (scaleX * ratio),
      height: canvas.height / (scaleY * ratio)
    };
    poolY = (pool.offsetTop + pool.offsetHeight * .27 - top) / scaleY;
  }
  function getPoint(element, x = .5, y = .5) {
    const bounds = scene.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return { x: (rect.left + rect.width * x - bounds.left) * W / bounds.width,
      y: (rect.top + rect.height * y - bounds.top) * H / bounds.height };
  }
  function draw(now) {
    frame = 0;
    ctx.clearRect(view.x, view.y, view.width, view.height);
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
    if (!frame) frame = requestAnimationFrame(draw);
  }
  if (ctx) {
    const observer = new ResizeObserver(resize);
    observer.observe(scene);
    observer.observe(canvas);
    motion.addEventListener('change', () => {
      if (!motion.matches) return;
      effects = [];
      cancelAnimationFrame(frame);
      frame = 0;
      ctx.clearRect(view.x, view.y, view.width, view.height);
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
  function ring({ x, y }, from, to, color, ms, { alpha = .65, delay = 0, medalAction = false } = {}) {
    const duration = ms + delay;
    effect(duration, progress => {
      const t = (progress * duration - delay) / ms;
      if (t < 0) return;
      const r = to + (from - to) * (1 - t) ** 2;
      const band = ctx.createRadialGradient(x, y, r * .72, x, y, r);
      band.addColorStop(0, 'transparent');
      band.addColorStop(.88, color);
      band.addColorStop(1, 'transparent');
      ctx.globalAlpha = alpha * (1 - t) * (delay ? Math.min(1, t * ms / 90) : 1);
      ctx.fillStyle = band;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
      ellipse(x, y, r, r, color, 1.6);
    }, medalAction);
  }
  function sparkle(x, y, size, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y - size);
    ctx.lineTo(x + size * .17, y - size * .18);
    ctx.lineTo(x + size * .68, y);
    ctx.lineTo(x + size * .17, y + size * .18);
    ctx.lineTo(x, y + size);
    ctx.lineTo(x - size * .17, y + size * .18);
    ctx.lineTo(x - size * .68, y);
    ctx.lineTo(x - size * .17, y - size * .18);
    ctx.fill();
    ctx.fillStyle = '#fffcef';
    ctx.fillRect(x - size * .09, y - size * .23, size * .18, size * .46);
  }
  function spawnHeartForge(point) {
    const { x, y } = point;
    const sparks = burst(10, i => {
      const angle = (i + random(-.3, .3)) * TAU / 10;
      const dx = Math.cos(angle), dy = Math.sin(angle), speed = random(95, 180);
      return { x: x + 22 * dx, y: y + 22 * dy, vx: speed * dx, vy: speed * dy, width: random(.8, 1.7) };
    });
    ring(point, 16, 68, '#b8322b', 340, { alpha: .48 });
    effect(190, t => {
      const r = 48 - 26 * (1 - t) ** 2;
      ctx.globalAlpha = (1 - t) ** 2;
      ellipse(x, y, r, r, '#a92725', 5);
      ellipse(x, y, r, r, '#ffcc76', 1.7);
    });
    effect(430, t => {
      const seconds = t * .43, tail = Math.max(0, seconds - .032), gravity = 340;
      ctx.lineCap = 'round';
      ctx.globalAlpha = (1 - t) ** 1.4;
      ctx.shadowColor = '#f46723';
      ctx.shadowBlur = 4;
      ctx.strokeStyle = t < .24 ? '#fff3cb' : t < .60 ? '#ffad49' : '#c04428';
      for (const p of sparks) {
        ctx.beginPath();
        ctx.moveTo(p.x + p.vx * tail, p.y + p.vy * tail + .5 * gravity * tail ** 2);
        ctx.lineTo(p.x + p.vx * seconds, p.y + p.vy * seconds + .5 * gravity * seconds ** 2);
        ctx.lineWidth = p.width;
        ctx.stroke();
      }
    });
    disturbCaustics(340, .38, { x, y: poolY + 14, angle: -.055, height: .12 });
  }
  function spawnMedalSparkles({ x, y }, color, focused = false) {
    const ms = focused ? 900 : 1280;
    const waves = [
      { start: 0, end: focused ? 420 : 550, strength: 1, stars: [[-71, -38, 11], [49, -64, 13], [27, 75, 9]] },
      { start: focused ? 340 : 460, end: ms, strength: .72, stars: [[-59, 63, 9], [-21, -81, 10], [79, 23, 8]] }
    ];
    effect(ms, t => {
      for (const { start, end, strength, stars } of waves) {
        const age = (t * ms - start) / (end - start);
        if (age < 0 || age >= 1) continue;
        for (const [i, [dx, dy, size]] of stars.entries()) {
          const flash = Math.min(1, age / (.105 + i * .087), (1 - age) / (.78 - i * .087));
          ctx.globalAlpha = strength * flash;
          sparkle(x + dx * (1 + age * .08), y + dy * (1 + age * .08), size * (.45 + flash * .55), color);
        }
      }
    }, true);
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
    const dx = to.x - from.x;
    const control = {
      x: Math.max(24, Math.min(W - 24, from.x + dx * .28 + Math.sign(dx) * 64)),
      y: from.y + (to.y - from.y) * .72
    };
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
  function disturbCaustics(ms = 500, strength = .7, { x = 655, y = 585, angle = -.45, height = .72 } = {}) {
    effect(ms, t => {
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.scale(1, height);
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = strength * Math.sin(Math.PI * t);
      for (let i = 0; i < 22; i++) {
        const dx = Math.sin(i * 7.6 + t * 13) * (62 + i * 2);
        const dy = Math.cos(i * 3.9 + t * 9) * 85;
        ctx.beginPath();
        ctx.moveTo(dx - 28, dy + 13);
        ctx.bezierCurveTo(dx + 12, dy - 18, dx - 5, dy + 24, dx + 37, dy - 15);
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
    const stars = burst(8, i => ({ angle: i * TAU / 8 + .18, reach: i % 2 ? 95 : 128, size: i % 2 ? 11 : 17 }));
    effect(1120, t => {
      ctx.globalAlpha = (1 - t) ** 2;
      const wash = ctx.createRadialGradient(x, y, 2, x, y, 540);
      wash.addColorStop(0, '#fffccf'); wash.addColorStop(.2, '#ffd37699'); wash.addColorStop(1, 'transparent');
      ctx.fillStyle = wash; ctx.fillRect(view.x, view.y, view.width, view.height);
      const g = ctx.createLinearGradient(x - 10, 0, x + 10, 0);
      g.addColorStop(0, 'transparent'); g.addColorStop(.49, '#fffbd6'); g.addColorStop(.51, 'white'); g.addColorStop(1, 'transparent');
      ctx.fillStyle = g; ctx.fillRect(x - 10, view.y, 20, view.height);
      ctx.fillStyle = '#fff'; ctx.fillRect(x - .85, view.y, 1.7, view.height);
      const flight = Math.sin(Math.PI * t ** .67);
      ctx.globalAlpha = (1 - t) * Math.min(1, .48 + 8 * t);
      for (const p of stars) {
        sparkle(x + Math.cos(p.angle) * p.reach * flight, y + Math.sin(p.angle) * p.reach * flight,
          p.size * (.26 + flight * .74), '#ffdb79');
      }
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
  function spawnHeatwave(point, focused = false) {
    const { x, y } = point;
    const ms = focused ? 1450 : 2050;
    ring(point, 12, 360, '#ffab36', 1150, { medalAction: true });
    ring(point, 38, 167, '#ffcc7a', ms - 240, { alpha: .37, delay: 240, medalAction: true });
    const embers = burst(14, i => {
      const angle = random(0, TAU);
      return { x: x + Math.cos(angle) * random(57, 86), y: y + Math.sin(angle) * random(49, 77),
        drift: random(-22, 22), rise: random(28, 79), size: random(1, 2.5),
        delay: random(0, .32), color: i % 3 ? '#ffbd63' : '#ffe0a0' };
    });
    effect(ms, t => {
      ctx.globalCompositeOperation = 'screen';
      for (const [i, p] of embers.entries()) {
        const age = (t - p.delay) / (1 - p.delay);
        if (age < 0) continue;
        const px = p.x + (p.drift + Math.sin(i + age * 5) * 6) * age;
        const py = p.y - p.rise * age;
        ctx.globalAlpha = .78 * Math.min(1, age * 9) * (1 - age) ** .8;
        ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(px, py, p.size * (1 - age * .4), 0, TAU); ctx.fill();
      }
    }, true);
  }
  function spawnShroudClearing(point, focused) {
    const { x, y } = point;
    const ms = focused ? 1500 : 2150;
    const echoDelay = MEDAL_ECHO_DELAY * 1000;
    const glints = burst(30, i => ({ angle: random(0, TAU), drift: random(-49, 49),
      speed: i % 3 ? 1 : .24, size: random(1.3, 5) }));
    effect(ms, t => {
      const r = 8 + 640 * t;
      const haze = ctx.createRadialGradient(x, y, r * .76, x, y, r + 82);
      haze.addColorStop(0, 'transparent');
      haze.addColorStop(.51, '#b7e5ff75');
      haze.addColorStop(.68, '#5487be44');
      haze.addColorStop(1, 'transparent');
      const alpha = Math.min(1, t * 9, (1 - t) * 2);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = haze;
      ctx.fillRect(x - r - 82, y - r - 82, 2 * (r + 82), 2 * (r + 82));
      ellipse(x, y, r, r, '#cce8fa88', 1.4);
      for (const [i, p] of glints.entries()) {
        const distance = 8 + (640 * p.speed + p.drift) * t;
        ctx.globalAlpha = alpha * (.58 + .42 * Math.sin(i + t * 9) ** 2);
        sparkle(x + distance * Math.cos(p.angle), y + distance * Math.sin(p.angle),
          p.size * (1 - t * .7), '#accffa');
      }
    }, true);
    ring(point, 30, 300, '#79adf2', ms - echoDelay, { alpha: .28, delay: echoDelay, medalAction: true });
  }
  function spawnCourtyardWind({ x, y }, focused) {
    const feathers = burst(46, () => ({ x: random(-600, 1020), y: random(25, 730), len: random(22, 85), speed: random(650, 1100) }));
    effect(focused ? 1650 : 2400, t => {
      ctx.globalAlpha = Math.sin(Math.PI * t);
      const ink = ctx.createRadialGradient(x, y, 1, x, y, 12 + t * 570);
      ink.addColorStop(0, '#082c2777'); ink.addColorStop(.72, '#14866977'); ink.addColorStop(1, 'transparent');
      ctx.fillStyle = ink; ctx.fillRect(view.x, view.y, view.width, view.height);
      for (const [i, p] of feathers.entries()) {
        const px = p.x + p.speed * t, py = p.y - 220 * t + 12 * Math.sin(t * 5 + i);
        ctx.fillStyle = i % 3 ? '#b2fce6' : '#ffe3a5';
        ctx.beginPath(); ctx.moveTo(px, py);
        ctx.quadraticCurveTo(px - p.len * .45, py + 15, px - p.len, py + 22);
        ctx.quadraticCurveTo(px - p.len * .4, py + 7, px, py); ctx.fill();
      }
      for (let i = 0; i < 9; i++) ellipse((t * 520 + i * 134) % W, poolY + i % 4 * 4, 15 + t * 100, 1 + t * 5, '#b6ead4b0');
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
  function spawnGlassShardsWithSplash({ x, y }) {
    const gravity = 790;
    const waterline = poolY;
    const shards = burst(36, i => {
      const vx = random(-255, 140), size = random(2, 6);
      const vy = random(-158, 90);
      const hit = (-vy + Math.sqrt(vy * vy + 2 * gravity * (waterline - y))) / gravity;
      return { vx, vy, hit, size, spin: random(-9, 9), color: ['#690e20', '#a02232', '#410c1a'][i % 3] };
    });
    effect(1600, t => {
      const seconds = t * 1.6;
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
          ellipse(px, waterline, 1 + since * 43, .6 + since * 6, '#f3f3da');
          ctx.fillStyle = '#fffdf0';
          for (let i = -2; i <= 2; i++) {
            const dy = -(68 - Math.abs(i) * 8 + p.size * 4) * since + 230 * since * since;
            if (dy < 0) ctx.fillRect(px + i * since * 34, waterline + dy, 1.6, 2.3);
          }
        }
        ctx.restore();
      }
    });
  }
  function spawnStoneDustPuff({ x, y }) {
    const dust = burst(18, () => ({
      vx: random(-211, 211), vy: random(-44, 105), radius: random(15, 34), delay: random(0, .15)
    }));
    const grit = burst(26, () => ({ vx: random(-214, 214), vy: random(-92, 25), size: random(1, 4) }));
    effect(900, t => {
      for (const p of dust) {
        if (t < p.delay) continue;
        const age = (t - p.delay) / (1 - p.delay), spread = 1 - (1 - age) ** 2;
        const px = x + p.vx * spread, py = y + p.vy * age + 41 * age ** 2;
        const r = p.radius * (.5 + age * 1.4);
        const puff = ctx.createRadialGradient(px - r * .2, py - r * .24, 1, px, py, r);
        puff.addColorStop(0, '#e2c6a6b8');
        puff.addColorStop(.48, '#a58d77a0');
        puff.addColorStop(1, '#6c5b4800');
        ctx.globalAlpha = Math.min(1, age * 15) * (1 - age) ** 1.5;
        ctx.fillStyle = puff;
        ctx.fillRect(px - r, py - r, r * 2, r * 2);
      }
      ctx.globalAlpha = 1 - t;
      for (const p of grit) {
        const px = x + p.vx * t, py = y + p.vy * t + 155 * t ** 2;
        ctx.fillStyle = '#8d755d';
        ctx.fillRect(px, py, p.size, p.size * .73);
        ctx.fillStyle = '#e8d1ad';
        ctx.fillRect(px, py, p.size, .7);
      }
    });
  }
  function spawnQuenchAsh({ x, y }, count = 14) {
    const ashes = burst(count, i => ({
      x: random(-17, 17), y: random(-9, 10), drift: random(-32, 32), rise: random(13, 41),
      size: random(.9, 2.5), ember: i % 4 === 0
    }));
    const smoke = burst(4, i => ({
      x: (i - 1.5) * 9, drift: random(-19, 19), rise: random(38, 68), radius: random(12, 22)
    }));
    effect(620, t => {
      const spread = t * (2 - t);
      for (const p of smoke) {
        const px = x + p.x + p.drift * spread, py = y - 12 - p.rise * t ** .78;
        const r = p.radius * (.65 + 1.3 * t);
        const haze = ctx.createRadialGradient(px - r * .2, py + r * .15, 0, px, py, r);
        haze.addColorStop(0, '#241d1a');
        haze.addColorStop(.42, '#352b2580');
        haze.addColorStop(1, '#352b2500');
        ctx.globalAlpha = .76 * Math.min(1, t * 12) * (1 - t) ** 1.5;
        ctx.fillStyle = haze;
        ctx.fillRect(px - r, py - r, r * 2, r * 2);
      }
      for (const [i, p] of ashes.entries()) {
        const px = x + p.x + p.drift * spread;
        const py = y + p.y - p.rise * spread + 4 * Math.sin(i + t * 6) * t;
        const size = p.size * (1 - .45 * t);
        ctx.globalAlpha = .88 * (1 - t) ** (p.ember ? 2.5 : 1.4);
        ctx.fillStyle = p.ember ? (t < .3 ? '#bb6438' : '#792d28') : '#302923';
        ctx.fillRect(px, py, size, size * .7);
      }
    });
  }
  return { getPoint, spawnHeartForge, spawnMedalSparkles, disturbCaustics, spawnTraySurge, spawnFlare,
    spawnSparks, spawnShroudClearing, spawnCourtyardWind, spawnDrainFilament, spawnGlassShardsWithSplash,
    spawnStoneDustPuff, spawnQuenchAsh, spawnHeartUndo, spawnMedalUndo, spawnReturnStream, clearMedalAction, spawnHeatwave };
}
