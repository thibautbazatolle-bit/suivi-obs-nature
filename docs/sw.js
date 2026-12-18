// Service worker : l'application et les listes d'espèces fonctionnent hors ligne.
const VERSION = "v6";
const SHELL = `son-shell-${VERSION}`;
const DATA = `son-data-${VERSION}`;
const SHELL_FILES = ["./", "index.html", "style.css", "app.js", "config.js", "departements.js", "carte-departements.js",
  "manifest.webmanifest", "icons/icon-192.png", "icons/logo-96.png", "icons/rat.png", "data/taxref/index.json"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => ![SHELL, DATA].includes(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // Supabase : réseau direct
  const isData = url.pathname.includes("/data/taxref/") && !url.pathname.endsWith("index.json");
  if (isData) {
    // listes d'espèces : cache d'abord (instantané), réseau si absent
    e.respondWith(caches.open(DATA).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
  } else {
    // application : réponse immédiate depuis le cache, mise à jour en arrière-plan
    e.respondWith(caches.open(SHELL).then(async (c) => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      const net = fetch(e.request).then((res) => { if (res.ok) c.put(e.request, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    }));
  }
});
