import { CONFIG } from "./config.js";
import { DEPARTEMENTS } from "./departements.js";
import { VIEWBOX, INSET, PATHS, INSET_PATHS } from "./carte-departements.js";

/* ------------------------------------------------------------------ outils */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/œ/g, "oe").replace(/æ/g, "ae").replace(/[^a-z0-9]+/g, " ").trim();
const todayISO = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const fmtDate = (iso, long = false) => iso ? new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", long ? { day: "numeric", month: "long", year: "numeric" } : { day: "numeric", month: "short" }) : "";
const firstName = (vern) => (vern || "").split(",")[0].trim();
const key = (annee, cd) => `${annee}:${cd}`;
const deptLabel = (code) => { const d = DEPARTEMENTS.find((x) => x[0] === code); return d ? `${d[0]} - ${d[1]}` : code || ""; };

const store = {
  get(k, def) { try { const v = localStorage.getItem("son:" + k); return v == null ? def : JSON.parse(v); } catch { return def; } },
  set(k, v) { try { localStorage.setItem("son:" + k, JSON.stringify(v)); } catch {} },
};

/* ------------------------------------------------------------------ état */
const S = {
  index: null,              // arborescence TAXREF (index.json)
  nodes: {},                // id -> noeud (avec parent)
  lists: {},                // id feuille -> espèces préparées
  rows: store.get("rows", []),      // 1 ligne par espèce et par année (calculée depuis obs)
  obs: store.get("obs", null),      // toutes les observations (1 par espèce / jour / département)
  lieux: store.get("lieux", []),    // [{dept, lieu, nb, dernier}]
  outbox: store.get("outbox", []),  // opérations à envoyer à Supabase
  prefs: store.get("prefs", { dept: "" }),
  session: store.get("session", null),
  tab: "saisir",
  path: [],                 // ids des noeuds parcourus dans "Saisir"
  query: "",
  scopeAll: false,
  chosen: null,             // espèce choisie
  form: { date: todayISO(), dept: "", lieu: "" },
  year: new Date().getFullYear(),
  filter: "tout",
  yquery: "",
  sort: "recent",
  detail: null,
  bFilter: "tout", bYear: "all", bDept: null, bMonth: null,   // onglet Bilan
  syncState: "off",
  syncMsg: "",
};
S.form.dept = S.prefs.dept || "";
if (!Array.isArray(S.obs)) { // première ouverture après la mise à jour : on repart des 1res / dernières observations
  S.obs = [];
  for (const r of S.rows) {
    S.obs.push({ cd_ref: r.cd_ref, date: r.premiere_date, dept: r.premiere_dept || "", lieu: r.premiere_lieu || null, nom_sci: r.nom_sci, nom_vern: r.nom_vern, categorie: r.categorie });
    if (r.derniere_date !== r.premiere_date || (r.derniere_dept || "") !== (r.premiere_dept || ""))
      S.obs.push({ cd_ref: r.cd_ref, date: r.derniere_date, dept: r.derniere_dept || "", lieu: r.derniere_lieu || null, nom_sci: r.nom_sci, nom_vern: r.nom_vern, categorie: r.categorie });
  }
}

function save() {
  store.set("rows", S.rows); store.set("obs", S.obs); store.set("lieux", S.lieux); store.set("outbox", S.outbox);
  store.set("prefs", S.prefs); store.set("session", S.session);
}

/* ------------------------------------------------------------------ TAXREF */
async function loadIndex() {
  const r = await fetch("data/taxref/index.json");
  S.index = await r.json();
  const walk = (nodes, parent) => nodes.forEach((n) => { n.parent = parent; S.nodes[n.id] = n; if (n.children) walk(n.children, n); });
  walk(S.index.tree, null);
}
const leavesOf = (n) => (n.children ? n.children.flatMap(leavesOf) : [n]);
const rootOf = (n) => { while (n.parent) n = n.parent; return n; };
const pathOf = (n) => { const p = []; while (n) { p.unshift(n); n = n.parent; } return p; };

async function loadLeaf(id) {
  if (S.lists[id]) return S.lists[id];
  const r = await fetch(`data/taxref/${S.nodes[id].file}`);
  const raw = await r.json();
  S.lists[id] = raw.map(([cd, sci, vern, fam]) => ({
    cd, sci, vern, fam, cat: id, v1: firstName(vern),
    words: norm(vern + " " + sci).split(" "),
    nv: norm(firstName(vern)), ns: norm(sci),
  }));
  return S.lists[id];
}

async function speciesFor(node) {
  const lists = await Promise.all(leavesOf(node).map((l) => loadLeaf(l.id)));
  if (lists.length === 1) return lists[0];
  const seen = new Set(); const out = [];
  for (const l of lists) for (const sp of l) if (!seen.has(sp.cd)) { seen.add(sp.cd); out.push(sp); }
  return out;
}

function lev1(a, b) { // distance d'édition <= 1 ?
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++d > 1) return false;
    if (a.length > b.length) i++; else if (a.length < b.length) j++; else { i++; j++; }
  }
  return d + (a.length - i) + (b.length - j) <= 1;
}

function search(list, q) {
  const qn = norm(q); const toks = qn.split(" ").filter(Boolean);
  if (!toks.length) return [];
  const seenSet = seenCdSet();
  const scoreOf = (sp, fuzzy) => {
    for (const t of toks) {
      const ok = sp.words.some((w) => w.startsWith(t) || (fuzzy && t.length >= 4 && w.length >= t.length - 1 && (lev1(w.slice(0, t.length), t) || lev1(w.slice(0, t.length + 1), t) || lev1(w.slice(0, t.length - 1), t))));
      if (!ok) return -1;
    }
    let s = 0;
    if (sp.nv.startsWith(qn) || sp.ns.startsWith(qn)) s += 50;
    if (sp.words[0].startsWith(toks[0])) s += 20;
    if (sp.vern) s += 15;
    if (seenSet.has(sp.cd)) s += 10;
    s -= sp.v1.length / 20;
    return s;
  };
  for (const fuzzy of [false, true]) {
    const res = [];
    for (const sp of list) { const s = scoreOf(sp, fuzzy); if (s >= 0) res.push([s, sp]); }
    if (res.length) return res.sort((a, b) => b[0] - a[0]).slice(0, 60).map((x) => x[1]);
  }
  return [];
}

/* ------------------------------------------------------------------ données locales */
const yearRows = (y = S.year) => S.rows.filter((r) => r.annee === y);
const seenCdSet = () => new Set(yearRows(new Date(S.form.date || todayISO()).getFullYear()).map((r) => r.cd_ref));
const findRow = (annee, cd) => S.rows.find((r) => r.annee === annee && r.cd_ref === cd);

// lignes "espèce × année" (1re et dernière observation), recalculées depuis les observations
function rebuildRows() {
  const m = new Map();
  for (const o of S.obs) {
    const annee = +o.date.slice(0, 4); const k = key(annee, o.cd_ref); let r = m.get(k);
    if (!r) {
      m.set(k, { annee, cd_ref: o.cd_ref, nom_sci: o.nom_sci, nom_vern: o.nom_vern, categorie: o.categorie, n: 1,
        premiere_date: o.date, premiere_dept: o.dept || null, premiere_lieu: o.lieu || null,
        derniere_date: o.date, derniere_dept: o.dept || null, derniere_lieu: o.lieu || null });
      continue;
    }
    r.n++;
    if (o.date < r.premiere_date) Object.assign(r, { premiere_date: o.date, premiere_dept: o.dept || null, premiere_lieu: o.lieu || null });
    if (o.date > r.derniere_date) Object.assign(r, { derniere_date: o.date, derniere_dept: o.dept || null, derniere_lieu: o.lieu || null });
  }
  S.rows = [...m.values()];
}
rebuildRows();

