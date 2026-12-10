/**
 * ColdLedger Service Worker (sw.js)
 * Zero-egress offline-first caching with relative paths for GitHub Pages subpath hosting.
 */
const CACHE_NAME = 'coldledger-vault-v1.0.1';

const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './crypto-vault.js',
  './ocr-parsers.js',
  './csv-ofx-importer.js',
  './reconciler.js',
  './exporter.js',
  './manifest.json',
  './favicon.ico',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon.svg',
  './samples/test_bank_statement.csv'
];

const OPTIONAL_VENDOR_ASSETS = [
  './vendor/tesseract/tesseract.min.js',
  './vendor/tesseract/worker.min.js',
  './vendor/tesseract/tesseract-core.wasm.js',
  './vendor/tessdata/eng.traineddata.gz',
  './vendor/pdfjs/pdf.min.js',
  './vendor/pdfjs/pdf.worker.min.js',
  './vendor/jspdf.umd.min.js',
  './vendor/jszip.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS);
      // Gracefully precache optional vendored WASM/JS bundles if present in repo
      await Promise.allSettled(
        OPTIONAL_VENDOR_ASSETS.map(async (assetUrl) => {
          try {
            const resp = await fetch(assetUrl, { cache: 'no-cache' });
            if (resp.ok) {
              await cache.put(assetUrl, resp);
            }
          } catch (_) {
            // Optional vendor asset not deployed; built-in offline fallbacks remain active
          }
        })
      );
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
  const reqUrl = new URL(event.request.url);

  // Strict Air-Gap Enforcement: block any cross-origin egress
  if (reqUrl.origin !== self.location.origin) {
    event.respondWith(
      new Response('Air-gap policy: external network requests are blocked.', {
        status: 403,
        statusText: 'Forbidden (Air-Gapped)'
      })
    );
    return;
  }

  if (event.request.method !== 'GET') {
    return;
  }

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(event.request)
        .then((networkResp) => {
          if (networkResp && networkResp.ok && networkResp.type === 'basic') {
            const clone = networkResp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return networkResp;
        })
        .catch(() => {
          if (event.request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline — resource not in local cache.', { status: 503 });
        });
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'GET_CACHE_STATUS') {
    caches.open(CACHE_NAME).then((cache) =>
      cache.keys().then((keys) => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({
            cacheName: CACHE_NAME,
            cachedCount: keys.length,
            urls: keys.map((k) => k.url)
          });
        }
      })
    );
  }
});
