// Service worker — app ko "installable" banata hai aur app-shell cache karta hai.
// Strategy: network-first (naya code turant mile), offline ho to cache se.
const CACHE = "syncsuno-v4";
const SHELL = [
  "/", "/css/style.css",
  "/js/app.js", "/js/config.js", "/js/utils.js", "/js/room.js", "/js/player.js", "/js/search.js",
  "/js/session.js", "/js/library.js", "/js/engine.js", "/js/audio-player.js",
  "/manifest.webmanifest", "/icons/icon.svg",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // Sirf apni site ki GET requests — Firebase/YouTube ko kabhi cache mat karo
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(url.pathname === "/index.html" ? "/" : e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("/")))
  );
});