const sameObs = (a, b) => a.cd_ref === b.cd_ref && a.date === b.date && (a.dept || "") === (b.dept || "");
const obsOf = (annee, cd) => S.obs.filter((o) => o.cd_ref === cd && +o.date.slice(0, 4) === annee).sort((a, b) => b.date.localeCompare(a.date));

// même logique que la fonction SQL enregistrer_observation : une seule observation par espèce, jour et département
function mergeObs(o) {
  const annee = +o.date.slice(0, 4);
  const before = findRow(annee, o.cd_ref);
  const obs = { cd_ref: o.cd_ref, date: o.date, dept: o.dept || "", lieu: o.lieu || null, nom_sci: o.nom_sci, nom_vern: o.nom_vern, categorie: o.categorie };
  const dup = S.obs.find((x) => sameObs(x, obs));
  if (dup) { if (obs.lieu) dup.lieu = obs.lieu; } else S.obs.push(obs);
  const kind = dup ? "dup" : !before ? "new" : o.date < before.premiere_date ? "first" : o.date > before.derniere_date ? "last" : "between";
  rebuildRows();
  return { r: findRow(annee, o.cd_ref), kind };
}

function rememberLieu(dept, lieu) {
  if (!lieu) return;
  const l = S.lieux.find((x) => x.dept === (dept || "") && x.lieu === lieu);
  if (l) { l.nb++; l.dernier = new Date().toISOString(); } else S.lieux.push({ dept: dept || "", lieu, nb: 1, dernier: new Date().toISOString() });
}

function lieuSuggestions(dept, q) {
  const qn = norm(q);
  return S.lieux
    .filter((l) => !qn || norm(l.lieu).includes(qn))
    .filter((l) => l.lieu !== q)
    .sort((a, b) => (qn ? norm(b.lieu).startsWith(qn) - norm(a.lieu).startsWith(qn) : 0)
      || (b.dept === dept) - (a.dept === dept) || (b.dernier || "").localeCompare(a.dernier || "") || b.nb - a.nb)
    .filter((l, i, arr) => arr.findIndex((x) => x.lieu === l.lieu) === i)
    .slice(0, 6);
}

