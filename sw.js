const CACHE_VERSION = 'development';
const CACHE_PREFIX = 'paladin-sanctuary-';
const CACHE = `${CACHE_PREFIX}offline-${CACHE_VERSION}`;
const scope = new URL(self.registration.scope);
const entry = new URL('index.html', scope);
const files = [
  'index.html', 'styles.css', 'manifest.webmanifest',
  'src/app.js', 'src/state.js', 'src/audio.js', 'src/fx.js',
  'assets/bg_sanctuary.jpg',
  'assets/compass_dim.png', 'assets/compass_lit.png',
  'assets/heart_filled.png',
  'assets/key_dim.png', 'assets/key_lit.png',
  'assets/medal_frame_dim.png', 'assets/medal_frame_lit.png',
  'assets/promo_0_dormant.png', 'assets/promo_1_charging.png', 'assets/promo_2_ready.png',
  'assets/rail_conduit.png', 'assets/reset_gauge_ring.png', 'assets/reset_warhammer.png',
  'assets/top_bar_empty.png', 'assets/wings_dim.png', 'assets/wings_lit.png',
  'assets/sfx_wav/blacksmith_hammer.wav',
  'assets/sfx_wav/map_levelup_upgrade.wav',
  'assets/sfx_wav/three_units_upgrade.wav'
];
const urls = new Set(files.map((path) => new URL(path, scope).href));

self.addEventListener('install', (event) => {
  const requests = [...urls].map((url) => new Request(url, { cache: 'reload' }));
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(requests);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const isEntry = request.mode === 'navigate' && url.origin === scope.origin
    && (url.pathname === scope.pathname || url.pathname === entry.pathname);
  const key = isEntry ? entry.href : url.href;
  if (!urls.has(key)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return (await cache.match(key)) ?? fetch(request);
  })());
});
