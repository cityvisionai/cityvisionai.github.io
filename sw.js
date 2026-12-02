/* CityVisionAI: tiene l'app sul telefono anche senza internet e ricorda i pezzi di mappa già visti. */
const VERSIONE = "cv-6";
const APP = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "lib/leaflet.js", "lib/leaflet-rotate.js", "lib/ciak-aruco.js", "lib/leaflet.css",
  "icone/icona-192.png", "icone/icona-512.png", "icone/icona-maskable-512.png", "icone/apple-touch-icon.png", "icone/favicon.png", "paesi/rovato.json"];
const TILES = "cv-tiles";
const MAX_TILES = 4000;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSIONE).then((c) => c.addAll(APP.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSIONE && k !== TILES).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

let contaTiles = 0;
async function potaTiles(cache) {
  const ks = await cache.keys();
  if (ks.length > MAX_TILES) for (const k of ks.slice(0, ks.length - MAX_TILES)) await cache.delete(k);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.hostname === "tile.openstreetmap.org") {
    // sfondo mappa: prima la copia salvata, altrimenti internet (e la salvo)
    e.respondWith(caches.open(TILES).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok && r.type !== "opaque") { c.put(req, r.clone()); if (++contaTiles % 200 === 0) potaTiles(c); }
      return r;
    }));
    return;
  }
  if (url.origin === location.origin) {
    // file dell'app: internet se c'è (per avere gli aggiornamenti), altrimenti la copia salvata
    // (con segnale debole aspetto al massimo 4 secondi)
    const dalWeb = fetch(req, { cache: "no-cache" }).then((r) => {
      if (r.ok) { const cp = r.clone(); caches.open(VERSIONE).then((c) => c.put(req, cp)); }
      return r;
    });
    const salvata = () => caches.match(req, { ignoreSearch: true }).then((h) => h || (req.mode === "navigate" ? caches.match("index.html") : undefined));
    e.respondWith(new Promise((res) => {
      let fatto = false;
      const usaSalvata = () => salvata().then((h) => { if (h && !fatto) { fatto = true; res(h); } return h; });
      const t = setTimeout(usaSalvata, 4000);
      dalWeb.then((r) => { clearTimeout(t); if (!fatto) { fatto = true; res(r); } })
        .catch(() => { clearTimeout(t); usaSalvata().then((h) => { if (!fatto) { fatto = true; res(h || Response.error()); } }); });
    }));
  }
});
