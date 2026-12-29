/* Reference Vault Offline-First PWA Service Worker */
const CACHE_NAME = "refvault-pwa-v4";
const SHARE_INBOX_CACHE = "refvault-share-inbox-v1";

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
  "./js/zipExport.js",
];

const BYPASS_HOSTS = new Set([
  "www.googleapis.com",
  "googleapis.com",
  "accounts.google.com",
  "oauth2.googleapis.com",
]);

function isShareTargetPost(request) {
  if (request.method !== "POST") {
    return false;
  }
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  return url.origin === self.location.origin && url.pathname.endsWith("/share-target");
}

async function handleShareTargetPost(request) {
  try {
    const formData = await request.formData();
    const title = String(formData.get("title") || "").trim();
    const text = String(formData.get("text") || "").trim();
    const url = String(formData.get("url") || "").trim();
    const rawFiles = formData
      .getAll("files")
      .filter((entry) => entry && typeof entry === "object" && typeof entry.arrayBuffer === "function");

    const inboxCache = await caches.open(SHARE_INBOX_CACHE);
    const existingKeys = await inboxCache.keys();
    await Promise.all(existingKeys.map((key) => inboxCache.delete(key)));

    const filesMeta = [];
    for (let i = 0; i < rawFiles.length; i += 1) {
      const file = rawFiles[i];
      const fileKey = new URL(`./__share_file_${i}`, self.location.href).href;
      const contentType = file.type || "application/octet-stream";
      await inboxCache.put(
        new Request(fileKey),
        new Response(file, { headers: { "Content-Type": contentType } })
      );
      filesMeta.push({
        cacheKey: fileKey,
        name: file.name || `shared-file-${i + 1}`,
        type: contentType,
        size: Number(file.size || 0),
        lastModified: Number(file.lastModified || Date.now()),
      });
    }

    const metaKey = new URL("./__share_meta.json", self.location.href).href;
    const payload = {
      title,
      text,
      url,
      files: filesMeta,
      receivedAt: Date.now(),
    };
    await inboxCache.put(
      new Request(metaKey),
      new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json;charset=utf-8" },
      })
    );
  } catch {
    // Redirect cleanly back to the app shell even if share parsing fails.
  }

  return Response.redirect(new URL("./?shared=1", self.location.href).href, 303);
}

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
            .filter((key) => key !== CACHE_NAME && key !== SHARE_INBOX_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (isShareTargetPost(request)) {
    event.respondWith(handleShareTargetPost(request));
    return;
  }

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
