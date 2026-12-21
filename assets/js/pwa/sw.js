---
layout: null
permalink: /:basename.min.js
# PWA service worker (Network-First)
---

const CACHE_NAME = 'sazikk-network-first-v1';
const PURGE =
  '{{ site.pwa.enabled }}' !== 'true' ||
  '{{ site.pwa.cache.enabled }}' !== 'true';
const DENY_PATHS = [
  {%- for path in site.pwa.cache.deny_paths -%}
    {%- unless path == empty -%}
      {{ path | relative_url | jsonify }},
    {%- endunless -%}
  {%- endfor -%}
];

function isDeniedPath(pathname) {
  for (const path of DENY_PATHS) {
    if (pathname.startsWith(path)) {
      return true;
    }
  }
  return false;
}

function shouldHandle(request, url) {
  if (PURGE || request.method !== 'GET') {
    return false;
  }

  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
    return false;
  }

  if (url.origin !== self.location.origin) {
    return false;
  }

  const pathname = url.pathname;

  if (
    pathname.endsWith('/sw.min.js') ||
    pathname.endsWith('/swconf.js') ||
    pathname.includes('/assets/js/mermaid/') ||
    pathname.includes('/assets/lib/')
  ) {
    return false;
  }

  if (isDeniedPath(pathname)) {
    return false;
  }

  if (request.mode === 'navigate') {
    return true;
  }

  const dest = request.destination;
  if (dest === 'document' || dest === 'style' || dest === 'script') {
    return true;
  }

  if (
    pathname.endsWith('.html') ||
    pathname.endsWith('.css') ||
    pathname.endsWith('.js') ||
    pathname.endsWith('/search.json') ||
    pathname.endsWith('/feed.xml')
  ) {
    return true;
  }

  return false;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const legacyKeys = keys.filter((key) => key.startsWith('chirpy-'));
      const keysToDelete = PURGE
        ? keys
        : keys.filter((key) => key !== CACHE_NAME);

      await Promise.all(keysToDelete.map((key) => caches.delete(key)));
      await self.clients.claim();

      /* Rescue visitors still viewing a stale page from the old Cache-First SW */
      if (legacyKeys.length > 0) {
        const windowClients = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: false
        });
        await Promise.all(
          windowClients.map((client) => {
            if (typeof client.navigate === 'function') {
              return client.navigate(client.url).catch(() => {});
            }
            return Promise.resolve();
          })
        );
      }

      if (PURGE) {
        await self.registration.unregister();
      }
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch (e) {
    return;
  }

  if (!shouldHandle(request, url)) {
    return;
  }

  let settleCache;
  const cacheDone = new Promise((resolve) => {
    settleCache = resolve;
  });
  event.waitUntil(cacheDone);

  event.respondWith(
    (async () => {
      const isNavigate = request.mode === 'navigate';
      const init = {
        method: 'GET',
        cache: 'no-cache',
        credentials: 'same-origin',
        redirect: isNavigate ? 'manual' : 'follow'
      };

      if (isNavigate) {
        init.headers = {
          Accept:
            request.headers.get('Accept') ||
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        };
      }

      try {
        const response = await fetch(new Request(request.url, init));

        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(request, copy))
            .catch(() => {})
            .finally(settleCache);
        } else {
          settleCache();
        }

        return response;
      } catch (error) {
        settleCache();
        const cached = await caches.match(request);
        if (cached) {
          return cached;
        }
        throw error;
      }
    })()
  );
});