/* ------------------------------------------------------------------ Supabase (API REST, sans dépendance) */
const SB = {
  ok: () => !!(CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY),
  async raw(path, { method = "GET", body, token, headers = {} } = {}) {
    const h = { apikey: CONFIG.SUPABASE_ANON_KEY, "Content-Type": "application/json", ...headers };
    if (token) h.Authorization = "Bearer " + token;
    const r = await fetch(CONFIG.SUPABASE_URL.replace(/\/$/, "") + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    const data = txt ? JSON.parse(txt) : null;
    if (!r.ok) throw new Error((data && (data.msg || data.message || data.error_description || data.error)) || `Erreur ${r.status}`);
    return data;
  },
  setSession(d) {
    S.session = { access_token: d.access_token, refresh_token: d.refresh_token,
      expires_at: d.expires_at || Math.floor(Date.now() / 1000) + (+d.expires_in || 3600), email: d.user?.email || S.session?.email };
    save();
  },
  async token() {
    if (!S.session) throw new Error("non connecté");
    if (S.session.expires_at - 60 < Date.now() / 1000) {
      const d = await SB.raw("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: S.session.refresh_token } });
      SB.setSession(d);
    }
    return S.session.access_token;
  },
  async api(path, opts = {}) { return SB.raw(path, { ...opts, token: await SB.token() }); },
  sendCode: (email) => SB.raw(`/auth/v1/otp?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, { method: "POST", body: { email, create_user: true } }),
  async verify(email, token) { const d = await SB.raw("/auth/v1/verify", { method: "POST", body: { type: "email", email, token } }); SB.setSession(d); },
  async login(email, password) { const d = await SB.raw("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } }); SB.setSession(d); },
  setPassword: (password) => SB.api("/auth/v1/user", { method: "PUT", body: { password } }),
};

async function fetchAll(path) { // l'API renvoie au plus 1000 lignes par appel
  const out = [];
  for (let from = 0; ; from += 1000) {
    const page = await SB.api(`${path}&limit=1000&offset=${from}`);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

let syncing = false;
async function sync() {
  if (!SB.ok()) return setSync("off", "Supabase non configuré");
  if (!S.session) return setSync(S.outbox.length ? "pending" : "off", "Non connecté");
  if (!navigator.onLine) return setSync(S.outbox.length ? "pending" : "ok", "Hors ligne");
  if (syncing) return;
  syncing = true;
  try {
    while (S.outbox.length) {
      const op = S.outbox[0];
      if (op.t === "obs") {
        await SB.api("/rest/v1/rpc/enregistrer_observation", { method: "POST", body: {
          p_cd_ref: op.cd_ref, p_nom_sci: op.nom_sci, p_nom_vern: op.nom_vern, p_categorie: op.categorie,
          p_date: op.date, p_dept: op.dept || "", p_lieu: op.lieu || "" } });
      } else if (op.t === "delobs" || op.t === "del") { // "del" : ancienne version (espèce entière)
        await SB.api("/rest/v1/rpc/supprimer_observations", { method: "POST", body: {
          p_annee: op.annee, p_cd_ref: op.cd_ref, p_date: op.date || null, p_dept: op.date ? op.dept || "" : null } });
      } // "set" (ancienne version) : abandonné, remplacé par la suppression d'une observation
      S.outbox.shift(); save();
    }
    const [obs, lieux] = await Promise.all([
      fetchAll("/rest/v1/observations?select=cd_ref,date,dept,lieu,nom_sci,nom_vern,categorie&order=date,cd_ref,dept"),
      SB.api("/rest/v1/lieux?select=dept,lieu,nb,dernier"),
    ]);
    if (!S.outbox.length) { S.obs = obs; S.lieux = lieux; rebuildRows(); save(); }
    setSync("ok", "Synchronisé à " + new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }));
    if ((S.tab !== "saisir" || !S.chosen) && !(S.tab === "annee" && document.activeElement?.id === "yq")) render();
  } catch (e) {
    if (/JWT|token|refresh/i.test(e.message) && /invalid|expired|not found/i.test(e.message)) { S.session = null; save(); }
    setSync("err", "Erreur de synchronisation : " + e.message);
  } finally { syncing = false; }
}
function setSync(state, msg) {
  S.syncState = state; S.syncMsg = msg;
  const dot = $("#sync-dot"); dot.className = "sync-dot " + state; dot.title = msg;
  if (S.tab === "reglages") renderReglages();
}
function queue(op) { S.outbox.push(op); save(); setSync("pending", "En attente d'envoi"); sync(); }

/* ------------------------------------------------------------------ toast */
let toastT;
function toast(msg, fete = false) {
  const t = $("#toast"); t.textContent = msg; t.className = "toast show" + (fete ? " fete" : "");
  clearTimeout(toastT); toastT = setTimeout(() => (t.className = "toast"), 2600);
}

/* ------------------------------------------------------------------ rendu */
const main = $("#main");
function render() {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === S.tab));
  $("#year-badge").textContent = S.tab === "annee" ? S.year : "";
  if (S.tab === "saisir") renderSaisir();
  else if (S.tab === "annee") renderAnnee();
  else if (S.tab === "bilan") renderBilan();
  else renderReglages();
}

function crumbs(extra) {
  const nodes = S.path.map((id) => S.nodes[id]);
  let h = `<div class="crumbs"><button data-act="home">Début</button>`;
  nodes.forEach((n, i) => {
    h += `<span class="sep">›</span>`;
    h += i === nodes.length - 1 && !extra ? `<span class="here">${esc(n.label)}</span>` : `<button data-act="goto" data-i="${i}">${esc(n.label)}</button>`;
  });
  if (extra) h += `<span class="sep">›</span><span class="here">${esc(extra)}</span>`;
  return h + `</div>`;
}

function tile(n, big = false) {
  return `<button class="tile" data-act="open" data-id="${n.id}"><span class="ic">${n.icon || ""}</span><span><div class="lb">${esc(n.label)}</div>${n.hint ? `<div class="hint">${esc(n.hint)}</div>` : ""}</span></button>`;
}

async function renderSaisir() {
  if (!S.index) { main.innerHTML = `<p class="empty">Chargement…</p>`; return; }
  if (S.chosen) return renderForm();
  const cur = S.path.length ? S.nodes[S.path.at(-1)] : null;
  if (!cur) {
    main.innerHTML = `<img src="icons/rat.png" alt="" class="home-rat"><h2 style="text-align:center">Qu'avez-vous observé ?</h2><div class="grid big">${S.index.tree.map((n) => tile(n, true)).join("")}</div>`;
    return;
  }
  if (cur.children) {
    main.innerHTML = crumbs() + `<div class="grid">${cur.children.map((n) => tile(n)).join("")}</div>
      <div class="scope" style="margin-top:14px"><button class="btn sec small" data-act="searchall">🔎 Chercher dans tous les ${esc(rootOf(cur).label.toLowerCase())}</button></div>`;
    return;
  }
  // feuille : recherche
  const root = rootOf(cur);
  main.innerHTML = crumbs() + `
    <div class="search">
      <input id="q" class="input" type="search" inputmode="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
        placeholder="Nom français ou latin…" value="${esc(S.query)}">
      <label class="scope"><input type="checkbox" id="scope" ${S.scopeAll ? "checked" : ""}> Chercher dans tous les ${esc(root.label.toLowerCase())}</label>
    </div>
    <ul class="list" id="results"></ul>`;
  const q = $("#q");
  q.addEventListener("input", () => { S.query = q.value; updateResults(); });
  $("#scope").addEventListener("change", (e) => { S.scopeAll = e.target.checked; updateResults(); q.focus(); });
  if (!matchMedia("(hover: none)").matches || !S.query) q.focus({ preventScroll: true });
  updateResults();
}

let resultsToken = 0;
async function updateResults() {
  const cur = S.nodes[S.path.at(-1)]; if (!cur) return;
  const tok = ++resultsToken;
  const scope = S.scopeAll ? rootOf(cur) : cur;
  const box = $("#results"); if (!box) return;
  if (!S.lists[leavesOf(scope)[0].id]) box.innerHTML = `<li class="muted" style="padding:12px 4px">Chargement de la liste…</li>`;
  const list = await speciesFor(scope);
  if (tok !== resultsToken || !$("#results")) return;
  const annee = +(S.form.date || todayISO()).slice(0, 4);
  const seen = new Map(yearRows(annee).map((r) => [r.cd_ref, r]));
  let items, head = "";
  if (S.query.trim()) {
    items = search(list, S.query);
    if (!items.length) { box.innerHTML = `<li class="empty">Aucune espèce trouvée${S.scopeAll ? "" : " dans cette catégorie.<br>Essayez « Chercher dans tous les " + esc(rootOf(cur).label.toLowerCase()) + " »"}.</li>`; return; }
  } else {
    const ids = new Set(list.map((s) => s.cd));
    const seenHere = yearRows(annee).filter((r) => ids.has(r.cd_ref)).sort((a, b) => b.derniere_date.localeCompare(a.derniere_date));
    const bycd = new Map(list.map((s) => [s.cd, s]));
    items = seenHere.map((r) => bycd.get(r.cd_ref)).filter(Boolean).slice(0, 40);
    head = `<li class="section-title">${items.length ? `Déjà vues en ${annee} (${seenHere.length})` : `${list.length.toLocaleString("fr-FR")} espèces dans cette liste — tapez un nom`}</li>`;
  }
  box.innerHTML = head + items.map((sp) => {
    const r = seen.get(sp.cd);
    return `<li><button class="sp" data-act="choose" data-cd="${sp.cd}">
      <span class="txt"><div class="v">${esc(sp.v1 || sp.sci)}</div><div class="s">${sp.v1 ? esc(sp.sci) + " · " : ""}<span class="f">${esc(sp.fam)}</span></div></span>
      ${r ? `<span class="seen">✓ ${fmtDate(r.derniere_date)}</span>` : ""}</button></li>`;
  }).join("");
}

function renderForm() {
  const sp = S.chosen;
  const annee = +S.form.date.slice(0, 4);
  const r = findRow(annee, sp.cd);
  main.innerHTML = crumbs(sp.v1 || sp.sci) + `
    <div class="card chosen compact">
      <div class="v">${esc(sp.v1 || sp.sci)}</div>
      <div class="s">${esc(sp.sci)}${sp.fam ? " · " + esc(sp.fam) : ""}</div>
      <div class="info">${r ? `Déjà vue en ${annee} : 1<sup>re</sup> le ${fmtDate(r.premiere_date)}${r.derniere_date !== r.premiere_date ? `, dern. le ${fmtDate(r.derniere_date)}` : ""} · ${r.n} obs.` : `🌟 Pas encore vue en ${annee}`}</div>
    </div>
    <div class="card form">
      <div class="row-dd">
        <div><label class="fld" for="f-date">Date</label>
          <input id="f-date" class="input" type="date" value="${S.form.date}" max="${todayISO()}"></div>
        <div><label class="fld" for="f-dept">Département</label>
          <select id="f-dept" class="input">
            <option value="">—</option>
            ${DEPARTEMENTS.map(([c, n]) => `<option value="${c}" ${c === S.form.dept ? "selected" : ""}>${c} - ${esc(n)}</option>`).join("")}
          </select></div>
      </div>
      <label class="fld" for="f-lieu">Lieu <span style="opacity:.7">(facultatif)</span></label>
      <input id="f-lieu" class="input" type="text" autocomplete="off" placeholder="ex. Bois de Saint-Gobain" value="${esc(S.form.lieu)}">
      <ul class="sugg" id="sugg"></ul>
    </div>
    <div class="form-actions">
      <button class="btn sec" data-act="back">‹ Espèce</button>
      <button class="btn" data-act="save">Enregistrer</button>
    </div>`;
  const lieu = $("#f-lieu");
  const refresh = () => {
    $("#sugg").innerHTML = lieuSuggestions(S.form.dept, S.form.lieu).map((l) =>
      `<li><button data-act="lieu" data-v="${esc(l.lieu)}">${esc(l.lieu)}${l.dept && l.dept !== S.form.dept ? ` <small>(${l.dept})</small>` : ""}</button></li>`).join("");
  };
  lieu.addEventListener("input", () => { S.form.lieu = lieu.value; refresh(); });
  $("#f-dept").addEventListener("change", (e) => { S.form.dept = e.target.value; refresh(); });
  $("#f-date").addEventListener("change", (e) => { S.form.date = e.target.value || todayISO(); renderForm(); });
  refresh();
  window.scrollTo(0, 0);
}

function doSave() {
  const sp = S.chosen; const f = S.form;
  if (!f.date) return toast("Indiquez une date");
  const o = { t: "obs", cd_ref: sp.cd, nom_sci: sp.sci, nom_vern: sp.v1 || null, categorie: sp.cat, date: f.date, dept: f.dept, lieu: f.lieu.trim() };
  const { r, kind } = mergeObs(o);
  rememberLieu(f.dept, o.lieu);
  S.prefs.dept = f.dept;
  queue(o);
  const nom = sp.v1 || sp.sci; const annee = r.annee;
  if (kind === "new") toast(`🎉 ${nom} : nouvelle espèce ${annee} (n° ${yearRows(annee).length})`, true);
  else if (kind === "first") toast(`${nom} : première observation avancée au ${fmtDate(f.date)}`);
  else if (kind === "last") toast(`${nom} : dernière observation mise à jour`);
  else if (kind === "dup") toast(`${nom} : déjà notée ce jour-là dans ce département`);
  else toast(`${nom} : observation ajoutée (${r.n} en ${annee})`);
  S.chosen = null; S.query = ""; S.form.lieu = "";
  // on reste dans la même catégorie pour enchaîner les saisies
  render();
}

/* -------- Mon année */
function renderAnnee() {
  const years = [...new Set([new Date().getFullYear(), ...S.rows.map((r) => r.annee)])].sort((a, b) => b - a);
  const rows = yearRows();
  const leafToTop = (cat) => { const n = S.nodes[cat]; if (!n) return null; const p = pathOf(n); return p; };
  // filtres : Tout, Animaux, Végétaux puis groupes de 2e niveau présents
  const counts = {};
  rows.forEach((r) => { const p = leafToTop(r.categorie) || []; p.forEach((n) => (counts[n.id] = (counts[n.id] || 0) + 1)); });
  const chips = [["tout", "Tout", rows.length]];
  S.index?.tree.forEach((root) => {
    if (counts[root.id]) chips.push([root.id, root.label, counts[root.id]]);
    root.children.forEach((c) => counts[c.id] && chips.push([c.id, `${c.icon || ""} ${c.label}`, counts[c.id]]));
  });
  if (!chips.some((c) => c[0] === S.filter)) S.filter = "tout";
  let list = rows.filter((r) => S.filter === "tout" || (leafToTop(r.categorie) || []).some((n) => n.id === S.filter));
  if (S.yquery.trim()) { const q = norm(S.yquery); list = list.filter((r) => norm(r.nom_vern + " " + r.nom_sci).includes(q)); }
  list.sort(S.sort === "az" ? (a, b) => (a.nom_vern || a.nom_sci).localeCompare(b.nom_vern || b.nom_sci, "fr")
    : S.sort === "premiere" ? (a, b) => b.premiere_date.localeCompare(a.premiere_date)
    : (a, b) => b.derniere_date.localeCompare(a.derniere_date));
  const lieuTxt = (d, l) => [d ? deptLabel(d) : "", l || ""].filter(Boolean).join(" · ");

  main.innerHTML = `${S.session ? "" : `<p class="note warn">Vous n'êtes pas connectée sur ce navigateur : seules les observations faites ici apparaissent. Connectez-vous dans Réglages pour tout retrouver.</p>`}
    <div class="yearsel">
      <div class="stats"><span class="n">${rows.length}</span><span class="muted">espèce${rows.length > 1 ? "s" : ""} en ${S.year}</span></div>
      <select id="y" class="input">${years.map((y) => `<option ${y === S.year ? "selected" : ""}>${y}</option>`).join("")}</select>
    </div>
    <div class="chips">${chips.map(([id, lb, n]) => `<button class="chip ${S.filter === id ? "on" : ""}" data-act="filter" data-id="${id}">${esc(lb)} · ${n}</button>`).join("")}</div>
    <div class="row2">
      <input id="yq" class="input" type="search" placeholder="Filtrer…" value="${esc(S.yquery)}" style="height:44px">
      <select id="sort" class="input" style="height:44px;background-position:calc(100% - 20px) 19px, calc(100% - 15px) 19px">
        <option value="recent" ${S.sort === "recent" ? "selected" : ""}>Vues récemment</option>
        <option value="premiere" ${S.sort === "premiere" ? "selected" : ""}>Nouvelles espèces</option>
        <option value="az" ${S.sort === "az" ? "selected" : ""}>A → Z</option>
      </select>
    </div>
    ${list.length ? `<ul class="list" style="margin-top:6px">${list.map((r) => `
      <li><button class="sp obs" data-act="detail" data-cd="${r.cd_ref}">
        <span class="txt"><div class="v">${esc(r.nom_vern || r.nom_sci)}</div>
        <div class="d">1<sup>re</sup> <b>${fmtDate(r.premiere_date)}</b>${lieuTxt(r.premiere_dept, r.premiere_lieu) ? " · " + esc(lieuTxt(r.premiere_dept, r.premiere_lieu)) : ""}</div>
        ${r.derniere_date !== r.premiere_date ? `<div class="d">Dern. <b>${fmtDate(r.derniere_date)}</b>${lieuTxt(r.derniere_dept, r.derniere_lieu) ? " · " + esc(lieuTxt(r.derniere_dept, r.derniere_lieu)) : ""}</div>` : ""}
        </span><span class="f">${esc(S.nodes[r.categorie]?.icon || "")}</span></button></li>`).join("")}</ul>`
      : `<p class="empty">${rows.length ? "Aucune espèce ne correspond." : "Aucune observation pour " + S.year + ".<br>Ajoutez-en depuis l'onglet Saisir."}</p>`}
    <button class="btn sec small" data-act="csv">⬇ Exporter ${S.year} en CSV</button>`;
  $("#y").addEventListener("change", (e) => { S.year = +e.target.value; S.filter = "tout"; render(); });
  $("#sort").addEventListener("change", (e) => { S.sort = e.target.value; renderAnnee(); });
  const yq = $("#yq"); yq.addEventListener("input", () => { S.yquery = yq.value; const pos = yq.selectionStart; renderAnnee(); const n = $("#yq"); n.focus(); n.setSelectionRange(pos, pos); });
  if (S.detail) renderDetail();
}

function renderDetail() {
  const r = findRow(S.year, S.detail); if (!r) { S.detail = null; return renderAnnee(); }
  const cat = S.nodes[r.categorie];
  const list = obsOf(S.year, r.cd_ref);
  main.innerHTML = `<div class="crumbs"><button data-act="closedetail">‹ Mon année ${S.year}</button></div>
    <div class="card chosen"><div class="v">${esc(r.nom_vern || r.nom_sci)}</div><div class="s">${esc(r.nom_sci)}</div>
    <div class="muted" style="font-size:13px;margin-top:4px">${cat ? esc(pathOf(cat).map((n) => n.label).join(" › ")) : ""} · TAXREF ${r.cd_ref}</div></div>
    <div class="card"><div class="section-title" style="margin-top:0">${list.length} observation${list.length > 1 ? "s" : ""} en ${S.year}</div>
      <ul class="obslist">${list.map((o, i) => `<li><span><b>${fmtDate(o.date, true)}</b><br><span class="muted">${esc([deptLabel(o.dept), o.lieu].filter(Boolean).join(" · ") || "lieu non précisé")}</span></span>
        <button class="x" data-act="delobs" data-i="${i}" data-confirm="0" aria-label="Supprimer cette observation">✕</button></li>`).join("")}</ul>
    <button class="btn small" data-act="again">＋ Nouvelle observation de cette espèce</button>
    <button class="btn danger small" data-act="delete" data-confirm="0">Retirer l'espèce de ${S.year}</button></div>`;
  window.scrollTo(0, 0);
}

function downloadCSV(name, cols, rows) {
  const cell = (v) => { v = v == null ? "" : String(v); return /[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  const lines = [cols.join(";"), ...rows.map((r) => r.map(cell).join(";"))];
  const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportObsCSV() {
  const rows = S.obs.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.nom_vern || a.nom_sci).localeCompare(b.nom_vern || b.nom_sci, "fr"))
    .map((o) => [o.date, S.nodes[o.categorie]?.label || o.categorie, o.nom_vern, o.nom_sci, o.cd_ref, deptLabel(o.dept), o.lieu]);
  downloadCSV("observations_detail.csv", ["date", "categorie", "nom_vernaculaire", "nom_scientifique", "cd_ref_taxref", "departement", "lieu"], rows);
}

function exportCSV(year) {
  const cols = ["annee", "categorie", "nom_vernaculaire", "nom_scientifique", "cd_ref_taxref", "premiere_date", "premiere_departement", "premiere_lieu", "derniere_date", "derniere_departement", "derniere_lieu"];
  const rows = (year ? yearRows(year) : S.rows).slice().sort((a, b) => a.annee - b.annee || a.premiere_date.localeCompare(b.premiere_date));
  const cell = (v) => { v = v == null ? "" : String(v); return /[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  const lines = [cols.join(";"), ...rows.map((r) => [r.annee, S.nodes[r.categorie]?.label || r.categorie, r.nom_vern, r.nom_sci, r.cd_ref,
    r.premiere_date, deptLabel(r.premiere_dept), r.premiere_lieu, r.derniere_date, deptLabel(r.derniere_dept), r.derniere_lieu].map(cell).join(";"))];
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = `observations_${year || "toutes_annees"}.csv`; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* -------- Bilan */
const MOIS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const MOIS_C = ["jan", "fév", "mar", "avr", "mai", "juin", "juil", "août", "sep", "oct", "nov", "déc"];
const MOIS_L = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const YEAR_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const MAP_COLORS = ["#c7e9c0", "#a1d99b", "#74c476", "#31a354", "#006d2c"]; // vert, du plus clair (peu) au plus foncé (beaucoup)
const plural = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;

/* Les couleurs des graphiques sont peintes dans des images (PNG) : le « mode sombre » forcé de certains
   navigateurs (Samsung Internet…) recolore le HTML et le SVG, mais laisse les images intactes. */
const isDark = () => matchMedia("(prefers-color-scheme: dark)").matches;
const swatchCache = {};
function swatch(color) {
  if (!swatchCache[color]) {
    const c = document.createElement("canvas"); c.width = c.height = 36;
    const x = c.getContext("2d"); x.fillStyle = color; x.beginPath(); x.roundRect(0, 0, 36, 36, 8); x.fill();
    swatchCache[color] = c.toDataURL("image/png");
  }
  return `<img class="sw" src="${swatchCache[color]}" alt="">`;
}
function paintMap(img, fills, sel) {
  const [, , W, H] = VIEWBOX.split(" ").map(Number);
  const c = document.createElement("canvas"); c.width = W; c.height = Math.ceil(H);
  const x = c.getContext("2d"); x.lineJoin = "round";
  const layer = (paths) => {
    const P = Object.entries(paths).map(([code, d]) => [code, new Path2D(d)]);
    x.globalCompositeOperation = "source-over";
    for (const [code, p] of P) { x.fillStyle = fills(code); x.fill(p); }
    x.globalCompositeOperation = "destination-out"; x.lineWidth = 2.2;   // frontières transparentes
    for (const [, p] of P) x.stroke(p);
    x.globalCompositeOperation = "source-over";
    for (const [code, p] of P) if (code === sel) { x.strokeStyle = "#e07b1f"; x.lineWidth = 6; x.stroke(p); }
  };
  layer(PATHS);
  x.strokeStyle = "rgba(150,145,128,.8)"; x.lineWidth = 2;
  x.beginPath(); x.roundRect(INSET.x, INSET.y, INSET.w, INSET.h, 8); x.stroke();
  layer(INSET_PATHS);
  img.src = c.toDataURL("image/png");
}
function paintBars(img, W, H, draw) {
  const k = 3, c = document.createElement("canvas"); c.width = W * k; c.height = H * k;
  const x = c.getContext("2d"); x.scale(k, k); draw(x);
  img.src = c.toDataURL("image/png");
}

function groupOptions() {
  // groupes présents dans les observations, dans l'ordre de l'arborescence
  const taxa = {};
  for (const r of S.rows) for (const n of pathOf(S.nodes[r.categorie] || { parent: null }).filter((x) => x.id))
    (taxa[n.id] ||= new Set()).add(r.cd_ref);
  const out = [["tout", "Tous les groupes", new Set(S.rows.map((r) => r.cd_ref)).size, 0]];
  const walk = (nodes, depth) => nodes.forEach((n) => {
    if (taxa[n.id] || n.id === S.bFilter) out.push([n.id, n.label, taxa[n.id]?.size || 0, depth]);
    if (n.children && taxa[n.id]) walk(n.children, depth + 1);
  });
  if (S.index) walk(S.index.tree, 0);
  return out;
}

function renderBilan() {
  if (!S.index) { main.innerHTML = `<p class="empty">Chargement…</p>`; return; }
  const opts = groupOptions();
  if (!opts.some((o) => o[0] === S.bFilter)) S.bFilter = "tout";
  const leaves = S.bFilter === "tout" ? null : new Set(leavesOf(S.nodes[S.bFilter]).map((n) => n.id));
  const obs = S.obs.filter((o) => !leaves || leaves.has(o.categorie));
  const allYears = [...new Set(S.obs.map((o) => +o.date.slice(0, 4)))].sort();
  const years = allYears.slice(-YEAR_COLORS.length);               // au plus 8 années sur le graphique
  const colorOf = (y) => YEAR_COLORS[allYears.indexOf(y) % YEAR_COLORS.length];
  if (S.bYear !== "all" && !allYears.includes(+S.bYear)) S.bYear = "all";

  /* carte : nombre d'espèces différentes par département */
  const mapObs = S.bYear === "all" ? obs : obs.filter((o) => +o.date.slice(0, 4) === +S.bYear);
  const byDept = {};
  for (const o of mapObs) if (o.dept) (byDept[o.dept] ||= new Map()).set(o.cd_ref, o.nom_vern || o.nom_sci);
  const counts = Object.fromEntries(Object.entries(byDept).map(([d, m]) => [d, m.size]));
  const max = Math.max(0, ...Object.values(counts));
  const nb = Math.min(MAP_COLORS.length, max);
  const edges = []; // bornes hautes de chaque classe
  for (let i = 1; i <= nb; i++) { const e = Math.ceil((max * i) / nb); if (!edges.includes(e)) edges.push(e); }
  const colors = edges.map((_, i) => MAP_COLORS[edges.length === 1 ? MAP_COLORS.length - 1 : Math.round((i * (MAP_COLORS.length - 1)) / (edges.length - 1))]);
  const fillOf = (d) => { const n = counts[d] || 0; if (!n) return "rgba(150,145,128,.32)"; /* gris translucide : lisible sur fond clair ou sombre */ return colors[edges.findIndex((e) => n <= e)]; };
  const dpath = (code, d) => `<path d="${d}" data-act="bdept" data-d="${code}"><title>${esc(deptLabel(code))} : ${plural(counts[code] || 0, "espèce")}</title></path>`;
  const sel = S.bDept && Object.keys(PATHS).includes(S.bDept) ? S.bDept : null;
  const selNames = sel && byDept[sel] ? [...byDept[sel].values()].sort((a, b) => a.localeCompare(b, "fr")) : [];
  const legend = edges.map((e, i) => { const lo = i ? edges[i - 1] + 1 : 1; return `<span>${swatch(colors[i])}${lo === e ? e : lo + "–" + e}</span>`; }).join("");
  const unknownDept = new Set(mapObs.filter((o) => !o.dept).map((o) => o.cd_ref)).size;

  const carte = `
    <div class="card">
      <div class="card-head"><div class="section-title" style="margin:0">Espèces par département</div>
        <select id="b-year" class="input mini">
          <option value="all" ${S.bYear === "all" ? "selected" : ""}>Toutes les années</option>
          ${allYears.slice().reverse().map((y) => `<option value="${y}" ${+S.bYear === y ? "selected" : ""}>${y}</option>`).join("")}
        </select></div>
      <div class="viz"><img id="map-img" alt="Carte du nombre d'espèces par département">
        <svg class="hit" viewBox="${VIEWBOX}">
          ${Object.entries(PATHS).map(([c, d]) => dpath(c, d)).join("")}
          ${Object.entries(INSET_PATHS).map(([c, d]) => dpath(c, d)).join("")}
          <text x="${INSET.x}" y="${INSET.y + INSET.h + 28}" class="encart-lb">Paris et petite couronne</text>
        </svg></div>
      ${max ? `<div class="legende"><span class="muted">espèces :</span>${legend}</div>` : `<p class="note" style="text-align:center">Aucune observation avec un département pour ce choix.</p>`}
      ${sel ? `<div class="dept-info"><b>${esc(deptLabel(sel))}</b> : ${plural(counts[sel] || 0, "espèce")}${S.bYear === "all" ? "" : " en " + S.bYear}
         ${selNames.length ? `<details><summary>Voir les espèces</summary><p class="note">${selNames.map(esc).join(", ")}</p></details>` : ""}</div>`
        : `<p class="note" style="text-align:center;margin:6px 0 0">Touchez un département pour le détail.</p>`}
      ${unknownDept ? `<p class="note" style="margin:6px 0 0">${plural(unknownDept, "espèce")} sans département ne figure${unknownDept > 1 ? "nt" : ""} pas sur la carte.</p>` : ""}
    </div>`;

  /* graphique : nombre d'espèces différentes par mois, une barre par année */
  const perMonth = {}; const perYear = {};
  for (const o of obs) {
    const y = +o.date.slice(0, 4); if (!years.includes(y)) continue;
    const m = +o.date.slice(5, 7) - 1;
    ((perMonth[y] ||= Array.from({ length: 12 }, () => new Set()))[m]).add(o.cd_ref);
    (perYear[y] ||= new Set()).add(o.cd_ref);
  }
  const val = (y, m) => perMonth[y]?.[m].size || 0;
  const vmax = Math.max(1, ...years.flatMap((y) => MOIS.map((_, m) => val(y, m))));
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500].find((s) => vmax / s <= 4) || 1000;
  const top = Math.ceil(vmax / step) * step;
  const W = 360, H = 210, L = 30, R = 6, T = 10, B = 24, pw = W - L - R, ph = H - T - B, gw = pw / 12;
  const n = Math.max(1, years.length), bw = Math.max(2, (gw - 6 - 2 * (n - 1)) / n);
  const yOf = (v) => T + ph - (v / top) * ph;
  const drawBars = (x) => { // grille, mois sélectionné et barres, peints dans l'image
    for (let v = 0; v <= top; v += step) {
      x.fillStyle = v ? "rgba(140,140,130,.35)" : "rgba(140,140,130,.9)"; x.fillRect(L, yOf(v) - 0.5, pw, 1);
    }
    if (S.bMonth != null) { x.fillStyle = "rgba(110,170,120,.22)"; x.fillRect(L + S.bMonth * gw + 1, T, gw - 2, ph); }
    MOIS.forEach((_, m) => years.forEach((y, i) => {
      const v = val(y, m); if (!v) return;
      const bx = L + m * gw + 3 + i * (bw + 2), by = yOf(v);
      x.fillStyle = colorOf(y); x.beginPath(); x.roundRect(bx, by, bw, T + ph - by, [Math.min(3, bw / 2), Math.min(3, bw / 2), 0, 0]); x.fill();
    }));
  };
  let g = "";
  for (let v = 0; v <= top; v += step) g += `<text x="${L - 5}" y="${yOf(v) + 4}" class="ax" text-anchor="end">${v}</text>`;
  MOIS.forEach((lb, m) => {
    const x0 = L + m * gw;
    g += `<text x="${x0 + gw / 2}" y="${H - 7}" class="ax" text-anchor="middle">${MOIS_C[m]}</text>`;
    g += `<rect x="${x0}" y="0" width="${gw}" height="${H}" fill="transparent" data-act="bmonth" data-m="${m}"/>`;
  });
  const monthInfo = S.bMonth != null
    ? `<div class="dept-info"><b>${MOIS_L[S.bMonth]}</b> : ${years.map((y) => `<span class="yv">${swatch(colorOf(y))}${y} : ${val(y, S.bMonth)}</span>`).join(" ")}</div>`
    : `<p class="note" style="text-align:center;margin:6px 0 0">Touchez un mois pour voir les chiffres.</p>`;
  const graph = `
    <div class="card">
      <div class="section-title" style="margin-top:0">Espèces différentes vues chaque mois</div>
      ${years.length ? `
      <div class="legende">${years.map((y) => `<span>${swatch(colorOf(y))}${y} <span class="muted">· ${plural(perYear[y]?.size || 0, "espèce")}</span></span>`).join("")}</div>
      <div class="viz graph"><img id="bars-img" alt="Nombre d'espèces par mois et par année"><svg class="hit" viewBox="0 0 ${W} ${H}">${g}</svg></div>
      ${monthInfo}
      <details class="tableau"><summary>Voir le tableau</summary>
        <table><thead><tr><th></th>${years.map((y) => `<th>${y}</th>`).join("")}</tr></thead>
        <tbody>${MOIS_L.map((lb, m) => `<tr><td>${lb}</td>${years.map((y) => `<td>${val(y, m)}</td>`).join("")}</tr>`).join("")}
        <tr class="tot"><td>Année</td>${years.map((y) => `<td>${perYear[y]?.size || 0}</td>`).join("")}</tr></tbody></table>
      </details>` : `<p class="empty">Aucune observation pour ce groupe.</p>`}
    </div>`;

  main.innerHTML = `<h2>Bilan</h2>
    <select id="b-group" class="input" style="margin-bottom:12px">
      ${opts.map(([id, lb, nbt, depth]) => `<option value="${id}" ${S.bFilter === id ? "selected" : ""}>${"\u00a0\u00a0\u00a0".repeat(depth)}${esc(lb)} (${nbt})</option>`).join("")}
    </select>
    ${S.session ? "" : `<p class="note warn">Vous n'êtes pas connectée sur ce navigateur : seules les observations faites ici sont comptées. Connectez-vous dans Réglages pour tout retrouver.</p>`}
    ${carte}${graph}`;
  paintMap($("#map-img"), fillOf, sel);
  if ($("#bars-img")) paintBars($("#bars-img"), W, H, drawBars);
  $("#b-group").addEventListener("change", (e) => { S.bFilter = e.target.value; renderBilan(); });
  $("#b-year").addEventListener("change", (e) => { S.bYear = e.target.value; renderBilan(); });
}

/* -------- Réglages */
let loginStep = { email: store.get("email", ""), sent: false, busy: false, err: "", info: "", fromLink: false };
function renderReglages() {
  if (S.tab !== "reglages") return;
  const total = S.rows.length;
  const compte = !SB.ok()
    ? `<p class="note">La base en ligne n'est pas encore configurée : vos observations sont gardées sur ce téléphone et seront envoyées dès que la connexion sera en place.</p>`
    : S.session
      ? `${loginStep.fromLink ? `<p class="note" style="color:var(--vert-2);font-size:15px"><b>Connectée ✔</b> Choisissez maintenant un mot de passe ci-dessous : il vous servira à vous connecter dans l'app installée sur votre téléphone.</p>` : ""}
         <p>Connectée : <b>${esc(S.session.email || "")}</b></p>
         <p class="note">${esc(S.syncMsg)}${S.outbox.length ? ` · ${S.outbox.length} opération(s) en attente` : ""}</p>
         <button class="btn small" data-act="sync">Synchroniser maintenant</button>
         <label class="fld" for="newpw">Définir ou changer mon mot de passe</label>
         <input id="newpw" class="input" type="password" autocomplete="new-password" placeholder="6 caractères minimum">
         <button class="btn sec small" data-act="setpw" ${loginStep.busy ? "disabled" : ""}>Enregistrer le mot de passe</button>
         ${loginStep.info ? `<p class="note" style="color:var(--vert-2)">${esc(loginStep.info)}</p>` : ""}
         ${loginStep.err ? `<p class="note" style="color:var(--rouge)">${esc(loginStep.err)}</p>` : ""}
         <button class="btn sec small" data-act="logout">Se déconnecter</button>`
      : `<p class="note">Connectez-vous pour sauvegarder vos observations en ligne et les retrouver sur tous vos appareils.</p>
         <input id="email" class="input" type="email" placeholder="adresse e-mail" value="${esc(loginStep.email)}" autocomplete="username">
         <input id="pw" class="input" style="margin-top:10px" type="password" placeholder="mot de passe" autocomplete="current-password">
         <button class="btn small" data-act="login" ${loginStep.busy ? "disabled" : ""}>Se connecter</button>
         ${loginStep.err ? `<p class="note" style="color:var(--rouge)">${esc(loginStep.err)}</p>` : ""}
         ${loginStep.info ? `<p class="note" style="color:var(--vert-2)">${esc(loginStep.info)}</p>` : ""}
         <div class="section-title">Pas encore de mot de passe ?</div>
         <p class="note">Recevez un lien par e-mail, ouvrez-le : vous serez connectée dans le navigateur et pourrez y choisir un mot de passe.</p>
         <button class="btn sec small" data-act="sendcode" ${loginStep.busy ? "disabled" : ""}>Recevoir un lien de connexion</button>
         ${loginStep.sent ? `<input id="code" class="input" style="margin-top:10px;letter-spacing:4px" inputmode="numeric" autocomplete="one-time-code" placeholder="code (si l'e-mail en contient un)">
            <button class="btn sec small" data-act="verify" ${loginStep.busy ? "disabled" : ""}>Valider le code</button>` : ""}
         ${S.outbox.length ? `<p class="note">${S.outbox.length} observation(s) enregistrée(s) sur ce téléphone, en attente d'envoi.</p>` : ""}`;
  main.innerHTML = `<h2>Réglages</h2>
    <div class="card"><div class="section-title" style="margin-top:0">Compte et sauvegarde</div>${compte}</div>
    <div class="card"><div class="section-title" style="margin-top:0">Données</div>
      <p class="note">${S.obs.length} observation(s), ${total} espèce(s) × année sur cet appareil.</p>
      <button class="btn sec small" data-act="csvall">⬇ Exporter le résumé par espèce (CSV)</button>
      <button class="btn sec small" data-act="csvobs">⬇ Exporter toutes les observations (CSV)</button></div>
    <div class="card"><div class="section-title" style="margin-top:0">Référentiel</div>
      <p class="note">TAXREF v${esc(S.index?.version || "?")} (MNHN), espèces présentes en France métropolitaine. Liste préparée le ${esc(S.index?.generated || "?")}.</p></div>`;
}

/* ------------------------------------------------------------------ événements */
document.addEventListener("click", async (e) => {
  const tabBtn = e.target.closest("[data-tab]");
  if (tabBtn) {
    const t = tabBtn.dataset.tab;
    if (t === S.tab && t === "saisir") { S.path = []; S.chosen = null; S.query = ""; }
    if (t === "annee" && S.tab !== "annee") S.detail = null;
    if (t === "bilan") S.bMonth = null;
    S.tab = t; render(); window.scrollTo(0, 0); return;
  }
  const el = e.target.closest("[data-act]"); if (!el) return;
  const act = el.dataset.act;
  switch (act) {
    case "home": S.path = []; S.chosen = null; S.query = ""; S.scopeAll = false; render(); break;
    case "goto": S.path = S.path.slice(0, +el.dataset.i + 1); S.chosen = null; S.query = ""; render(); break;
    case "open": S.path.push(el.dataset.id); S.query = ""; S.scopeAll = false; render(); window.scrollTo(0, 0); break;
    case "searchall": {
      const cur = S.nodes[S.path.at(-1)]; const first = leavesOf(cur)[0];
      S.path = pathOf(first).map((n) => n.id); S.scopeAll = true; S.query = ""; render(); break;
    }
    case "choose": {
      const cur = S.nodes[S.path.at(-1)];
      const list = await speciesFor(S.scopeAll ? rootOf(cur) : cur);
      S.chosen = list.find((s) => s.cd === +el.dataset.cd);
      if (S.chosen && S.scopeAll) S.path = pathOf(S.nodes[S.chosen.cat]).map((n) => n.id);
      S.form.date = todayISO(); S.form.dept = S.prefs.dept || ""; S.form.lieu = "";
      render(); break;
    }
    case "back": S.chosen = null; render(); break;
    case "lieu": S.form.lieu = el.dataset.v; $("#f-lieu").value = S.form.lieu; $("#sugg").innerHTML = ""; break;
    case "save": doSave(); break;
    case "filter": S.filter = el.dataset.id; renderAnnee(); break;
    case "detail": S.detail = +el.dataset.cd; renderDetail(); break;
    case "closedetail": S.detail = null; renderAnnee(); break;
    case "again": {
      const r = findRow(S.year, S.detail); const list = await loadLeaf(r.categorie).catch(() => []);
      const sp = list.find((s) => s.cd === r.cd_ref) || { cd: r.cd_ref, sci: r.nom_sci, vern: r.nom_vern, v1: r.nom_vern, fam: "", cat: r.categorie };
      S.tab = "saisir"; S.detail = null; S.chosen = sp; S.path = S.nodes[r.categorie] ? pathOf(S.nodes[r.categorie]).map((n) => n.id) : [];
      S.form = { date: todayISO(), dept: S.prefs.dept || "", lieu: "" }; render(); break;
    }
    case "delobs": case "delete": {
      if (el.dataset.confirm === "0") { el.dataset.confirm = "1"; el.textContent = act === "delete" ? "Confirmer ?" : "Suppr. ?"; el.classList.add("armed"); return; }
      const r = findRow(S.year, S.detail);
      if (act === "delete") {
        S.obs = S.obs.filter((o) => !(o.cd_ref === r.cd_ref && +o.date.slice(0, 4) === r.annee));
        queue({ t: "delobs", annee: r.annee, cd_ref: r.cd_ref });
        S.detail = null; toast("Espèce retirée");
      } else {
        const o = obsOf(S.year, r.cd_ref)[+el.dataset.i];
        S.obs = S.obs.filter((x) => x !== o);
        queue({ t: "delobs", annee: r.annee, cd_ref: r.cd_ref, date: o.date, dept: o.dept || "" });
        toast("Observation supprimée");
      }
      rebuildRows(); save();
      if (!findRow(S.year, S.detail)) S.detail = null;
      S.detail ? renderDetail() : renderAnnee();
      break;
    }
    case "csv": exportCSV(S.year); break;
    case "csvall": exportCSV(null); break;
    case "csvobs": exportObsCSV(); break;
    case "bdept": S.bDept = S.bDept === el.dataset.d ? null : el.dataset.d; renderBilan(); break;
    case "bmonth": S.bMonth = S.bMonth === +el.dataset.m ? null : +el.dataset.m; renderBilan(); break;
    case "sync": sync(); break;
    case "logout": S.session = null; save(); setSync("off", "Non connecté"); renderReglages(); break;
    case "sendcode": {
      loginStep.email = $("#email").value.trim(); store.set("email", loginStep.email);
      if (!loginStep.email) { loginStep.err = "Indiquez votre adresse e-mail"; return renderReglages(); }
      loginStep.busy = true; loginStep.err = ""; loginStep.info = ""; renderReglages();
      try { await SB.sendCode(loginStep.email); loginStep.sent = true; loginStep.info = "E-mail envoyé : ouvrez le lien qu'il contient."; } catch (err) { loginStep.err = frErr(err.message); }
      loginStep.busy = false; renderReglages(); break;
    }
    case "login": {
      loginStep.email = $("#email").value.trim(); store.set("email", loginStep.email);
      const pw = $("#pw").value;
      if (!loginStep.email || !pw) { loginStep.err = "Indiquez votre e-mail et votre mot de passe"; return renderReglages(); }
      loginStep.busy = true; loginStep.err = ""; loginStep.info = ""; renderReglages();
      try { await SB.login(loginStep.email, pw); toast("Connectée ✔"); sync(); } catch (err) { loginStep.err = frErr(err.message); }
      loginStep.busy = false; renderReglages(); break;
    }
    case "setpw": {
      const pw = $("#newpw").value;
      if (pw.length < 6) { loginStep.err = "6 caractères minimum"; return renderReglages(); }
      loginStep.busy = true; loginStep.err = ""; loginStep.info = ""; renderReglages();
      try { await SB.setPassword(pw); loginStep.fromLink = false; loginStep.info = "Mot de passe enregistré ✔ Vous pouvez maintenant vous connecter dans l'app installée."; }
      catch (err) { loginStep.err = frErr(err.message); }
      loginStep.busy = false; renderReglages(); break;
    }
    case "verify": {
      const code = $("#code").value.replace(/\s/g, ""); if (!code) return;
      loginStep.busy = true; loginStep.err = ""; renderReglages();
      try { await SB.verify(loginStep.email, code); loginStep.sent = false; toast("Connectée ✔"); sync(); } catch (err) { loginStep.err = frErr(err.message); }
      loginStep.busy = false; renderReglages(); break;
    }
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.id === "q") { const first = $("#results .sp"); if (first) first.click(); }
  if (e.key === "Enter" && e.target.id === "f-lieu") { e.preventDefault(); e.target.blur(); }
});

/* ------------------------------------------------------------------ démarrage */
function frErr(m) {
  if (/invalid login credentials/i.test(m)) return "E-mail ou mot de passe incorrect. Si vous n'avez pas encore de mot de passe, utilisez « Recevoir un lien de connexion ».";
  if (/rate limit|security purposes|seconds/i.test(m)) return "Trop de demandes rapprochées : patientez une minute avant de réessayer.";
  if (/expired|invalid/i.test(m) && /otp|token|link/i.test(m)) return "Ce lien ou ce code a expiré. Demandez-en un nouveau.";
  if (/password/i.test(m) && /should|least|weak/i.test(m)) return "Mot de passe trop court ou trop simple.";
  if (/same.*password|different from the old/i.test(m)) return "C'est déjà votre mot de passe actuel.";
  if (/failed to fetch|network/i.test(m)) return "Pas de connexion internet.";
  return m;
}

async function readMagicLink() {
  if (!location.hash) return;
  const p = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  if (p.get("error") || p.get("error_code")) {
    S.tab = "reglages";
    loginStep.err = /expired/i.test(p.get("error_code") + p.get("error_description")) ? "Ce lien a expiré. Demandez-en un nouveau ci-dessous." : "Le lien n'a pas fonctionné : " + (p.get("error_description") || p.get("error"));
    return;
  }
  if (!p.get("access_token")) return;
  SB.setSession({ access_token: p.get("access_token"), refresh_token: p.get("refresh_token"), expires_in: p.get("expires_in"), expires_at: +p.get("expires_at") || undefined, user: { email: loginStep.email } });
  S.tab = "reglages"; loginStep.fromLink = true;
  try { const u = await SB.api("/auth/v1/user"); S.session.email = u.email; save(); } catch {}
}

async function warmCache() { // précharge toutes les listes pour l'usage hors ligne
  if (!navigator.onLine || !S.index) return;
  for (const n of Object.values(S.nodes)) if (n.file) { try { await fetch(`data/taxref/${n.file}`); } catch {} }
}

(async function start() {
  await readMagicLink();
  render();
  try { await loadIndex(); } catch { main.innerHTML = `<p class="empty">Impossible de charger la liste des espèces.<br>Vérifiez la connexion puis rechargez.</p>`; return; }
  render();
  setSync(S.outbox.length ? "pending" : "off", "");
  sync();
  window.addEventListener("online", sync);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && sync());
  if ("serviceWorker" in navigator) {
    const hadController = !!navigator.serviceWorker.controller; let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => { // nouvelle version installée : on recharge une fois
      if (hadController && !reloaded && !S.chosen) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register("sw.js").then(() => (window.requestIdleCallback || setTimeout)(warmCache, 3000)).catch(() => {});
  }
})();
