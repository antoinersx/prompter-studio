/* Prompter Studio — network-first for script library so new commits show up. */
const SHELL = "ps-phone-shell-v2";
const SHELL_URLS = [
  "./phone.html",
  "./phone.js",
  "./follow.js",
  "./format.js",
  "./parse.js",
  "./pinyin-map.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png"
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_URLS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== SHELL).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isScriptLibrary(url) {
  return url.pathname.includes("/scripts/");
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Script list + bodies: always try network first so a home-screen install
  // picks up newly committed scripts without waiting for a cache purge.
  if (isScriptLibrary(url)) {
    event.respondWith(
      fetch(req, { cache: "no-store" }).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req).then(cached => cached || Response.error()))
    );
    return;
  }

  // App shell: cache-first with background refresh.
  event.respondWith(
    caches.match(req).then(cached => {
      const net = fetch(req).then(res => {
        if (res && res.ok && (url.pathname.endsWith(".html") || url.pathname.endsWith(".js") ||
            url.pathname.endsWith(".webmanifest") || url.pathname.includes("/icons/"))) {
          const copy = res.clone();
          caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
