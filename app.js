/* CityVisionAI — copertura vie del rilievo, in tempo reale col GPS del telefono.
   Tutto resta sul telefono (IndexedDB). Internet serve solo per scaricare un paese nuovo e per lo sfondo della mappa. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  // --- parametri di copertura (gli stessi della mappa web di Rovato) ---
  const TOL = 16;      // metri: distanza massima tra percorso e via
  const ANG = 40;      // gradi: differenza massima di direzione
  const PEZZO = 20;    // metri: lunghezza dei pezzi in cui divido le vie
  const FATTA = 0.9;   // quota di via percorsa per dirla finita
  const META = 0.15;   // sopra questa quota la via è "a metà"
  const MAX_ACC = 30;  // metri: scarto i punti GPS meno precisi di così
  const SENZA_NOME = "Strada senza nome";

  // ================= memoria sul telefono (IndexedDB) =================
  const DB_NAME = "cityvisionai", DB_VER = 1;
  let dbp = null;
  function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        for (const s of ["meta", "paesi", "stato"]) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function idb(store, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const tx = d.transaction(store, mode), st = tx.objectStore(store);
      const req = fn(st);
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  }
  const get = (s, k) => idb(s, "readonly", (st) => st.get(k));
  const put = (s, k, v) => idb(s, "readwrite", (st) => st.put(v, k));
  const del = (s, k) => idb(s, "readwrite", (st) => st.delete(k));
  const all = (s) => idb(s, "readonly", (st) => st.getAll());

  // ================= piccole utilità =================
  let toastT = 0;
  function toast(t, ms) {
    const el = $("toast"); el.textContent = t; el.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { el.hidden = true; }, ms || 3200);
  }
  function show(id) {
    for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== id;
  }
  const fmtKm = (m) => (m / 1000).toFixed(m < 10000 ? 1 : 0);
  const fmtPct = (p) => (p > 0 && p < 10 ? p.toFixed(1) : String(Math.round(p))) + "%";
  function slug(s) { return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }
  function bitsToB64(u8) {
    const n = u8.length, b = new Uint8Array((n + 7) >> 3);
    for (let i = 0; i < n; i++) if (u8[i]) b[i >> 3] |= 1 << (i & 7);
    let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return btoa(s);
  }
  function b64ToBits(s, n) {
    const out = new Uint8Array(n); if (!s) return out;
    const bin = atob(s);
    for (let i = 0; i < n; i++) { const c = bin.charCodeAt(i >> 3); if (c & (1 << (i & 7))) out[i] = 1; }
    return out;
  }
  function codifica(track) {
    let pl = 0, po = 0; const out = [];
    for (const [la, lo] of track) { const a = Math.round(la * 1e5), b = Math.round(lo * 1e5); out.push((a - pl) + "," + (b - po)); pl = a; po = b; }
    return out.join(";");
  }
  function decodifica(s) {
    let a = 0, b = 0;
    return s ? s.split(";").map((t) => { const [x, y] = t.split(","); a += +x; b += +y; return [a / 1e5, b / 1e5]; }) : [];
  }
  function anelli(confine) { // accetta un anello solo o un elenco di anelli
    if (!confine || !confine.length) return [];
    return typeof confine[0][0] === "number" ? [confine] : confine;
  }

  // ================= motore di copertura =================
  function motore(D) {
    const LAT0 = (D.centro && D.centro[0]) || 45.5;
    const KX = 111320 * Math.cos(LAT0 * Math.PI / 180), KY = 110574;
    const xy = (lat, lon) => [lon * KX, lat * KY];
    const pezzi = [];
    D.vie.forEach((v, vi) => {
      v.len = 0; v.pz = [];
      for (let i = 0; i + 1 < v.p.length; i++) {
        const [ax, ay] = xy(v.p[i][0], v.p[i][1]), [bx, by] = xy(v.p[i + 1][0], v.p[i + 1][1]);
        const L = Math.hypot(bx - ax, by - ay);
        if (L < 0.01) continue;
        const n = Math.max(1, Math.round(L / PEZZO));
        const brg = Math.atan2(bx - ax, by - ay) * 180 / Math.PI;
        for (let j = 0; j < n; j++) {
          const t0 = j / n, t1 = (j + 1) / n;
          v.pz.push(pezzi.length);
          pezzi.push({ v: vi, ax: ax + (bx - ax) * t0, ay: ay + (by - ay) * t0, bx: ax + (bx - ax) * t1, by: ay + (by - ay) * t1, len: L / n, brg,
            la: [v.p[i][0] + (v.p[i + 1][0] - v.p[i][0]) * t0, v.p[i][1] + (v.p[i + 1][1] - v.p[i][1]) * t0],
            lb: [v.p[i][0] + (v.p[i + 1][0] - v.p[i][0]) * t1, v.p[i][1] + (v.p[i + 1][1] - v.p[i][1]) * t1] });
        }
        v.len += L;
      }
    });
    const CELL = 30, grid = new Map();
    const key = (cx, cy) => cx * 100003 + cy;
    pezzi.forEach((p, i) => {
      const x0 = Math.floor((Math.min(p.ax, p.bx) - TOL) / CELL), x1 = Math.floor((Math.max(p.ax, p.bx) + TOL) / CELL);
      const y0 = Math.floor((Math.min(p.ay, p.by) - TOL) / CELL), y1 = Math.floor((Math.max(p.ay, p.by) + TOL) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const k = key(cx, cy); let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(i);
      }
    });
    function distSeg(px, py, p) {
      const dx = p.bx - p.ax, dy = p.by - p.ay, L2 = dx * dx + dy * dy;
      let t = L2 ? ((px - p.ax) * dx + (py - p.ay) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
      return Math.hypot(px - (p.ax + t * dx), py - (p.ay + t * dy));
    }
    // segna i pezzi coperti dal tratto a→b; restituisce i nuovi pezzi coperti
    function copriTratto(a, b, cov, nuovi) {
      const p0 = xy(a[0], a[1]), p1 = xy(b[0], b[1]);
      const dx = p1[0] - p0[0], dy = p1[1] - p0[1], L = Math.hypot(dx, dy);
      if (L < 2 || L >= 200) return;
      const brg = Math.atan2(dx, dy) * 180 / Math.PI;
      const n = Math.ceil(L / 4);
      for (let j = 1; j <= n; j++) {
        const px = p0[0] + dx * j / n, py = p0[1] + dy * j / n;
        const cand = grid.get(key(Math.floor(px / CELL), Math.floor(py / CELL)));
        if (!cand) continue;
        for (const i of cand) {
          if (cov[i]) continue;
          const p = pezzi[i];
          let ang = Math.abs(((brg - p.brg) % 180 + 180) % 180); if (ang > 90) ang = 180 - ang;
          if (ang <= ANG && distSeg(px, py, p) <= TOL) { cov[i] = 1; if (nuovi) nuovi.push(i); }
        }
      }
    }
    function dist(a, b) { const p = xy(a[0], a[1]), q = xy(b[0], b[1]); return Math.hypot(q[0] - p[0], q[1] - p[1]); }
    // traccia intera: salta i punti a meno di 2 m dal precedente (come la versione web)
    function copriTraccia(track, cov) {
      let prev = null;
      for (const c of track) {
        if (prev) { const L = dist(prev, c); if (L < 2) continue; copriTratto(prev, c, cov); }
        prev = c;
      }
    }
    const perNome = new Map();
    D.vie.forEach((v, vi) => {
      if (v.k !== 0) return;
      const n = v.n || SENZA_NOME;
      let s = perNome.get(n); if (!s) perNome.set(n, s = { n, vv: [], len: 0, fatto: 0, stato: "todo" });
      s.vv.push(vi); s.len += v.len;
    });
    const tot = [...perNome.values()].reduce((a, s) => a + s.len, 0);
    function conta(cov) {
      let fatto = 0, ok = 0, part = 0, todo = 0;
      for (const s of perNome.values()) {
        s.fatto = 0;
        for (const vi of s.vv) for (const i of D.vie[vi].pz) if (cov[i]) s.fatto += pezzi[i].len;
        fatto += s.fatto;
        const r = s.len ? s.fatto / s.len : 0;
        s.stato = r >= FATTA ? "ok" : r >= META ? "part" : "todo";
        if (s.stato === "ok") ok++; else if (s.stato === "part") part++; else todo++;
      }
      return { fatto, tot, ok, part, todo, pct: tot ? 100 * fatto / tot : 0 };
    }
    return { pezzi, perNome, copriTratto, copriTraccia, conta, dist, tot };
  }

  // ================= scaricare un paese da OpenStreetMap =================
  const NOMINATIM = "https://nominatim.openstreetmap.org";
  const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"];

  async function cercaComune(q) {
    const u = `${NOMINATIM}/search?format=jsonv2&countrycodes=it&addressdetails=1&limit=12&accept-language=it&q=${encodeURIComponent(q)}`;
    const r = await fetch(u, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error("ricerca non riuscita (" + r.status + ")");
    const arr = await r.json();
    const visti = new Set();
    return arr.filter((x) => x.osm_type === "relation" && (x.category || x.class) === "boundary" && x.type === "administrative")
      .filter((x) => { if (visti.has(x.osm_id)) return false; visti.add(x.osm_id); return true; })
      .map((x) => {
        const a = x.address || {};
        const nome = x.name || a.town || a.village || a.city || a.municipality || x.display_name.split(",")[0];
        const prov = a.county || a.province || "";
        return { osm: x.osm_id, nome, provincia: prov.replace(/^Provincia di /i, ""), regione: a.state || "", tipo: x.addresstype || "" };
      });
  }

  function puntoDentro(lat, lon, ring) {
    let dentro = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const yi = ring[i][0], xi = ring[i][1], yj = ring[j][0], xj = ring[j][1];
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) dentro = !dentro;
    }
    return dentro;
  }

  // punto dove il tratto dentro→fuori attraversa il confine
  function taglio(a, b, confine) {
    let best = 1;
    for (const r of confine) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const p = r[j], q = r[i];
      const d = (b[0] - a[0]) * (q[1] - p[1]) - (b[1] - a[1]) * (q[0] - p[0]);
      if (!d) continue;
      const t = ((p[0] - a[0]) * (q[1] - p[1]) - (p[1] - a[1]) * (q[0] - p[0])) / d;
      const u = ((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) / d;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t < best) best = t;
    }
    return [+(a[0] + (b[0] - a[0]) * best).toFixed(6), +(a[1] + (b[1] - a[1]) * best).toFixed(6)];
  }

  async function overpass(query, onStato) {
    let ultimo = null;
    for (let t = 0; t < OVERPASS.length; t++) {
      const url = OVERPASS[t];
      try {
        onStato && onStato(t ? `Il primo server è occupato, provo un altro (${t + 1}/${OVERPASS.length})…` : "Scarico le vie da OpenStreetMap… (può volerci un minuto)");
        const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 150000);
        const r = await fetch(url, { method: "POST", body: "data=" + encodeURIComponent(query), headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: ctl.signal });
        clearTimeout(tm);
        if (!r.ok) throw new Error("server " + r.status);
        return await r.json();
      } catch (e) { ultimo = e; }
    }
    throw ultimo || new Error("server non raggiungibili");
  }

  async function scaricaComune(c, onStato) {
    onStato("Prendo i confini del comune…");
    const lu = await fetch(`${NOMINATIM}/lookup?format=jsonv2&polygon_geojson=1&polygon_threshold=0.00003&osm_ids=R${c.osm}`, { headers: { Accept: "application/json" } });
    if (!lu.ok) throw new Error("confini non trovati (" + lu.status + ")");
    const info = (await lu.json())[0];
    if (!info || !info.geojson) throw new Error("confini non trovati");
    const g = info.geojson;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
    const confine = polys.map((p) => p[0].map(([lo, la]) => [+la.toFixed(5), +lo.toFixed(5)]));
    if (!confine.length) throw new Error("confini non validi");
    const area = 3600000000 + Number(c.osm);
    const q = `[out:json][timeout:120];area(id:${area})->.a;way(area.a)[highway~"^(trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|track)$"]["area"!="yes"];out tags geom;`;
    const dati = await overpass(q, onStato);
    onStato("Preparo la mappa…");
    const dentro = (p) => confine.some((r) => puntoDentro(p[0], p[1], r));
    const vie = [];
    for (const el of dati.elements || []) {
      if (el.type !== "way" || !el.geometry) continue;
      const t = el.tags || {};
      const h = t.highway;
      if (/^(private|no)$/.test(t.access || "") && h !== "residential") continue;
      if (/^(parking_aisle|driveway|drive-through|emergency_access)$/.test(t.service || "")) continue;
      if (t.motor_vehicle === "no" || t.motorcar === "no") continue;
      const nome = t.name || "";
      const k = h === "track" || (h === "service" && !nome) || /^(private|no)$/.test(t.access || "") ? 1 : 0;
      const pts = el.geometry.map((p) => [+p.lat.toFixed(6), +p.lon.toFixed(6)]);
      // tengo solo i tratti dentro il comune
      let run = [];
      const ins = pts.map(dentro);
      for (let i = 0; i < pts.length; i++) {
        if (ins[i]) {
          if (!run.length && i > 0) run.push(taglio(pts[i], pts[i - 1], confine));
          run.push(pts[i]);
        } else {
          if (run.length) { run.push(taglio(pts[i - 1], pts[i], confine)); if (run.length > 1) vie.push({ n: nome, k, p: run }); }
          run = [];
        }
      }
      if (run.length > 1) vie.push({ n: nome, k, p: run });
    }
    if (!vie.length) throw new Error("nessuna via trovata in questo comune");
    let la = 0, lo = 0, n = 0;
    for (const r of confine) for (const p of r) { la += p[0]; lo += p[1]; n++; }
    const centro = info.lat ? [+info.lat, +info.lon] : [la / n, lo / n];
    const oggi = new Date().toLocaleDateString("it-IT", { month: "long", year: "numeric" });
    return { id: slug(c.nome) + "-" + c.osm, osm: c.osm, nome: c.nome, provincia: c.provincia, fonte: "OpenStreetMap, scaricato " + oggi, centro, confine, vie };
  }

  async function salvaPaese(P, stato) {
    const E = motore(P);
    const st = stato || { cov: null, giri: [], live: null };
    const cov = new Uint8Array(E.pezzi.length);
    for (const g of st.giri) E.copriTraccia(decodifica(g.pts), cov);
    st.cov = bitsToB64(cov);
    const c = E.conta(cov);
    const vieSalvate = P.vie.map((v) => ({ n: v.n, k: v.k, p: v.p }));
    await put("paesi", P.id, { ...P, vie: vieSalvate });
    await put("stato", P.id, st);
    await put("meta", P.id, { id: P.id, nome: P.nome, provincia: P.provincia || "", pct: c.pct, fatto: c.fatto, tot: c.tot, ok: c.ok, nvie: E.perNome.size, agg: Date.now(), osm: P.osm || null });
  }

  // ================= HOME =================
  async function primaVolta() {
    try {
      const m = await all("meta");
      if (m.length || localStorage.getItem("cv-inizializzato")) return;
    } catch (e) { return; }
    try {
      const r = await fetch("paesi/rovato.json");
      if (r.ok) { await salvaPaese(await r.json()); }
      localStorage.setItem("cv-inizializzato", "1");
    } catch (e) { /* va bene anche senza */ }
  }

  async function disegnaHome() {
    show("home");
    let m = [];
    try { m = await all("meta"); } catch (e) { toast("Non riesco a leggere la memoria del telefono"); }
    m.sort((a, b) => (b.agg || 0) - (a.agg || 0));
    $("paesi").innerHTML = m.length ? m.map((p) => `
      <button class="paese" type="button" data-id="${esc(p.id)}">
        <b>${esc(p.nome)}</b><span class="pc">${fmtPct(p.pct || 0)}</span>
        <small>${esc(p.provincia ? "Provincia di " + p.provincia + " · " : "")}${fmtKm(p.fatto || 0)} di ${fmtKm(p.tot || 0)} km</small>
        <div class="bar"><i style="width:${Math.min(100, p.pct || 0)}%"></i></div>
      </button>`).join("")
      : `<div class="vuoto">Nessun paese ancora.<br>Tocca «Aggiungi un paese» qui sotto.</div>`;
    mostraInstalla();
  }
  $("paesi").addEventListener("click", (e) => { const b = e.target.closest("[data-id]"); if (b) apriPaese(b.dataset.id); });
  $("btnAggiungi").addEventListener("click", () => { show("aggiungi"); $("risultati").innerHTML = ""; $("qPaese").value = ""; setTimeout(() => $("qPaese").focus(), 50); });
  for (const b of document.querySelectorAll("[data-back]")) b.addEventListener("click", () => esci());

  let installEvt = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; mostraInstalla(); });
  function mostraInstalla() {
    const el = $("installa");
    const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    if (standalone) { el.hidden = true; return; }
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (installEvt) {
      el.innerHTML = `<button class="btn wide" type="button" id="btnInstalla">Installa CityVisionAI sul telefono</button>`;
      $("btnInstalla").onclick = async () => { installEvt.prompt(); await installEvt.userChoice; installEvt = null; mostraInstalla(); };
    } else if (ios) {
      el.textContent = "Per averla come app: in Safari tocca il tasto Condividi (il quadrato con la freccia in su), poi «Aggiungi alla schermata Home».";
    } else {
      el.textContent = "Per averla come app: apri il menu del browser (i tre puntini) e scegli «Installa app» o «Aggiungi a schermata Home».";
    }
    el.hidden = false;
  }

  // ================= AGGIUNGI PAESE =================
  let cercando = false;
  $("formCerca").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("qPaese").value.trim();
    if (!q || cercando) return;
    cercando = true;
    const el = $("risultati");
    el.innerHTML = `<div class="stato">Cerco «${esc(q)}»…</div>`;
    try {
      const r = await cercaComune(q);
      if (!r.length) { el.innerHTML = `<div class="stato">Non trovo un comune con questo nome. Prova a scriverlo per intero, oppure aggiungi la provincia (es. «Erbusco, Brescia»).</div>`; return; }
      el.innerHTML = r.map((c, i) => `<button class="ris" type="button" data-i="${i}"><b>${esc(c.nome)}</b><small>${esc([c.provincia && "Provincia di " + c.provincia, c.regione].filter(Boolean).join(" · "))}</small></button>`).join("");
      el.onclick = (ev) => { const b = ev.target.closest("[data-i]"); if (b) aggiungi(r[+b.dataset.i]); };
    } catch (err) {
      el.innerHTML = `<div class="stato err">Non riesco a cercare: ${esc(err.message || err)}. Controlla di avere internet e riprova.</div>`;
    } finally { cercando = false; }
  });

  let scaricando = false;
  async function aggiungi(c, sostituisci) {
    if (scaricando) return;
    scaricando = true;
    const el = $("risultati");
    el.onclick = null;
    if (!sostituisci) show("aggiungi");
    const stato = (t) => { el.innerHTML = `<div class="stato">${esc(t)}</div>`; if (sostituisci) toast(t, 6000); };
    try {
      const P = await scaricaComune(c, stato);
      let vecchio = null;
      try { vecchio = await get("stato", P.id); } catch (e) { /* nuovo */ }
      await salvaPaese(P, vecchio ? { giri: vecchio.giri || [], live: null } : null);
      toast(`${P.nome} aggiunto: ${new Set(P.vie.filter((v) => v.k === 0).map((v) => v.n || SENZA_NOME)).size} vie da percorrere`, 4000);
      apriPaese(P.id);
    } catch (err) {
      const t = `Non sono riuscito a scaricare ${c.nome}: ${err.message || err}. Riprova tra un minuto (i server gratuiti a volte sono pieni).`;
      if (sostituisci) toast(t, 6000); else el.innerHTML = `<div class="stato err">${esc(t)}</div>`;
    } finally { scaricando = false; }
  }

  // ================= MAPPA DI UN PAESE =================
  let map = null, renderer = null, gBase, gOpt, gDone, gTrack, gHl, liveLine = null;
  let P = null, E = null, S = null, cov = null;
  let watchId = null, ultimoFix = null, meMarker = null, accCircle = null, segui = true;
  let registro = null;       // giro in corso: {id, inizio, pts:[[lat,lon],...]}
  const PAD = { paddingTopLeft: [16, 70], paddingBottomRight: [16, 200] };
  let wake = null, ultimoSalva = 0, ultimoConta = 0, filtro = "todo";

  function preparaMappa() {
    if (map) return;
    map = L.map("map", { zoomControl: false, attributionControl: true, preferCanvas: true, rotate: true, bearing: 0, touchRotate: false, shiftKeyRotate: false, rotateControl: false, compassBearing: false });
    aggiornaBussola();
    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, crossOrigin: true, opacity: 0.6,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    });
    // vista satellitare (foto aeree Esri) con nomi di vie e paesi sopra
    const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
    const sat = L.layerGroup([
      L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, attribution: "Foto aeree &copy; Esri, Maxar, Earthstar Geographics" }),
      L.tileLayer(ESRI + "Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, opacity: 0.7 }),
      L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19 }),
    ]);
    let satOn = false;
    try { satOn = localStorage.getItem("cv-satellite") === "1"; } catch (e) { /* niente */ }
    const metti = () => {
      if (satOn) { map.removeLayer(osm); sat.addTo(map); } else { map.removeLayer(sat); osm.addTo(map); }
      $("btnSat").classList.toggle("on", satOn);
      $("btnSat").textContent = satOn ? "Mappa" : "Satellite";
      $("mappa").classList.toggle("satellite", satOn);
    };
    metti();
    $("btnSat").addEventListener("click", () => {
      satOn = !satOn; metti();
      try { localStorage.setItem("cv-satellite", satOn ? "1" : "0"); } catch (e) { /* niente */ }
    });
    renderer = L.canvas({ tolerance: 8 });
    gBase = L.layerGroup().addTo(map); gOpt = L.layerGroup(); gDone = L.layerGroup().addTo(map);
    gTrack = L.layerGroup().addTo(map); gHl = L.layerGroup().addTo(map);
    map.on("dragstart", () => { if (segui) { segui = false; $("btnSegui").classList.remove("on"); } });
  }

  async function apriPaese(id) {
    const [p, st] = await Promise.all([get("paesi", id), get("stato", id)]);
    if (!p) { toast("Paese non trovato"); return disegnaHome(); }
    P = p; S = st || { cov: null, giri: [], live: null };
    E = motore(P);
    cov = b64ToBits(S.cov, E.pezzi.length);
    // un giro rimasto aperto (app chiusa durante il giro): lo salvo come giro finito
    if (S.live && S.live.pts && S.live.pts.length > 1) {
      S.giri.push(chiudiGiro(S.live)); S.live = null;
      for (const g of S.giri) E.copriTraccia(g._t || decodifica(g.pts), cov);
      await salvaStato();
      toast("Ho recuperato il giro lasciato aperto l'ultima volta");
    }
    show("mappa");
    preparaMappa();
    map.invalidateSize();
    $("mNome").textContent = P.nome;
    $("mSub").textContent = (P.provincia ? "Provincia di " + P.provincia + " · " : "") + (P.fonte || "");
    $("btnAggiorna").hidden = !P.osm;
    piano = null; pianoOn = false; giornoSel = -1;
    disegnaVie();
    disegnaFatte();
    disegnaGiri();
    aggiornaNumeri(true);
    const conf = anelli(P.confine);
    const b = conf.length ? L.latLngBounds(conf.flat()) : L.latLngBounds(P.vie.flatMap((v) => v.p));
    map.fitBounds(b, PAD);
    segui = false; $("btnSegui").classList.remove("on");
    avviaGps();
  }

  function disegnaVie() {
    gBase.clearLayers(); gOpt.clearLayers(); gHl.clearLayers();
    for (const r of anelli(P.confine)) gBase.addLayer(L.polygon(r, { color: css("--brand"), weight: 1.5, dashArray: "5 5", fill: true, fillOpacity: 0.03, interactive: false, renderer }));
    lineeVie = [];
    P.vie.forEach((v, vi) => {
      if (v.k === 0) {
        const pl = L.polyline(v.p, { color: css("--todo"), weight: 4, opacity: 0.85, renderer });
        pl.on("click", () => evidenzia(v.n || SENZA_NOME, false));
        gBase.addLayer(pl); lineeVie[vi] = pl;
      } else gOpt.addLayer(L.polyline(v.p, { color: css("--opt"), weight: 2, opacity: 0.8, dashArray: "4 4", renderer, interactive: false }));
    });
    $("chkOpt").checked ? gOpt.addTo(map) : map.removeLayer(gOpt);
    colora();
  }

  // ================= GIORNATE: il paese diviso in zone, una per giorno di lavoro =================
  const COL_GIORNI = ["#2f6fdb", "#8e44ad", "#e67e22", "#0f9fa8", "#d63384", "#8d6e63", "#6b8e23", "#3949ab", "#c2185b", "#00897b", "#f4b400", "#5e35b1"];
  const KM_ORA = 6.5;  // km di vie fatti in un'ora, contando manovre e ripassate (dal piano di Rovato: 32 km in 5 ore)
  let lineeVie = [], piano = null, pianoOn = false, giornoSel = -1;
  function oreGiorno() { try { return +localStorage.getItem("cv-ore-" + P.id) || 5; } catch (e) { return 5; } }
  function pianifica() {
    const ore = oreGiorno();
    const kx = Math.cos(((P.centro && P.centro[0]) || 45.5) * Math.PI / 180);
    const items = [];
    P.vie.forEach((v, vi) => {
      if (v.k !== 0 || !v.len) return;
      let x = 0, y = 0; for (const p of v.p) { x += p[1] * kx; y += p[0]; }
      items.push({ vi, x: x / v.p.length, y: y / v.p.length, len: v.len });
    });
    const tot = items.reduce((a, it) => a + it.len, 0);
    const n = Math.max(1, Math.ceil(tot / 1000 / KM_ORA / ore - 0.1));
    // divido a metà più volte lungo il lato più lungo, così ogni giornata è una zona compatta
    function dividi(arr, k) {
      if (k <= 1 || arr.length < 2) return [arr];
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const it of arr) { x0 = Math.min(x0, it.x); x1 = Math.max(x1, it.x); y0 = Math.min(y0, it.y); y1 = Math.max(y1, it.y); }
      const ax = x1 - x0 > y1 - y0 ? "x" : "y";
      arr = arr.slice().sort((a, b) => a[ax] - b[ax]);
      const k1 = Math.floor(k / 2), tt = arr.reduce((a, it) => a + it.len, 0), target = tt * k1 / k;
      let acc = 0, cut = 0;
      while (cut < arr.length - 1 && acc + arr[cut].len / 2 < target) { acc += arr[cut].len; cut++; }
      cut = Math.max(1, cut);
      return dividi(arr.slice(0, cut), k1).concat(dividi(arr.slice(cut), k - k1));
    }
    let gruppi = dividi(items, n).filter((g) => g.length).map((g) => {
      const len = g.reduce((a, it) => a + it.len, 0);
      return { vv: g.map((it) => it.vi), len, x: g.reduce((a, it) => a + it.x * it.len, 0) / len, y: g.reduce((a, it) => a + it.y * it.len, 0) / len };
    });
    // ordine: parto dalla zona più vicina al centro del paese, poi la più vicina alla precedente
    const c0 = P.centro ? { x: P.centro[1] * kx, y: P.centro[0] } : gruppi[0];
    const ord = []; let cur = c0;
    while (gruppi.length) {
      let bi = 0, bd = Infinity;
      gruppi.forEach((g, i) => { const d = Math.hypot(g.x - cur.x, g.y - cur.y); if (d < bd) { bd = d; bi = i; } });
      cur = gruppi.splice(bi, 1)[0]; ord.push(cur);
    }
    const dayOf = new Int16Array(P.vie.length).fill(-1);
    ord.forEach((g, i) => { g.i = i; g.col = COL_GIORNI[i % COL_GIORNI.length]; for (const vi of g.vv) dayOf[vi] = i; });
    piano = { ore, giorni: ord, dayOf };
  }
  function colora() {
    if (!lineeVie.length) return;
    if (pianoOn && !piano) pianifica();
    lineeVie.forEach((pl, vi) => {
      if (!pl) return;
      if (!pianoOn) { pl.setStyle({ color: css("--todo"), opacity: 0.85, weight: 4 }); return; }
      const d = piano.dayOf[vi];
      const on = giornoSel < 0 || d === giornoSel;
      pl.setStyle({ color: d >= 0 ? piano.giorni[d].col : css("--todo"), opacity: on ? 0.95 : 0.12, weight: on ? 5 : 3 });
    });
    $("btnGiorni").classList.toggle("on", pianoOn);
  }
  function fattoGiorno(g) {
    let f = 0; for (const vi of g.vv) for (const i of P.vie[vi].pz) if (cov[i]) f += E.pezzi[i].len;
    return g.len ? 100 * f / g.len : 0;
  }
  function elencoGiorni() {
    if (!piano) pianifica();
    const ore = piano.ore;
    for (const b of $("oreSeg").children) b.classList.toggle("on", +b.dataset.ore === ore);
    $("elencoGiorni").innerHTML = piano.giorni.map((g) => {
      const nomi = [...new Set(g.vv.map((vi) => P.vie[vi].n || SENZA_NOME))].sort((a, b) => a.localeCompare(b, "it"));
      const pc = fattoGiorno(g), st = pc >= 90 ? "ok" : pc >= 15 ? "part" : "todo";
      const mostra = nomi.filter((x) => x !== SENZA_NOME);
      const testo = mostra.slice(0, 6).join(", ") + (mostra.length > 6 ? ` e altre ${mostra.length - 6}` : "");
      return `<button class="riga giorno${g.i === giornoSel ? " sel" : ""}" type="button" data-g="${g.i}">
        <span class="gdot" style="background:${g.col}"></span>
        <span class="gtxt"><b>Giorno ${g.i + 1}</b><small>${fmtKm(g.len)} km di vie · circa ${Math.max(1, Math.round(g.len / 1000 / KM_ORA))} ore</small><small class="gvie">${esc(testo)}</small></span>
        <span class="chip c-${st}">${Math.round(pc)}%</span></button>`;
    }).join("");
    $("btnTuttiGiorni").hidden = giornoSel < 0;
  }
  function scegliGiorno(i) {
    giornoSel = i; pianoOn = true; colora();
    if (i >= 0) {
      const g = piano.giorni[i];
      segui = false; $("btnSegui").classList.remove("on");
      map.fitBounds(L.latLngBounds(g.vv.flatMap((vi) => P.vie[vi].p)), { maxZoom: 17, paddingTopLeft: [30, 80], paddingBottomRight: [30, 210] });
      $("mSub").textContent = `Giorno ${i + 1} di ${piano.giorni.length} · ${Math.round(fattoGiorno(g))}% fatto`;
    } else $("mSub").textContent = `Diviso in ${piano.giorni.length} giornate da circa ${piano.ore} ore`;
  }
  function disegnaFatte() {
    gDone.clearLayers();
    const col = css("--ok");
    P.vie.forEach((v) => {
      if (v.k !== 0) return;
      let run = null;
      const flush = () => { if (run && run.length > 1) gDone.addLayer(L.polyline(run, { color: col, weight: 5.5, opacity: 1, renderer, interactive: false })); run = null; };
      for (const i of v.pz) { if (cov[i]) { const p = E.pezzi[i]; if (!run) run = [p.la]; run.push(p.lb); } else flush(); }
      flush();
    });
  }
  function aggiungiFatti(nuovi) {
    const col = css("--ok");
    for (const i of nuovi) {
      const p = E.pezzi[i];
      if (P.vie[p.v].k !== 0) continue;
      gDone.addLayer(L.polyline([p.la, p.lb], { color: col, weight: 5.5, opacity: 1, renderer, interactive: false }));
    }
  }
  function disegnaGiri() {
    gTrack.clearLayers(); liveLine = null;
    const col = css("--track");
    for (const g of S.giri) gTrack.addLayer(L.polyline(g._t || (g._t = decodifica(g.pts)), { color: col, weight: 1.5, opacity: 0.55, renderer, interactive: false }));
    if (registro && registro.pts.length) liveLine = L.polyline(registro.pts, { color: css("--me"), weight: 3, opacity: 0.9, renderer, interactive: false }).addTo(gTrack);
  }
  function evidenzia(n, zoom) {
    gHl.clearLayers();
    const s = E.perNome.get(n); if (!s) return;
    for (const vi of s.vv) gHl.addLayer(L.polyline(P.vie[vi].p, { color: css("--accent"), weight: 11, opacity: 0.45, renderer, interactive: false }));
    toast(`${n}: ${Math.round(100 * s.fatto / (s.len || 1))}% fatta · ${fmtKm(s.len)} km`);
    if (zoom) { segui = false; $("btnSegui").classList.remove("on"); map.fitBounds(L.latLngBounds(s.vv.flatMap((vi) => P.vie[vi].p)), { maxZoom: 17, paddingTopLeft: [40, 90], paddingBottomRight: [40, 220] }); }
  }

  function aggiornaNumeri(forza) {
    const now = Date.now();
    if (!forza && now - ultimoConta < 1500) return;
    ultimoConta = now;
    const c = E.conta(cov);
    $("mPct").textContent = fmtPct(c.pct);
    $("mBar").style.width = Math.min(100, c.pct) + "%";
    $("sKm").textContent = fmtKm(c.fatto); $("sKmTot").textContent = fmtKm(c.tot);
    $("sOk").textContent = c.ok; $("sTodo").textContent = c.todo + c.part;
    if (!$("sheetVie").hidden) elencoVie();
    S._conta = c;
  }

  async function salvaStato() {
    S.cov = bitsToB64(cov);
    S.live = registro ? { id: registro.id, inizio: registro.inizio, pts: registro.pts.slice() } : null;
    const giri = S.giri.map((g) => ({ id: g.id, nome: g.nome, data: g.data, km: g.km, pts: g.pts }));
    const c = E.conta(cov);
    try {
      await put("stato", P.id, { cov: S.cov, giri, live: S.live });
      const m = (await get("meta", P.id)) || { id: P.id, nome: P.nome };
      Object.assign(m, { pct: c.pct, fatto: c.fatto, tot: c.tot, ok: c.ok, agg: Date.now() });
      await put("meta", P.id, m);
    } catch (e) { toast("Attenzione: non riesco a salvare sul telefono (" + (e && e.message || e) + ")"); }
  }

  // ---- GPS ----
  function avviaGps() {
    if (watchId !== null) return;
    if (!("geolocation" in navigator)) { gpsInfo("Questo telefono non dà la posizione al browser.", true); return; }
    gpsInfo("Cerco il segnale GPS…");
    watchId = navigator.geolocation.watchPosition(suPosizione, (err) => {
      if (err.code === 1) gpsInfo("Posizione negata. Va permessa nelle impostazioni del telefono per questa app.", true);
      else gpsInfo("GPS non disponibile in questo momento…", true);
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  }
  function fermaGps() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
  function gpsInfo(t, warn) { const el = $("gpsInfo"); el.hidden = !t; el.textContent = t || ""; el.classList.toggle("warn", !!warn); }

  // ---- senso di marcia: la mappa gira come Google Maps ----
  let versoMarcia = false, rotta = null, rottaPt = null;
  try { versoMarcia = localStorage.getItem("cv-verso-marcia") === "1"; } catch (e) { /* niente */ }
  function calcolaRotta(pt, c) {
    let h = null;
    if (c.heading != null && !isNaN(c.heading) && (c.speed || 0) > 1.5) h = c.heading;
    else if (rottaPt && E.dist(rottaPt, pt) >= 12) {
      const kx = Math.cos(pt[0] * Math.PI / 180);
      h = (Math.atan2((pt[1] - rottaPt[1]) * kx, pt[0] - rottaPt[0]) * 180 / Math.PI + 360) % 360;
    }
    if (!rottaPt || h !== null || E.dist(rottaPt, pt) >= 12) rottaPt = pt;
    if (h === null) return;
    if (rotta === null) rotta = h;
    else { const d = ((h - rotta + 540) % 360) - 180; rotta = (rotta + 0.6 * d + 360) % 360; }
    applicaRotta();
  }
  function applicaRotta() {
    if (!map) return;
    map.setBearing(versoMarcia && rotta !== null ? 360 - rotta : 0);
    const a = meMarker && meMarker.getElement() && meMarker.getElement().querySelector(".me-arrow");
    if (a) { a.hidden = rotta === null; a.style.transform = `rotate(${versoMarcia ? 0 : rotta || 0}deg)`; }
  }
  function aggiornaBussola() {
    const b = $("btnBussola");
    b.classList.toggle("on", versoMarcia);
    b.innerHTML = versoMarcia ? "▲" : '<b class="nord">N</b>';
    b.setAttribute("aria-label", versoMarcia ? "Mappa nel senso di marcia: tocca per avere il nord in alto" : "Nord in alto: tocca per girare la mappa nel senso di marcia");
  }
  $("btnBussola").addEventListener("click", () => {
    versoMarcia = !versoMarcia;
    try { localStorage.setItem("cv-verso-marcia", versoMarcia ? "1" : "0"); } catch (e) { /* niente */ }
    aggiornaBussola(); applicaRotta();
    if (versoMarcia) {
      segui = true; $("btnSegui").classList.add("on");
      if (ultimoFix) map.setView(ultimoFix, Math.max(map.getZoom(), 17));
      toast(rotta === null ? "La mappa girerà nel senso di marcia appena parti" : "Mappa nel senso di marcia");
    } else toast("Nord in alto");
  });

  function suPosizione(pos) {
    const c = pos.coords, pt = [c.latitude, c.longitude], acc = c.accuracy || 999;
    if (!meMarker) {
      accCircle = L.circle(pt, { radius: acc, color: css("--me"), weight: 1, fillOpacity: 0.1, interactive: false }).addTo(map);
      meMarker = L.marker(pt, { icon: L.divIcon({ className: "", html: '<div class="me-dot"><i class="me-arrow" hidden></i></div>', iconSize: [20, 20], iconAnchor: [10, 10] }), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(map);
    } else { meMarker.setLatLng(pt); accCircle.setLatLng(pt).setRadius(acc); }
    if (acc <= MAX_ACC) calcolaRotta(pt, c);
    if (segui) map.setView(pt, Math.max(map.getZoom(), 17), { animate: true });
    if (acc > MAX_ACC) { gpsInfo(`Segnale GPS debole (±${Math.round(acc)} m): aspetto che migliori`, true); return; }
    gpsInfo(registro ? `Giro in corso · GPS ±${Math.round(acc)} m · ${fmtKm(kmDi(registro.pts) * 1000)} km` : `GPS pronto (±${Math.round(acc)} m). Tocca «Inizia giro» quando parti.`);
    ultimoFix = pt;
    if (!registro) return;
    const last = registro.pts[registro.pts.length - 1];
    if (last && E.dist(last, pt) < 3) return;
    registro.pts.push(pt);
    if (liveLine) liveLine.addLatLng(pt); else liveLine = L.polyline(registro.pts, { color: css("--me"), weight: 3, opacity: 0.9, renderer, interactive: false }).addTo(gTrack);
    if (last) {
      const nuovi = [];
      E.copriTratto(last, pt, cov, nuovi);
      if (nuovi.length) { aggiungiFatti(nuovi); aggiornaNumeri(false); }
    }
    if (Date.now() - ultimoSalva > 15000) { ultimoSalva = Date.now(); salvaStato(); }
  }
  function kmDi(t) { let s = 0; for (let i = 1; i < t.length; i++) { const L = E.dist(t[i - 1], t[i]); if (L < 200) s += L; } return s / 1000; }

  function chiudiGiro(r) {
    const d = new Date(r.inizio || Date.now());
    const t = r.pts;
    return { id: r.id, nome: "Giro del " + d.toLocaleDateString("it-IT", { day: "numeric", month: "long" }) + " alle " + d.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }), data: d.toISOString(), km: kmDi(t), pts: codifica(t), _t: t };
  }

  async function chiediSchermoAcceso() {
    try { if ("wakeLock" in navigator) { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => { wake = null; }); } } catch (e) { wake = null; }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") { if (registro && !wake) chiediSchermoAcceso(); }
    else if (registro && P) salvaStato();
  });
  window.addEventListener("pagehide", () => { if (registro && P) salvaStato(); });

  $("btnGiro").addEventListener("click", async () => {
    if (!registro) {
      registro = { id: "g" + Date.now().toString(36), inizio: new Date().toISOString(), pts: [] };
      if (ultimoFix) registro.pts.push(ultimoFix);
      liveLine = null; disegnaGiri();
      $("btnGiro").textContent = "■ Fine giro"; $("btnGiro").className = "btn stop";
      segui = true; $("btnSegui").classList.add("on");
      if (ultimoFix) map.setView(ultimoFix, Math.max(map.getZoom(), 17));
      avviaGps();
      chiediSchermoAcceso();
      await salvaStato();
      toast("Giro iniziato: le vie che percorri diventano verdi. Tieni lo schermo acceso.", 4500);
    } else {
      const b = $("btnGiro");
      if (b.dataset.conf !== "1") { b.dataset.conf = "1"; b.textContent = "Tocca ancora per finire"; setTimeout(() => { if (registro) { b.dataset.conf = ""; b.textContent = "■ Fine giro"; } }, 3000); return; }
      b.dataset.conf = "";
      const r = registro; registro = null;
      if (r.pts.length > 1) S.giri.push(chiudiGiro(r));
      await salvaStato();
      disegnaGiri(); aggiornaNumeri(true);
      if (wake) { try { await wake.release(); } catch (e) { /* già rilasciato */ } wake = null; }
      b.textContent = "▶ Inizia giro"; b.className = "btn go";
      toast(r.pts.length > 1 ? `Giro salvato: ${fmtKm(kmDi(r.pts) * 1000)} km` : "Giro annullato (nessun movimento)");
      if (ultimoFix) gpsInfo("GPS pronto. Tocca «Inizia giro» quando riparti.");
    }
  });

  $("btnSegui").addEventListener("click", () => {
    segui = !segui; $("btnSegui").classList.toggle("on", segui);
    if (segui && ultimoFix) map.setView(ultimoFix, Math.max(map.getZoom(), 17));
    else if (segui) toast("Aspetto il segnale GPS…");
  });
  $("btnTutto").addEventListener("click", () => {
    segui = false; $("btnSegui").classList.remove("on");
    const conf = anelli(P.confine);
    map.fitBounds(conf.length ? L.latLngBounds(conf.flat()) : gBase.getBounds(), PAD);
  });

  async function esci() {
    const scr = [...document.querySelectorAll(".screen")].find((s) => !s.hidden);
    if (scr && scr.id === "mappa") {
      if (registro) { toast("Prima finisci il giro con «Fine giro»"); return; }
      fermaGps();
      if (meMarker) { map.removeLayer(meMarker); map.removeLayer(accCircle); meMarker = null; accCircle = null; }
      gpsInfo("");
      P = null;
    }
    disegnaHome();
  }

  // ---- giornate ----
  $("btnGiorni").addEventListener("click", () => { pianoOn = true; colora(); elencoGiorni(); $("sheetGiorni").hidden = false; if (giornoSel < 0) scegliGiorno(-1); });
  $("oreSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ore]"); if (!b) return;
    try { localStorage.setItem("cv-ore-" + P.id, b.dataset.ore); } catch (err) { /* niente */ }
    piano = null; giornoSel = -1; pianifica(); colora(); elencoGiorni(); scegliGiorno(-1);
  });
  $("elencoGiorni").addEventListener("click", (e) => { const b = e.target.closest("[data-g]"); if (!b) return; $("sheetGiorni").hidden = true; scegliGiorno(+b.dataset.g); });
  $("btnTuttiGiorni").addEventListener("click", () => { scegliGiorno(-1); elencoGiorni(); });
  $("btnNoGiorni").addEventListener("click", () => {
    pianoOn = false; giornoSel = -1; colora(); $("sheetGiorni").hidden = true;
    $("mSub").textContent = (P.provincia ? "Provincia di " + P.provincia + " · " : "") + (P.fonte || "");
  });

  // ---- elenco vie ----
  function elencoVie() {
    const q = $("qVia").value.trim().toLowerCase();
    const arr = [...E.perNome.values()].filter((s) => (filtro === "all" || s.stato === filtro) && (!q || s.n.toLowerCase().includes(q)))
      .sort((a, b) => a.n.localeCompare(b.n, "it"));
    $("elencoVie").innerHTML = arr.length ? arr.map((s) => `<button class="riga" type="button" data-n="${esc(s.n)}"><span>${esc(s.n)}<small>${fmtKm(s.len)} km${s.vv.length > 1 ? " · " + s.vv.length + " tratti" : ""}</small></span><span class="chip c-${s.stato}">${Math.round(100 * s.fatto / (s.len || 1))}%</span></button>`).join("")
      : `<p class="note">${filtro === "todo" && !q ? "Nessuna via da fare: complimenti!" : "Nessuna via in questo elenco."}</p>`;
  }
  $("btnVie").addEventListener("click", () => { E.conta(cov); $("sheetVie").hidden = false; elencoVie(); });
  $("filtri").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    filtro = b.dataset.f; for (const x of $("filtri").children) x.classList.toggle("on", x === b); elencoVie();
  });
  $("qVia").addEventListener("input", elencoVie);
  $("elencoVie").addEventListener("click", (e) => { const b = e.target.closest("[data-n]"); if (!b) return; $("sheetVie").hidden = true; evidenzia(b.dataset.n, true); });
  for (const sh of document.querySelectorAll(".sheet")) sh.addEventListener("click", (e) => { if (e.target === sh || e.target.closest("[data-close]")) sh.hidden = true; });

  // ---- menu ----
  $("btnMenu").addEventListener("click", () => { $("sheetMenu").hidden = false; $("elencoGiri").hidden = true; });
  $("chkOpt").addEventListener("change", (e) => { e.target.checked ? gOpt.addTo(map) : map.removeLayer(gOpt); });

  $("btnGiri").addEventListener("click", () => {
    const el = $("elencoGiri"); el.hidden = !el.hidden; if (el.hidden) return;
    el.innerHTML = S.giri.length ? S.giri.slice().reverse().map((g) => `<div class="riga"><span>${esc(g.nome)}<small>${(+g.km).toFixed(1)} km</small></span><button class="btn danger" type="button" data-del="${esc(g.id)}">Togli</button></div>`).join("")
      : `<p class="note">Ancora nessun giro salvato in questo paese.</p>`;
  });
  $("elencoGiri").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-del]"); if (!b) return;
    if (b.dataset.conf !== "1") { b.dataset.conf = "1"; b.textContent = "Sicuro?"; setTimeout(() => { b.dataset.conf = ""; b.textContent = "Togli"; }, 3000); return; }
    S.giri = S.giri.filter((g) => g.id !== b.dataset.del);
    ricalcolaTutto();
    await salvaStato();
    b.closest(".riga").remove();
    toast("Giro tolto");
  });
  function ricalcolaTutto() {
    cov = new Uint8Array(E.pezzi.length);
    for (const g of S.giri) E.copriTraccia(g._t || (g._t = decodifica(g.pts)), cov);
    if (registro) E.copriTraccia(registro.pts, cov);
    disegnaFatte(); disegnaGiri(); aggiornaNumeri(true);
  }

  $("btnEsporta").addEventListener("click", async () => {
    const giri = S.giri.slice(); if (registro && registro.pts.length > 1) giri.push(chiudiGiro(registro));
    if (!giri.length) { toast("Nessun giro da salvare"); return; }
    const x = (s) => esc(s);
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="CityVisionAI" xmlns="http://www.topografix.com/GPX/1/1">\n` +
      giri.map((g) => `<trk><name>${x(g.nome)}</name><trkseg>${(g._t || decodifica(g.pts)).map((p) => `<trkpt lat="${p[0]}" lon="${p[1]}"/>`).join("")}</trkseg></trk>`).join("\n") + `\n</gpx>\n`;
    const nome = `CityVisionAI_${slug(P.nome)}_giri.gpx`;
    const file = new File([gpx], nome, { type: "application/gpx+xml" });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: nome }); return; }
    } catch (e) { if (e && e.name === "AbortError") return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = nome; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  });

  $("fileGpx").addEventListener("change", async (e) => {
    const files = [...e.target.files]; e.target.value = "";
    let n = 0;
    for (const f of files) {
      try {
        const doc = new DOMParser().parseFromString(await f.text(), "application/xml");
        const segs = [...doc.getElementsByTagName("trkseg")];
        const gruppi = segs.length ? segs.map((s) => [...s.getElementsByTagName("trkpt")]) : [[...doc.getElementsByTagName("rtept")], [...doc.getElementsByTagName("wpt")]];
        const pts = gruppi.flat();
        const t = pts.map((p) => [+p.getAttribute("lat"), +p.getAttribute("lon")]).filter((p) => isFinite(p[0]) && isFinite(p[1]));
        if (t.length < 2) continue;
        const tm = pts[0].getElementsByTagName("time")[0];
        const d = tm ? new Date(tm.textContent) : new Date();
        const g = chiudiGiro({ id: "g" + Date.now().toString(36) + n, inizio: isNaN(d) ? new Date().toISOString() : d.toISOString(), pts: t });
        g.nome = f.name.replace(/\.gpx$/i, "");
        S.giri.push(g); n++;
      } catch (err) { toast("Non riesco a leggere " + f.name); }
    }
    if (n) { ricalcolaTutto(); await salvaStato(); $("sheetMenu").hidden = true; toast(`Caricato: ${n} ${n === 1 ? "file" : "file"} GPX`); }
    else toast("Nel file non ho trovato percorsi");
  });

  $("btnAggiorna").addEventListener("click", async () => {
    if (registro) { toast("Prima finisci il giro"); return; }
    if (!P.osm) return;
    $("sheetMenu").hidden = true;
    const c = { osm: P.osm, nome: P.nome, provincia: P.provincia };
    fermaGps(); if (meMarker) { map.removeLayer(meMarker); map.removeLayer(accCircle); meMarker = null; accCircle = null; }
    await aggiungi(c, true);
  });
  $("btnAzzera").addEventListener("click", async (e) => {
    const b = e.currentTarget;
    if (registro) { toast("Prima finisci il giro"); return; }
    if (b.dataset.conf !== "1") { b.dataset.conf = "1"; b.textContent = "Tocca ancora: cancello tutti i giri di " + P.nome; setTimeout(() => { b.dataset.conf = ""; b.textContent = "Azzera i giri di questo paese"; }, 4000); return; }
    b.dataset.conf = ""; b.textContent = "Azzera i giri di questo paese";
    S.giri = []; ricalcolaTutto(); await salvaStato();
    $("sheetMenu").hidden = true; toast("Giri azzerati");
  });
  $("btnElimina").addEventListener("click", async (e) => {
    const b = e.currentTarget;
    if (registro) { toast("Prima finisci il giro"); return; }
    if (b.dataset.conf !== "1") { b.dataset.conf = "1"; b.textContent = "Tocca ancora: tolgo " + P.nome + " e i suoi giri"; setTimeout(() => { b.dataset.conf = ""; b.textContent = "Togli questo paese dall'app"; }, 4000); return; }
    b.dataset.conf = ""; b.textContent = "Togli questo paese dall'app";
    const id = P.id;
    $("sheetMenu").hidden = true;
    await Promise.all([del("paesi", id), del("stato", id), del("meta", id)]);
    toast("Paese tolto");
    esci();
  });

  // ================= OROLOGIO PER LE CAMERE (ciak) =================
  // Tre marcatori ArUco con l'orario in millesimi (modulo 10^9), come il ciak del computer del furgone:
  // il programma di verifica li legge dai video e allinea ogni camera al GPS.
  let ciakDa = "home", ciakAnim = 0, ciakScarto = 0, ciakWake = null;
  const ciakCtx = [0, 1, 2].map((i) => $("cm" + i).getContext("2d"));
  function disegnaMarcatore(ctx, n) {
    const d = window.CIAK_DISEGNI[n];
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 8, 8);
    ctx.fillStyle = "#000"; ctx.fillRect(1, 1, 6, 6);
    ctx.fillStyle = "#fff";
    for (let k = 0; k < 16; k++) if (d[k] === "1") ctx.fillRect(2 + (k % 4), 2 + Math.floor(k / 4), 1, 1);
  }
  const due = (n) => String(n).padStart(2, "0");
  function ciakGiro() {
    const t = Date.now() + ciakScarto;
    const ms = Math.round(t) % 1e9;
    disegnaMarcatore(ciakCtx[0], Math.floor(ms / 1e6));
    disegnaMarcatore(ciakCtx[1], Math.floor(ms / 1000) % 1000);
    disegnaMarcatore(ciakCtx[2], ms % 1000);
    const d = new Date(t);
    $("ciakOra").textContent = `${due(d.getHours())}:${due(d.getMinutes())}:${due(d.getSeconds())}.${Math.floor(d.getMilliseconds() / 100)}`;
    $("ciakData").textContent = d.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long", year: "numeric" }) + " · UTC " + d.toISOString().substring(11, 23);
    ciakAnim = requestAnimationFrame(ciakGiro);
  }
  // controllo l'orologio del telefono con un orario preso da internet (se c'è campo)
  async function ciakControlla() {
    const fonti = [
      async () => { const r = await fetch("https://worldtimeapi.org/api/timezone/Etc/UTC", { cache: "no-store" }); const j = await r.json(); return Date.parse(j.utc_datetime); },
      async () => { const r = await fetch("https://timeapi.io/api/Time/current/zone?timeZone=UTC", { cache: "no-store" }); const j = await r.json(); return Date.parse(j.dateTime + "Z"); },
    ];
    for (const f of fonti) {
      try {
        let best = null;
        for (let i = 0; i < 3; i++) {
          const t0 = Date.now(); const srv = await f(); const t1 = Date.now();
          if (!isFinite(srv)) throw new Error("orario non valido");
          const rtt = t1 - t0, off = srv - (t0 + t1) / 2;
          if (!best || rtt < best.rtt) best = { rtt, off };
        }
        if (best.rtt > 800) continue;
        const incertezza = best.rtt / 2;
        if (Math.abs(best.off) > incertezza + 50) {
          ciakScarto = best.off;
          $("ciakStato").textContent = `L'orologio del telefono era ${best.off > 0 ? "indietro" : "avanti"} di ${(Math.abs(best.off) / 1000).toFixed(2)} s: corretto con l'orario di internet (±${(incertezza / 1000).toFixed(2)} s)`;
        } else {
          ciakScarto = 0;
          $("ciakStato").textContent = `Orologio del telefono giusto (controllato su internet, ±${(incertezza / 1000).toFixed(2)} s)`;
        }
        return;
      } catch (e) { /* provo la fonte successiva */ }
    }
    $("ciakStato").textContent = "Orario del telefono (senza internet non posso controllarlo: di solito è giusto al decimo di secondo)";
  }
  async function apriCiak() {
    const scr = [...document.querySelectorAll(".screen")].find((x) => !x.hidden);
    ciakDa = scr ? scr.id : "home";
    show("ciak");
    $("ciakStato").textContent = "Controllo l'orario…";
    cancelAnimationFrame(ciakAnim); ciakGiro();
    try { if ("wakeLock" in navigator && !ciakWake) ciakWake = await navigator.wakeLock.request("screen"); } catch (e) { ciakWake = null; }
    ciakControlla();
  }
  async function chiudiCiak() {
    cancelAnimationFrame(ciakAnim);
    if (ciakWake) { try { await ciakWake.release(); } catch (e) { /* già rilasciato */ } ciakWake = null; }
    show(ciakDa);
    if (ciakDa === "mappa" && map) map.invalidateSize();
  }
  // Ciak con l'ora del GPS: lo serve il programma del computer del furgone (cityvision.avvio --ciak)
  // sulla stessa rete WiFi. Lo apro come pagina a parte perché l'app è su https e non può
  // leggere direttamente un indirizzo http della rete locale.
  const CIAK_PORTA = 8765;
  $("ciakIp").value = localStorage.getItem("cv-ciak-ip") || "";
  function ciakIndirizzo() {
    let v = $("ciakIp").value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!v) return "";
    if (!/:\d+$/.test(v)) v += ":" + CIAK_PORTA;
    return "http://" + v + "/";
  }
  function ciakAggiornaLink() {
    localStorage.setItem("cv-ciak-ip", $("ciakIp").value.trim());
    $("ciakGps").href = ciakIndirizzo() || "#";
  }
  $("ciakIp").addEventListener("input", ciakAggiornaLink);
  ciakAggiornaLink();
  $("ciakGps").addEventListener("click", (e) => {
    if (!ciakIndirizzo()) { e.preventDefault(); toast("Scrivi l'indirizzo che il programma del computer mostra all'avvio"); $("ciakIp").focus(); }
  });
  for (const b of document.querySelectorAll("[data-ciak]")) b.addEventListener("click", apriCiak);
  $("btnChiudiCiak").addEventListener("click", chiudiCiak);
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible" && !$("ciak").hidden && !ciakWake) {
      try { ciakWake = await navigator.wakeLock.request("screen"); } catch (e) { ciakWake = null; }
    }
  });

  // ================= avvio =================
  // aggiornamenti: controllo all'apertura e quando si torna all'app; se c'è una versione nuova ricarico da solo
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
    }).catch(() => {});
    let ricaricata = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || ricaricata) return;
      ricaricata = true;
      const prova = () => { if (registro) { setTimeout(prova, 30000); return; } location.reload(); };
      prova();
    });
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  window.CV = { motore, puntoDentro, decodifica, codifica, mappa: () => map }; // per le prove
  primaVolta().then(disegnaHome);
})();
