/* Reference Vault Offline-First PWA Service Worker */
const CACHE_NAME = "refvault-pwa-v3";

const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./js/app.js",
  "./js/notes.js",
  "./js/privacy.js",
  "./js/search.js",
  "./js/pdfText.js",
  "./js/storage.js",
  "./js/drive.js",
  "./js/notionImport.js",
];

const BYPASS_HOSTS = new Set([
  "www.googleapis.com",
  "googleapis.com",
  "accounts.google.com",
  "oauth2.googleapis.com",
]);

function shouldBypass(request) {
  if (request.method !== "GET") {
    return true;
  }
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return true;
  }
  if (
    BYPASS_HOSTS.has(url.hostname) ||
    url.hostname.endsWith(".googleapis.com") ||
    url.hostname.endsWith(".google.com")
  ) {
    return true;
  }
  if (url.origin !== self.location.origin) {
    return true;
  }
  return false;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (shouldBypass(request)) {
    return;
  }

  // Navigation requests: network-first with offline fallback to cached index.html
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === "basic") {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./index.html", clone));
          }
          return response;
        })
        .catch(() =>
          caches.match("./index.html").then((cached) => cached || caches.match("./"))
        )
    );
    return;
  }

  // Same-origin static assets: cache-first with background refresh
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === "basic") {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});
