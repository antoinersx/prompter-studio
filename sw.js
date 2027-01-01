/* Prompter Studio — network-first for phone shell & scripts so Home Screen PWA picks up updates immediately. */
const SHELL_PREFIX = "ps-phone-shell-";
const SHELL = SHELL_PREFIX + "v3";
const SHELL_URLS = [
  "./phone.html",
  "./phone.js",
  "./mp4-remux.js",
  "./follow.js",
  "./format.js",
  "./parse.js",
  "./pinyin-map.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png"
];

const SCOPE_PATH = new URL("./", self.location.href).pathname;
const PHONE_CODE_PATHS = new Set([
  SCOPE_PATH + "phone.html",
  SCOPE_PATH + "phone.js",
  SCOPE_PATH + "mp4-remux.js",
  SCOPE_PATH + "follow.js",
  SCOPE_PATH + "format.js",
  SCOPE_PATH + "parse.js",
  SCOPE_PATH + "pinyin-map.js",
  SCOPE_PATH + "manifest.webmanifest",
]);
const PHONE_ICON_PATHS = new Set([
  SCOPE_PATH + "icons/icon-192.png",
  SCOPE_PATH + "icons/icon-512.png",
  SCOPE_PATH + "icons/apple-touch-icon.png",
]);

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(SHELL)
      .then(c => c.addAll(SHELL_URLS.map(u => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k.startsWith(SHELL_PREFIX) && k !== SHELL).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

function isScriptLibrary(url) {
  return url.pathname.startsWith(SCOPE_PATH + "scripts/");
}

function canonicalCacheKey(url) {
  return new Request(url.origin + url.pathname);
}

function fetchWithTimeout(req, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(req, Object.assign({}, opts, { signal: ctrl.signal }))
    .finally(() => clearTimeout(timer));
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Script library: network-first with no-store (4s timeout), keyed by canonical pathname so ?t= timestamps don't bloat cache.
  if (isScriptLibrary(url)) {
    const key = canonicalCacheKey(url);
    event.respondWith(
      fetchWithTimeout(req, { cache: "no-store" }, 4000).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL).then(c => c.put(key, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(key).then(cached => cached || Response.error()))
    );
    return;
  }

  // Phone app shell HTML/JS/manifest ONLY (never intercept desktop index.html / app.js):
  // network-first with 2.5s timeout fallback to cache so launches stay fast on flaky networks
  // while picking up updates immediately whenever online.
  if (PHONE_CODE_PATHS.has(url.pathname)) {
    const key = canonicalCacheKey(url);
    event.respondWith(
      fetchWithTimeout(req, { cache: "no-cache" }, 2500).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL).then(c => c.put(key, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(key).then(cached => cached || Response.error()))
    );
    return;
  }

  // Phone icons: cache-first with background refresh.
  if (PHONE_ICON_PATHS.has(url.pathname)) {
    const key = canonicalCacheKey(url);
    event.respondWith(
      caches.match(key).then(cached => {
        const net = fetch(req).then(res => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL).then(c => c.put(key, copy)).catch(() => {});
          }
          return res;
        }).catch(() => cached);
        return cached || net;
      })
    );
  }
});
