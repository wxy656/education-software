const SHELL = 'paladin-sanctuary-shell-v14';
const ART = 'paladin-sanctuary-art-v3';
const assetsPath = new URL('./assets/', self.registration.scope).pathname;
const shellFiles = [
  './', './index.html', './styles.css', './manifest.webmanifest',
  './src/app.js', './src/state.js', './src/audio.js', './src/fx.js'
];
const shellUrls = new Set(shellFiles.map((path) => new URL(path, self.registration.scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => cache.addAll(shellFiles))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('paladin-sanctuary-') && key !== SHELL && key !== ART)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith(assetsPath)) {
    event.respondWith(cacheArt(request, event));
  } else if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => (await caches.open(SHELL)).match('./index.html')));
  } else if (shellUrls.has(url.href)) {
    event.respondWith(networkFirstShell(request));
  }
});

async function networkFirstShell(request) {
  const cache = await caches.open(SHELL);
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (response.ok && response.status === 200) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    return cache.match(request);
  }
}

async function cacheArt(request, event) {
  const cache = await caches.open(ART);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request, { cache: 'reload' });
  if (response.ok && response.status === 200) {
    event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
  }
  return response;
}
