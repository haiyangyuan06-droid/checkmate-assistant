const CACHE_NAME = "checkmate-shell-v1.0.3-r2";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./js/app.js",
  "./js/checker.js",
  "./js/doc_reader.js",
  "./js/pdf_reader.js",
  "./js/presets.js",
  "./js/rule_engine.js",
  "./js/zip.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("checkmate-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;
  // Showcase is a separate historical page and is not part of this application cache.
  if (url.pathname.startsWith(new URL("showcase/",self.registration.scope).pathname)) return;
  event.respondWith(
    caches.open(CACHE_NAME).then(cache=>cache.match(req,{ignoreSearch:true})).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return resp;
      }).catch(() => req.mode==="navigate" ? caches.open(CACHE_NAME).then(cache=>cache.match("./index.html")) : Response.error());
    })
  );
});
