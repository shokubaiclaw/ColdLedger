/**
 * ColdLedger Service Worker (sw.js) — v1.1.0
 * Developer: Harrison AI Agents | Publisher: Harrison Arbitrage LLC (D-U-N-S 14-199-8871)
 * Zero-egress offline-first caching with relative paths for GitHub Pages subpath hosting.
 */
const CACHE_NAME = 'coldledger-vault-v1.1.0';

const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './js/app.js',
  './js/crypto-vault.js',
  './js/ocr-parsers.js',
  './js/csv-ofx-importer.js',
  './js/reconciler.js',
  './js/exporter.js',
  './manifest.json',
  './favicon.ico',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon.svg',
  './samples/test_bank_statement.csv',
  './samples/test_bank_statement_overlap.csv'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS);
      await self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) {
    event.respondWith(new Response('Blocked by ColdLedger Zero-Egress Policy', { status: 403 }));
    return;
  }
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((networkResp) => {
        if (networkResp && networkResp.status === 200 && networkResp.type === 'basic') {
          const clone = networkResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return networkResp;
      }).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
        return new Response('Offline — resource not cached.', { status: 503 });
      });
    })
  );
});
