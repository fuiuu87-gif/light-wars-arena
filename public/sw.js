const CACHE_NAME = "light-wars-arena-v1";
const APP_SHELL = ["/", "/offline.html", "/manifest.webmanifest", "/icons/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname === "/ws") return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).then((response) => {
        if (response.ok) {
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put("/", response.clone())));
        }
        return response;
      }).catch(async () =>
        (await caches.match("/")) || (await caches.match("/offline.html"))
      )
    );
    return;
  }

  event.respondWith(fetch(request).then((response) => {
    if (response.ok && response.type === "basic") {
      event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone())));
    }
    return response;
  }).catch(async () => await caches.match(request)));
});
