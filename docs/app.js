'use strict';

/* =====================================================================
   Maltes Kook Kist – Web-App (GitHub Pages, statisch, nur GitHub)
   - Bibliothek liegt in einem ÖFFENTLICHEN GitHub-Repo → LESEN ohne Login.
   - Nur der Besitzer loggt sich ein (GitHub classic Token, Scope "repo")
     und kann Rezepte per KI erstellen/bearbeiten/löschen + Gruppen anlegen.
   - Token nur lokal im Browser (localStorage), nur an api.github.com.
   ===================================================================== */

const GH = 'https://api.github.com';
const MISTRAL = 'https://api.mistral.ai';
const GH_API_VERSION = '2022-11-28';
const APP_REPO = '2rd7c2w7yy-gif/Rezeptbibliothek';
const LIBRARY_REPO = 'rezeptbibliothek-bibliothek'; // öffentlich!

const CATEGORIES = ['Alle', 'Suppen', 'Hauptgerichte', 'Desserts', 'Backen', 'Getränke'];
const DEVICES = [
  { id: 'free', label: 'Freies Kochen', short: 'Frei',
    prompt: 'Gerät: Freies Kochen (Herd, Topf, Pfanne – kein elektrisches Küchengerät). Formuliere alle Zubereitungsschritte als normale Herd-/Topf-Schritte ohne Gerät.' },
  { id: 'thermomix', label: 'Thermomix (TM6/TM7)', short: 'TM6/TM7',
    prompt: 'Gerät: Thermomix TM6/TM7. Formuliere die Zubereitung als TM-Schritte mit Temperatur (°C), Stufe und Zeit (z. B. „3 Min. | 120 °C | Stufe 1“).' },
  { id: 'monsieur', label: 'Lidl Monsieur Cuisine', short: 'MC',
    prompt: 'Gerät: Lidl Monsieur Cuisine (Connect). Formuliere die Zubereitung als Monsieur-Cuisine-Schritte (z. B. „Rühren“, „Dämpfen“, „Kneten“, „Garen“ mit Temperatur, Stufe und Zeit).' },
];
const deviceById = id => DEVICES.find(d => d.id === id) || DEVICES[1];

/* ---------------- State ---------------- */
const state = {
  token: localStorage.getItem('gh_token') || '',
  user: null,
  isOwner: false,
  owner: '',
  libraryFull: '',
  libraryReady: false,
  mistralKey: localStorage.getItem('mistral_key') || '',
  openaiKey: localStorage.getItem('openai_key') || '',
  recipes: [],
  groups: [],
  route: parseRoute(),
  filter: { q: '', category: 'Alle', device: 'Alle' },
  device: localStorage.getItem('rb_device') || 'thermomix',
  favorites: new Set(JSON.parse(localStorage.getItem('rb_favs') || '[]')),
  fallbackSkill: '',
  aiBusy: false,
  viewDevice: null,
  posts: {},
  postPlan: {},
  post: null,
  postBusy: false,
  lastError: '',
};

/* ---------------- Helfer ---------------- */
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const nowISO = () => new Date().toISOString();
const b64enc = s => btoa(unescape(encodeURIComponent(s)));
const b64dec = s => decodeURIComponent(escape(atob(String(s).replace(/\n/g, ''))));
const fmtDate = iso => { try { return new Date(iso).toLocaleString('de-DE'); } catch { return ''; } };
const MONTHS_DE = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
const fmtMonth = ym => { const p = String(ym || '').split('-'); const mi = parseInt(p[1], 10) - 1; return mi >= 0 && mi < 12 ? MONTHS_DE[mi] + (p[0] ? ' ' + p[0] : '') : String(ym || ''); };
const currentYearMonth = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
const wordCount = t => (String(t || '').trim().match(/\S+/g) || []).length;
const CAT_EMOJI = { 'Suppen': '🍲', 'Hauptgerichte': '🍛', 'Desserts': '🍰', 'Backen': '🥖', 'Getränke': '🥤' };

function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  const parts = h.split('/').filter(Boolean);
  return { name: parts[0] || 'start', a: parts[1], b: parts[2] };
}

/* ---------------- GitHub API (lesen anonym, schreiben mit Token) ---------------- */
async function gh(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': GH_API_VERSION,
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  };
  if (auth && state.token) headers['Authorization'] = `Bearer ${state.token}`;
  const res = await fetch(GH + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && auth) { App.logout(); throw new Error('Token ungültig – bitte neu anmelden.'); }
  if (!res.ok) {
    let msg = res.status + ' ' + res.statusText;
    try { const e = await res.json(); if (e.message) msg = e.message; } catch {}
    throw new Error('GitHub: ' + msg);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/* ---------------- Mistral API (nur Besitzer) ---------------- */
async function mistral(path, { method = 'GET', body } = {}) {
  if (!state.mistralKey) throw new Error('Kein Mistral-API-Key hinterlegt (Einstellungen).');
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 120000); // 120 s Timeout
  let res;
  try {
    res = await fetch(MISTRAL + path, {
      method,
      headers: { 'Authorization': `Bearer ${state.mistralKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(to);
    if (e && e.name === 'AbortError') throw new Error('Zeitüberschreitung nach 120 s – die Anfrage (z. B. Fotos) ist evtl. zu groß. Bitte kleinere Fotos wählen.');
    throw new Error('Netzwerkfehler beim Mistral-Aufruf „' + path + '“ (' + (e && e.message ? e.message : 'Load failed') + '). Internet/WLAN prüfen; bei „Load failed“ mit Fotos: kleinere Bilder wählen – die App verkleinert sie vor dem Versand automatisch.');
  }
  clearTimeout(to);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Mistral ' + res.status + ' ' + path + ': ' + (data?.error?.message || data?.message || res.statusText));
  return data;
}

/* ---------------- Rezept-Dateiformat ---------------- */
function yamlVal(v) { return '"' + String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }
function yamlKey(line) { const i = line.indexOf(':'); return [line.slice(0, i).trim(), line.slice(i + 1).trim()]; }
function yamlUnq(v) { v = v.trim(); if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'); return v; }

/* Drei Geräte-Varianten pro Rezept: Abschnitte "## <Gerät>" im Markdown */
function splitVariants(body, fallbackDeviceId) {
  const re = /^## (Freies Kochen|Thermomix \(TM6\/TM7\)|Lidl Monsieur Cuisine)[ \t]*$/gm;
  const matches = [...String(body).matchAll(re)];
  const variants = {};
  for (let i = 0; i < matches.length; i++) {
    const dev = DEVICES.find(d => d.label === matches[i][1]);
    if (!dev) continue;
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : body.length;
    variants[dev.id] = body.slice(start, end).replace(/^---\s*$/gm, '').trim();
  }
  const device = (DEVICES.find(d => d.id === fallbackDeviceId) || DEVICES[1]).id;
  if (Object.keys(variants).length === 3) {
    return { variants, device, markdown: variants[device] };
  }
  const md = String(body).trim();
  return { variants: { [device]: md }, device, markdown: md };
}
function fullDoc(r) {
  if (r.variants && Object.keys(r.variants).length === 3) {
    return DEVICES.map(d => '## ' + d.label + '\n\n' + (r.variants[d.id] || '')).join('\n\n---\n\n');
  }
  return r.markdown || '';
}

function encodeRecipeFile(r) {
  const fm = ['---', 'id: ' + yamlVal(r.id), 'title: ' + yamlVal(r.title), 'category: ' + yamlVal(r.category),
    'device: ' + yamlVal(deviceById(r.device).label), 'group: ' + yamlVal(r.group || ''),
    ...(r.image ? ['image: ' + yamlVal(r.image)] : []),
    'created: ' + yamlVal(r.created), 'updated: ' + yamlVal(r.updated), '---'];
  let body = r.markdown || '';
  if (r.variants && Object.keys(r.variants).length === 3) {
    body = DEVICES.map(d => '## ' + d.label + '\n\n' + (r.variants[d.id] || '')).join('\n\n---\n\n');
  }
  return fm.join('\n') + '\n\n' + body + '\n';
}


function parseRecipeFile(content) {
  const m = String(content).match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta = {};
  if (m) for (const line of m[1].split('\n')) { const [k, v] = yamlKey(line); if (k) meta[k] = yamlUnq(v); }
  const device = (DEVICES.find(d => d.label === meta.device) || DEVICES[1]).id;
  const parsed = splitVariants(m ? m[2] : String(content), device);
  return {
    id: meta.id || uid(), title: meta.title || 'Ohne Titel', category: meta.category || 'Hauptgerichte',
    device: parsed.device, group: meta.group || '', image: meta.image || '', favorite: false,
    created: meta.created || nowISO(), updated: meta.updated || nowISO(),
    variants: parsed.variants, markdown: parsed.markdown,
  };
}


/* ---------------- Repo-Dateien ---------------- */
/* Dateiinhalte über raw.githubusercontent.com laden – unterliegt NICHT dem
   GitHub-API-Rate-Limit (anonym nur 60 Anfragen/h). Nur Verzeichnis-Listings
   und Schreibzugriffe laufen über die API. */
const RAW = 'https://raw.githubusercontent.com';
async function rawGet(full, path) {
  const res = await fetch(`${RAW}/${full}/main/${path}`, { cache: 'no-store' });
  if (!res.ok) throw new Error('raw ' + res.status + ' ' + res.statusText + ' (' + path + ')');
  return res.text();
}
async function rawJson(full, path) {
  try { return JSON.parse(await rawGet(full, path)); } catch { return null; }
}
const rawUrl = (path, v) => RAW + '/' + state.libraryFull + '/main/' + path + '?v=' + encodeURIComponent(v || '1');

/* ---------------- LocalStorage-Cache (10 Min.) ---------------- */
const CACHE_KEY = 'rb_lib_cache_v1';
const CACHE_TTL = 10 * 60 * 1000;
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (c && c.ts && Date.now() - c.ts < CACHE_TTL) return c;
  } catch {}
  return null;
}
function saveCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      ts: Date.now(), owner: state.owner, libraryFull: state.libraryFull,
      recipes: state.recipes, groups: state.groups, posts: state.posts, postPlan: state.postPlan,
    }));
  } catch {}
}
async function listRecipes(full) {
  const list = await gh(`/repos/${full}/contents/recipes`, { auth: false });
  const files = (list || []).filter(f => f.name.endsWith('.md'));
  const out = await Promise.all(files.map(async f => {
    try { return parseRecipeFile(await rawGet(full, 'recipes/' + f.name)); } catch { return null; }
  }));
  return out.filter(Boolean);
}
async function putFile(full, path, content, message) {
  if (!state.isOwner) throw new Error('Nur der Besitzer darf schreiben.');
  let sha;
  try { sha = (await gh(`/repos/${full}/contents/${path}`)).sha; } catch {}
  await gh(`/repos/${full}/contents/${path}`, { method: 'PUT', body: { message, content: b64enc(content), ...(sha ? { sha } : {}) } });
}
async function putFileB64(full, path, b64, message) {
  if (!state.isOwner) throw new Error('Nur der Besitzer darf schreiben.');
  let sha;
  try { sha = (await gh(`/repos/${full}/contents/${path}`)).sha; } catch {}
  await gh(`/repos/${full}/contents/${path}`, { method: 'PUT', body: { message, content: b64, ...(sha ? { sha } : {}) } });
}
async function deleteFile(full, path, message) {
  if (!state.isOwner) throw new Error('Nur der Besitzer darf löschen.');
  const f = await gh(`/repos/${full}/contents/${path}`);
  await gh(`/repos/${full}/contents/${path}`, { method: 'DELETE', body: { message, sha: f.sha } });
}

/* ---------------- Bibliothek (öffentliches Repo) ---------------- */
async function ensureLibrary() {
  // 1) Cache zuerst – die App zeigt sofort etwas, auch wenn GitHub gerade rate-limited ist
  const c = loadCache();
  if (c && c.libraryFull) {
    state.owner = c.owner || state.owner;
    state.libraryFull = c.libraryFull;
    state.recipes = c.recipes || [];
    state.groups = c.groups || [];
    state.posts = c.posts || {};
    state.postPlan = c.postPlan || {};
    refreshCurrentPost();
    state.libraryReady = true;
  }
  // 2) Frisch von GitHub laden (nur wenige API-Calls; Dateiinhalte via raw.githubusercontent.com)
  try {
    const appRepo = await gh('/repos/' + APP_REPO, { auth: false });
    state.owner = appRepo.owner.login;
    state.libraryFull = state.owner + '/' + LIBRARY_REPO;
    if (state.user) state.isOwner = state.user.login.toLowerCase() === state.owner.toLowerCase();
    let exists = true;
    try { await gh('/repos/' + state.libraryFull, { auth: false }); } catch { exists = false; }
    if (!exists && state.isOwner) {
      await gh('/user/repos', { method: 'POST', body: { name: LIBRARY_REPO, public: true, auto_init: true, description: 'Maltes Kook Kist – öffentliche Bibliothek (nur Besitzer schreibt)' } });
      await putFile(state.libraryFull, 'recipes/.gitkeep', '', 'init');
      await putFile(state.libraryFull, 'groups.json', '[]', 'init');
      exists = true;
    }
    if (exists) {
      // Lokal gerade geänderte Einträge gewinnen gegen evtl. noch gecachte raw-CDN-Antworten (5 Min.) –
      // sonst wären Kategorie-/Foto-Änderungen nach dem Speichern nicht sofort sichtbar.
      const prevRecipes = state.recipes;
      const fresh = await listRecipes(state.libraryFull);
      const byId = new Map(fresh.map(r => [r.id, r]));
      for (const id of Object.keys(state.tombstones || {})) byId.delete(id); // gelöschte bleiben gelöscht
      for (const lr of prevRecipes) {
        const fr = byId.get(lr.id);
        if (!fr || String(lr.updated || '') > String(fr.updated || '')) byId.set(lr.id, lr);
      }
      state.recipes = [...byId.values()];
      state.libraryReady = true;
      state.groups = (await rawJson(state.libraryFull, 'groups.json')) || [];
      state.posts = (await rawJson(state.libraryFull, 'posts.json')) || {};
      if (!Object.keys(state.posts).length) { // Legacy: einzelne post.json übernehmen
        const single = await rawJson(state.libraryFull, 'post.json');
        if (single && single.month) state.posts = { [single.month]: single };
      }
      refreshCurrentPost();
      state.postPlan = (await rawJson(state.libraryFull, 'post-plan.json')) || {};
      saveCache();
    } else if (!c) {
      state.libraryReady = false;
    }
    state.lastError = '';
  } catch (e) {
    state.lastError = e.message;
    if (!c) state.libraryReady = false; // mit Cache bleibt die Anzeige trotzdem bestehen
  }
  for (const r of state.recipes) r.favorite = state.favorites.has(r.id);
}

/* ---------------- KI ---------------- */
async function getSkillBody() {
  if (state.mistralKey) {
    try {
      const skill = await mistral('/v2/skills/skill:rezepte-thermomix?alias=main');
      if (skill?.definition?.body) return { body: skill.definition.body, source: 'Mistral Studio (Skill rezepte-thermomix)' };
    } catch (e) { console.warn('Skill nicht erreichbar, Fallback:', e.message); }
  }
  if (!state.fallbackSkill) {
    try { state.fallbackSkill = await (await fetch('fallback-skill.md')).text(); } catch { state.fallbackSkill = ''; }
  }
  return { body: state.fallbackSkill, source: 'Eingebettete Skill-Kopie' };
}
function buildSystemPrompt(skillBody) {
  return skillBody + `

# Zusatz für die API-Nutzung
Gib ausschließlich das fertige Rezept als EIN Markdown-Dokument zurück. Keine Einleitung, keine Erklärung.

# Geräte-Varianten (immer alle drei)
Das Dokument enthält exakt diese drei Abschnitte mit diesen H2-Überschriften in dieser Reihenfolge:
## Freies Kochen
## Thermomix (TM6/TM7)
## Lidl Monsieur Cuisine
Jede Variante enthält: Rezepttitel als H1, Portionen/Zeiten, Zutaten, Zubereitung – passend zum Gerät
(Frei: Herd/Topf/Pfanne, keine Geräteangaben; TM6/TM7: Temperatur °C, Stufe, Zeit; Monsieur Cuisine: Rühren/Dämpfen/Kneten/Garen mit Temperatur/Stufe/Zeit).
Trenne die Varianten mit einer Linie ---.
`;
}


async function aiChatVision(systemPrompt, userText, images, model) {
  const res = await mistral('/v1/chat/completions', {
    method: 'POST',
    body: {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: [{ type: 'text', text: userText }, ...images] },
      ],
      temperature: 0.4, max_tokens: 8192,
    },
  });
  let content = res?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(p => p.text || '').join('');
  if (!content) {
    throw new Error('KI hat keine Antwort geliefert (Modell ' + model + ', finish_reason: ' +
      (res?.choices?.[0]?.finish_reason || 'unbekannt') + '). Antwort: ' + JSON.stringify(res).slice(0, 300));
  }
  content = content.trim();
  if (content.startsWith('```')) content = content.replace(/^```[a-z]*\n/i, '').replace(/```$/, '').trim();
  return content;
}

async function aiChat(systemPrompt, userMessage) {
  const res = await mistral('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'mistral-large-latest', messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userMessage }], temperature: 0.4, max_tokens: 8192 },
  });
  let content = res?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(p => p.text || '').join('');
  if (!content) {
    throw new Error('KI hat keine Antwort geliefert (finish_reason: ' +
      (res?.choices?.[0]?.finish_reason || 'unbekannt') + '). Antwort: ' + JSON.stringify(res).slice(0, 300));
  }
  content = content.trim();
  if (content.startsWith('```')) content = content.replace(/^```[a-z]*\n/i, '').replace(/```$/, '').trim();
  return content;
}

function readFileAsDataURL(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('Datei nicht lesbar: ' + file.name));
    r.readAsDataURL(file);
  });
}
/* Fotos vor dem Versand ans KI-Modell verkleinern (max. 1600 px, JPEG) –
   rohe Kamerafotos (mehrere MB als Base64) machen die Anfrage zu gross, dann antwortet die KI leer. */
async function fileToImageDataUrl(file, maxSize = 1600, quality = 0.85) {
  try {
    const objUrl = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('nicht dekodierbar'));
      im.src = objUrl;
    });
    let w = img.naturalWidth, h = img.naturalHeight;
    const scale = Math.min(1, maxSize / Math.max(w, h));
    w = Math.max(1, Math.round(w * scale)); h = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    URL.revokeObjectURL(objUrl);
    return canvas.toDataURL('image/jpeg', quality);
  } catch (e) {
    // Fallback: Original nur senden, wenn klein genug – sonst schlägt der Versand fehl („Load failed“)
    if (file.size <= 1500 * 1024) return readFileAsDataURL(file);
    throw new Error('Bild „' + file.name + '“ konnte nicht verkleinert werden (Format ' + (file.type || 'unbekannt') + ', ' + Math.round(file.size / 1024) + ' KB). Bitte als JPEG/PNG exportieren und erneut wählen.');
  }
}
/* Automatischer 2. KI-Schritt: kritisches Prüfen & Optimieren eines Rezepts */
async function reviewRecipe(markdown, device, skill) {
  const sys = buildSystemPrompt(skill.body) + "\n\n# Zusatzaufgabe: Kritische Rezeptprüfung\nDu bist ein erfahrener Rezept-Lektor. Prüfe das Rezept kritisch und optimiere es, bevor du es zurückgibst.\n";
  const user = "Prüfe das folgende Rezept kritisch und optimiere es. Achte besonders auf:\n- Mengenverhältnisse, Hydration (Wasser/Flüssigkeit zu Mehl), Salzgehalt (ca. 2 %), realistische Portionen\n- Garzeiten, Temperaturen und TM-Stufen/Rührstufen: plausibel, sicher, nicht zu hoch/zu lange\n- Gehzeiten und Gärphasen realistisch; Abkühl-/Ruhezeiten\n- Zutatenliste vollständig und konsistent zur Zubereitung (jede Zutat kommt vor, keine Phantom-Zutaten)\n- Klare, kurze Schritte ohne Widersprueche\nDie drei Geräte-Abschnitte (## Freies Kochen, ## Thermomix (TM6/TM7), ## Lidl Monsieur Cuisine) müssen erhalten bleiben – optimiere jede Variante für ihr Gerät.\nAntworte AUSSCHLIESSLICH mit dem verbesserten vollstaendigen Rezept als Markdown (Titel als H1, gleiche Struktur). Wenn alles passt, gib das Rezept unverändert zurück.\n\nRezept:\n" + markdown;
  return aiChat(sys, user);
}

/* Entfernt Geräte-Hinweise (Thermomix/TM6/TM7/Monsieur Cuisine/Lidl) aus Rezepttiteln –
   alle Rezepte sind geräteunabhängig. */
function cleanTitle(t) {
  t = String(t || '');
  t = t.replace(/\s*\([^)]*(thermomix|tm\s*6|tm\s*7|monsieur|lidl)[^)]*\)/gi, '');
  t = t.replace(/\b(thermomix|tm\s*6(?:\s*\/\s*tm\s*7)?|monsieur\s+cuisine|lidl)\b\.?/gi, '');
  t = t.replace(/\s{2,}/g, ' ').replace(/[\s\-–—:]+$/g, '').trim();
  return t;
}
function extractTitle(markdown) {
  for (const line of markdown.split('\n')) {
    const t = line.trim();
    if (t.startsWith('# ')) return cleanTitle(t.slice(2).trim()) || 'Neues Rezept';
  }
  return 'Neues Rezept';
}

/* ---------------- Startseite: Rezept des Monats ---------------- */
function addMonths(ym, n) {
  const p = String(ym).split('-').map(Number);
  const t = p[0] * 12 + (p[1] - 1) + n;
  return Math.floor(t / 12) + '-' + String((t % 12) + 1).padStart(2, '0');
}
function pickRecipeForMonth(ym) {
  const list = [...state.recipes].sort((a, b) => (a.created || '').localeCompare(b.created || ''));
  if (!list.length) return null;
  const p = String(ym).split('-').map(Number);
  return list[(p[0] * 12 + (p[1] - 1)) % list.length]; // rotiert monatlich pro Monat
}
function refreshCurrentPost() {
  const ym = currentYearMonth();
  const keys = Object.keys(state.posts || {}).sort();
  state.post = (state.posts || {})[ym] || (keys.length ? state.posts[keys[keys.length - 1]] : null);
}

function buildPostSystemPrompt(skillBody) {
  return (skillBody ? skillBody + '\n\n' : '') + `# Aufgabe: Influencer-Post „Rezept des Monats“
Du schreibst für eine Rezept-Bibliothek (Web-App) einen kurzen Monats-Post auf Deutsch – in der ICH-FORM (erste Person Singular: „ich“, „mein“, „bei mir“ …), als würdest du persönlich über dein Lieblingsrezept sprechen.
Stil: typische Influencer-Sprache – locker, enthusiastisch, bildlich, kurze Sätze, passende Emojis (nicht überladen).
WICHTIG: Erwähne KEINE Geräte (kein Thermomix, kein Lidl Monsieur Cuisine, kein „freies Kochen“) – alle Rezepte sind geräteunabhängig und gelingen in jeder normalen Küche mit Herd, Topf und Pfanne.
Ziel: Vorfreude wecken und aktiv zum Kochen/Backen motivieren („Das schaffst du!“).
Inhalt: Stelle das vorgegebene Rezept des Monats vor – Titel, was daran besonders/lecker ist, wann es bei dir passt (Familienessen, schnelles Abendessen, Sonntagskuchen …), plus ein kurzer konkreter Tipp aus dem Rezept, den du selbst ausprobiert hast.
Form: NUR der Post-Text als Markdown (Absätze, Highlights fett, Emojis). KEINE H1-Überschrift, keine Einleitung wie „Hier ist der Post“. MAXIMAL 500 Wörter.
Ende mit Call-to-Action in Ich-Form, z. B. „Probier es bei dir aus und schreib mir, wie es bei dir geworden ist! 👇“
Ganz zum Schluss, nach einer Leerzeile, genau eine Zeile: FOTO: <2-3 englische Begriffe für ein appetitliches Profi-Food-Foto des dampfenden Gerichts, z. B. sourdough bread, steam> – diese Zeile wird NICHT im Post angezeigt, sondern nur für die automatische Bildauswahl verwendet.`;
}

function stripFotoLine(text) {
  return String(text || '').replace(/^[ \t]*FOTO:.+$\r?\n?/im, '').replace(/\n{3,}/g, '\n\n').trim();
}
function extractImageQuery(raw, title) {
  const m = String(raw || '').match(/FOTO:\s*([^\n]+)/i);
  let q = m ? m[1].replace(/[`"“”'()<>]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  q = q.split(',').map(s => s.trim()).filter(Boolean).slice(0, 3).join(',');
  return q || fallbackQuery(title);
}
function extractIngredients(recipe) {
  const md = String(recipe.markdown || '');
  const m = md.match(/#{2,3}\s*Zutaten([\s\S]*?)(?=\n#{1,3}\s|\n---|$)/i);
  if (!m) return '';
  return m[1].split('\n').map(l => l.replace(/^[-*]\s*/, '').replace(/^\d+[\d.,]*\s*(g|kg|ml|l|EL|TL|Pck\.?|Prise|St\.?)\s*/i, '').trim())
    .filter(l => l && l.length > 2).slice(0, 6).join(', ');
}
/* Bessere Such-Query fürs Stock-Foto: Gericht + Hauptzutaten */
function commonsQueryFor(recipe) {
  const ing = extractIngredients(recipe);
  return ([recipe.title, ing].filter(Boolean).join(' ')).slice(0, 140);
}
function fallbackQuery(title) {
  const t = String(title || '').toLowerCase();
  const map = [
    ['sauerteig', 'sourdough bread'], ['brot', 'bread'], ['zopf', 'braided bread'], ['bröt', 'bread rolls'],
    ['kuchen', 'cake'], ['torte', 'layer cake'], ['keks', 'cookies'], ['dessert', 'dessert'],
    ['suppe', 'soup'], ['eintopf', 'stew'], ['curry', 'curry'], ['pfanne', 'pan dish'],
    ['reis', 'rice dish'], ['tofu', 'tofu dish'], ['nudel', 'pasta'], ['pizza', 'pizza'],
    ['salat', 'salad'], ['braten', 'roast'], ['auflauf', 'casserole'], ['obst', 'fruit'],
    ['hähnchen', 'roast chicken'], ['fisch', 'fish dish'], ['kartoffel', 'potato dish'], ['gemüse', 'vegetables'],
  ];
  for (const [de, en] of map) if (t.includes(de)) return en + ',food';
  return 'gourmet food,dish,steam';
}
const lockFor = p => { let h = 7; const s = (p.recipeId || '') + '|' + (p.month || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 99991; return h; };

/* Fixer Stil-Suffix, damit jedes Monats-Foto aussieht, als hätte IMMER derselbe
   Profi-Fotograf es aufgenommen (einheitlicher Look über alle Posts hinweg). */
/* Erkennt die echte Farbe des Gerichts fürs Bild-Prompt (z. B. Limetten-Glasur = grün, nie rot) */
function colorHint(recipe) {
  const t = (recipe.title + ' ' + (recipe.markdown || '')).toLowerCase();
  if (/limette|lime|zitrone|lemon/.test(t)) return 'the lime/lemon glaze and lime zest are BRIGHT FRESH GREEN (never red, pink or purple)';
  if (/tomate|paprika|chili|erdbeere|himbeere|Johannisbeere|red berry/.test(t)) return 'red accents (tomato, chili, berries) are natural red';
  if (/karotte|carrot|orange|kürbis|aprikose/.test(t)) return 'orange accents (carrot, pumpkin) are natural orange';
  if (/spinat|basilikum|pesto|kresse|erbsen|brokkoli/.test(t)) return 'green herbs/vegetables are natural green';
  if (/schoko|kakao|chocolate/.test(t)) return 'chocolate parts are dark brown';
  return 'all ingredients in their true natural colors';
}


const PHOTO_STYLE = 'food photography by one single consistent professional photographer: editorial style, dark slate background, soft natural window light from the left, visible steam rising from the hot dish, shallow depth of field, 50 mm lens at a 45 degree angle, warm cinematic color grading, matte film look, appetizing Michelin-style plating, photorealistic, sharp focus on the food, no text, no people, no logos, no watermark, shot on a Canon EOS R5';

async function compressImageB64(dataUrl, maxW = 1400, quality = 0.8) {
  const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('Bild nicht dekodierbar')); im.src = dataUrl; });
  let w = img.naturalWidth, h = img.naturalHeight;
  const s = Math.min(1, maxW / w);
  w = Math.max(1, Math.round(w * s)); h = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').drawImage(img, 0, 0, w, h);
  return c.toDataURL('image/jpeg', quality).split(',')[1];
}

/* Generiert das Food-Foto per KI (DALL-E 3, optionaler OpenAI-Key) und speichert es
   komprimiert als images/post-<Monat>.jpg im öffentlichen Bibliotheks-Repo. */
function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/* Mistral-eigene Bildgenerierung: Agents-API + eingebautes image_generation-Tool (FLUX) –
   funktioniert mit dem vorhandenen Mistral-Key (kein zweiter Key nötig). */
const MISTRAL_IMG_AGENT_KEY = 'rb_mistral_img_agent';
async function mistralImageAgentId() {
  const cached = localStorage.getItem(MISTRAL_IMG_AGENT_KEY);
  if (cached) return cached;
  const agent = await mistral('/v1/agents', { method: 'POST', body: {
    model: 'mistral-medium-latest',
    name: 'Maltes Kook Kist Food-Foto',
    description: 'Generiert Food-Fotos im festen Profi-Fotografen-Stil.',
    instructions: 'Whenever asked to create an image, call the image_generation tool exactly once and return only the generated image.',
    tools: [{ type: 'image_generation' }],
    completion_args: { temperature: 0.3, top_p: 0.95 },
  }});
  if (!agent?.id) throw new Error('Mistral: Agent konnte nicht erstellt werden.');
  localStorage.setItem(MISTRAL_IMG_AGENT_KEY, agent.id);
  return agent.id;
}
async function generateImageMistral(prompt) {
  const inputs = 'Generate this image now: ' + prompt;
  const instructions = 'Whenever asked to create an image, call the image_generation tool exactly once and return only the generated image.';
  const tools = [{ type: 'image_generation' }];
  let conv;
  try {
    // 1) direkt: Conversation mit inline tools+model – braucht keine separate Agents-API-Berechtigung
    conv = await mistral('/v1/conversations', { method: 'POST', body: { model: 'mistral-large-latest', instructions, tools, inputs, stream: false } });
  } catch (e) {
    if (!/40[134]/.test(e.message)) throw e; // nur bei Berechtigungs-/Not-found-Problemen auf Agent-Flow wechseln
    // 2) Fallback: Agent anlegen (POST /v1/agents) und damit sprechen
    let agentId = await mistralImageAgentId();
    try {
      conv = await mistral('/v1/conversations', { method: 'POST', body: { agent_id: agentId, inputs, stream: false } });
    } catch (e2) {
      if (/404|not found/i.test(e2.message)) { // gecachte Agent-ID ungültig -> neu anlegen
        localStorage.removeItem(MISTRAL_IMG_AGENT_KEY);
        agentId = await mistralImageAgentId();
        conv = await mistral('/v1/conversations', { method: 'POST', body: { agent_id: agentId, inputs, stream: false } });
      } else throw e2;
    }
  }
  // rekursiv nach tool_file/file_id/image_url suchen – egal in welchem Response-Schema
  const findFileRef = c => {
    let found = null;
    const walk = o => {
      if (!o || found) return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (typeof o === 'object') {
        if (o.type === 'tool_file' && o.file_id) { found = { id: o.file_id }; return; }
        if (o.type === 'image_url' && o.image_url && o.image_url.url) { found = { url: o.image_url.url }; return; }
        if (typeof o.file_id === 'string' && /image|png|jpe?g/i.test(o.file_type || o.file_name || 'image')) { found = { id: o.file_id }; return; }
        Object.values(o).forEach(walk);
      }
    };
    walk(c);
    return found;
  };
  const execErr = (conv?.outputs || []).find(o => o.type === 'tool.execution' && (o.error || o.status === 'failed'));
  let ref = findFileRef(conv);
  if (!ref && conv?.conversation_id) { // pollen, bis das image_generation-Tool fertig ist
    for (let k = 0; k < 20 && !ref; k++) {
      await new Promise(r => setTimeout(r, 2000));
      for (const suffix of ['', '/messages', '/history']) {
        try { ref = findFileRef(await mistral('/v1/conversations/' + conv.conversation_id + suffix)); } catch {}
        if (ref) break;
      }
    }
  }
  if (!ref) { // letzter Fallback: Datei-Liste nach generiertem Bild durchsuchen
    try {
      const files = await mistral('/v1/files');
      const imgs = (files?.data || []).filter(f => /image_generated/i.test(f.file_name || '') || /^image\//.test(f.content_type || ''));
      if (imgs.length) { imgs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))); ref = { id: imgs[0].id }; }
    } catch {}
  }
  if (!ref) {
    throw new Error('image_generation lieferte keine Datei' +
      (execErr ? ' (Tool-Fehler: ' + JSON.stringify(execErr.error || execErr.status || execErr).slice(0, 200) + ')' : '') +
      '. Outputs: ' + JSON.stringify((conv?.outputs || []).map(o => o.type + (o.name ? ':' + o.name : ''))) +
      ' – Antwort: ' + JSON.stringify(conv).slice(0, 400));
  }
  let dataUrl;
  if (ref.url) {
    const r = await fetch(ref.url);
    if (!r.ok) throw new Error('Bild-URL: ' + r.status + ' ' + r.statusText);
    dataUrl = 'data:image/png;base64,' + bufToB64(await r.arrayBuffer());
  } else {
    const res = await fetch(MISTRAL + '/v1/files/' + ref.id + '/content', { headers: { 'Authorization': 'Bearer ' + state.mistralKey, 'Accept': 'application/octet-stream' } });
    if (!res.ok) throw new Error('files/content: ' + res.status + ' ' + res.statusText);
    dataUrl = 'data:image/png;base64,' + bufToB64(await res.arrayBuffer());
  }
  return dataUrl;
}

/* Generiert das Food-Foto per KI und speichert es komprimiert als images/post-<Monat>.jpg
   im öffentlichen Bibliotheks-Repo. Primär: Mistral image_generation (FLUX, gleicher Key).
   Fallback: OpenAI DALL·E 3 (optionaler Key). Wirft bei vorhandenen Keys den echten Fehler;
   ohne jeglichen Key: '' (App zeigt Stock-Foto). */
async function generatePostImage(ym, recipe) {
  /* Hat das Rezept ein hochgeladenes Foto, wird dieses zwingend als Post-Foto verwendet (keine KI-Generierung nötig) */
  if (recipe && recipe.image) return recipe.image;
  const ing = extractIngredients(recipe);
  const prompt = 'A hyper-realistic, appetizing professional food photograph of the FINISHED German dish "' + recipe.title + '" (category: ' + (recipe.category || 'main dish') + '), plated on a plate and steaming hot. The photo must look EXACTLY like this dish would in real life – recognizable as "' + recipe.title + '"' + (ing ? ', with these ingredients visibly used: ' + ing : '') + '.\nDish details: ' + String(recipe.markdown || '').replace(/[#*`>]/g, ' ').slice(0, 400) + '\nCOLOR ACCURACY (CRITICAL): ' + colorHint(recipe) + '. Render every ingredient, glaze, topping and sauce in its TRUE natural color – never recolor the dish (e.g. a lime cheesecake has a GREEN glaze, never red).\nStyle - always identical, as if shot by the same professional food photographer: ' + PHOTO_STYLE + '. Wide hero-banner composition, 16:9.';
  let dataUrl = null; const errs = [];
  if (state.mistralKey) {
    try { dataUrl = await generateImageMistral(prompt); }
    catch (e) { errs.push(e.message); console.warn('Mistral image_generation fehlgeschlagen:', e.message); }
  }
  if (!dataUrl && state.openaiKey) {
    try {
      const res = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + state.openaiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'dall-e-3', prompt, n: 1, size: '1792x1024', response_format: 'b64_json' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || res.status + ' ' + res.statusText);
      const b64 = data?.data?.[0]?.b64_json;
      if (!b64) throw new Error('keine Bilddaten in der Antwort');
      dataUrl = 'data:image/jpeg;base64,' + b64;
    } catch (e) { errs.push('OpenAI: ' + e.message); console.warn('OpenAI images:', e.message); }
  }
  if (!dataUrl) {
    if (!state.mistralKey && !state.openaiKey) return ''; // kein Key -> Stock-Foto-Fallback
    throw new Error(errs.join(' | ') || 'unbekannter Fehler');
  }
  const small = await compressImageB64(dataUrl);
  const path = 'images/post-' + ym + '.jpg';
  await putFileB64(state.libraryFull, path, small, 'KI-Food-Foto ' + ym + ': ' + recipe.title);
  return path;
}
async function generatePostImageSafe(ym, recipe) {
  try { return (await generatePostImage(ym, recipe)) || ''; }
  catch (e) { console.warn('KI-Food-Foto fehlgeschlagen (Fallback: Stock-Foto):', e.message); return ''; }
}

/* Sucht ein passendes Food-Foto zu einem Suchbegriff auf Wikimedia Commons (CORS-offen, zuverlässig) */
async function commonsImage(query) {
  try {
    const url = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch='
      + encodeURIComponent(query + ' food dish') + '&gsrnamespace=6&gsrlimit=10&prop=imageinfo&iiprop=url|size&iiurlwidth=1600&format=json&origin=*';
    const data = await (await fetch(url)).json();
    const cands = Object.values(data?.query?.pages || {})
      .map(p => p.imageinfo && p.imageinfo[0])
      .filter(ii => ii && ii.thumburl && ii.width >= 900 && ii.width >= ii.height * 1.15 && /\.(jpe?g|png)$/i.test(ii.thumburl));
    cands.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    return cands.length ? cands[0].thumburl : null;
  } catch { return null; }
}

/* Fallback-Kette fürs Hero-Bild: KI-Bild/eigene URL -> Wikimedia Commons (Foto zum Gericht)
   -> loremflickr -> generisches loremflickr -> gestalteter Platzhalter (nie mehr leer) */
window.postImgError = async img => {
  const fb = img.dataset.fb || '0';
  const lf = img.dataset.lf || 'https://loremflickr.com/1280/720/gourmet,food,steam?lock=42';
  if (fb === '0') {
    img.dataset.fb = img.dataset.q ? '1' : '2';
    if (img.dataset.q) {
      const c = await commonsImage(img.dataset.q);
      if (c) { img.src = c; return; }
    }
    img.src = lf; return;
  }
  if (fb === '1') { img.dataset.fb = '2'; img.src = lf; return; }
  if (fb === '2') { img.dataset.fb = '3'; img.src = 'https://loremflickr.com/1280/720/gourmet,food,steam?lock=42'; return; }
  img.style.display = 'none';
  if (!img.dataset.ph) {
    img.dataset.ph = '1';
    img.insertAdjacentHTML('afterend', '<div class="post-img-ph">🍽️<span>' + (img.dataset.phTitle || '') + '</span></div>');
  }
};

/* Rezeptfotos: direkt nach dem Upload kann raw.githubusercontent.com kurz 404/stale liefern –
   einmal mit frischem Cache-Buster retryen, erst danach ausblenden */
window.imgRetry = img => {
  if (!img.dataset.retry) {
    img.dataset.retry = '1';
    const base = (img.getAttribute('src') || '').split('?')[0];
    setTimeout(() => { img.src = base + '?v=retry' + Date.now(); }, 1500);
  } else {
    img.style.display = 'none';
  }
};

/* Beim Einloggen/Öffnen durch den Besitzer werden automatisch Posts für den aktuellen
   und die nächsten zwei Monate erstellt, falls sie fehlen – damit auch nach längerer
   Pause immer ein aktueller Post auf der Startseite steht. Leser sehen den neuesten Post. */
async function ensureUpcomingPosts() {
  if (!state.libraryReady || state.postBusy) return;
  if (!state.isOwner || !state.mistralKey || !state.recipes.length) return;
  const months = [0, 1, 2].map(n => addMonths(currentYearMonth(), n));
  const missing = months.filter(ym => !(state.posts || {})[ym]);
  if (!missing.length) return;
  state.postBusy = true;
  App.render();
  try {
    const skill = await getSkillBody();
    const sys = buildPostSystemPrompt(skill.body);
    for (const ym of missing) {
      const planned = (state.postPlan || {})[ym];
      const recipe = (planned && state.recipes.find(r => r.id === planned)) || pickRecipeForMonth(ym);
      if (!recipe) break;
      const raw = await aiChat(sys,
        'Monat: ' + ym + ' (' + fmtMonth(ym) + ')\nRezept des Monats: **' + recipe.title + '** (Kategorie: ' + recipe.category + ')\n\nRezept-Markdown:\n' + (recipe.markdown || '') + '\n\nSchreibe JETZT den Influencer-Post für ' + fmtMonth(ym) + ' (max. 500 Wörter).');
      state.posts[ym] = {
        month: ym, recipeId: recipe.id, recipeTitle: recipe.title,
        title: 'Rezept des Monats: ' + recipe.title,
        text: stripFotoLine(raw), imageQuery: extractImageQuery(raw, recipe.title), imageUrl: '',
        imageFile: await generatePostImageSafe(ym, recipe),
        created: nowISO(), updated: nowISO(),
      };
    }
    await putFile(state.libraryFull, 'posts.json', JSON.stringify(state.posts, null, 2), 'Monats-Posts ' + missing.join(', ') + ' erstellt');
    refreshCurrentPost();
  } catch (e) {
    console.warn('Monats-Posts konnten nicht automatisch erstellt werden:', e.message);
  }
  state.postBusy = false;
  App.render();
}

/* ---------------- App ---------------- */
window.App = {

  async boot() {
    try {
      if (state.token) {
        state.user = await gh('/user');
      }
      await ensureLibrary();
    } catch (e) {
      console.warn('Init:', e.message);
      localStorage.removeItem('gh_token');
      state.token = ''; state.user = null; state.isOwner = false;
      try { await ensureLibrary(); } catch {}
    }
    App.render();
    ensureUpcomingPosts();
  },

  openOwnerLogin() {
    App.openModal(`
      <h3>🔑 Besitzer-Login (GitHub-Token)</h3>
      <div class="field">
        <label>GitHub Personal Access Token</label>
        <input id="login-token" type="password" placeholder="ghp_…" autocomplete="off">
        <div class="hint">Nur du brauchst einen Token. Erstellen: <a href="https://github.com/settings/tokens" target="_blank" rel="noopener">github.com/settings/tokens</a> → „Tokens (classic)“ → Scope <b>☑ repo</b> → „Generate token“. Alternativ im Terminal: <code>gh auth login</code> + <code>gh auth token</code>.<br>
        Der Token bleibt lokal in diesem Browser (localStorage) und wird nur an api.github.com gesendet.</div>
      </div>
      <div id="login-status" class="status"></div>
      <div id="login-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" onclick="App.login()">Anmelden</button>
      </div>
    `);
    $('#login-token').focus();
  },

  async login() {
    const token = $('#login-token').value.trim();
    if (!token) { $('#login-error').textContent = 'Bitte Token eingeben.'; return; }
    $('#login-status').innerHTML = '<span class="spinner"></span>Anmeldung …';
    $('#login-error').textContent = '';
    const prev = state.token;
    state.token = token;
    try {
      state.user = await gh('/user');
      localStorage.setItem('gh_token', token);
      await ensureLibrary();
      if (!state.isOwner) {
        await App.logout();
        $('#login-error').textContent = 'Nur der Besitzer (@' + state.owner + ') darf sich anmelden.';
        $('#login-status').textContent = '';
        return;
      }
      App.closeModal();
      App.render();
      ensureUpcomingPosts();
    } catch (e) {
      state.token = prev;
      $('#login-status').textContent = '';
      $('#login-error').textContent = e.message;
    }
  },

  async logout() {
    localStorage.removeItem('gh_token');
    state.token = ''; state.user = null; state.isOwner = false;
    await ensureLibrary();
    App.render();
  },

  nav(name) { location.hash = '#/' + name; },
  setFilter(key, value) {
    state.filter[key] = value;
    if (key === 'q') { App.renderList(); return; }
    const r = state.route;
    const inDetail = (r.name === 'bibliothek' && r.a) || (r.name === 'gruppe' && r.a && r.b);
    if (inDetail) {
      const base = r.name === 'gruppe' ? `#/gruppe/${r.a}` : '#/bibliothek';
      if (location.hash !== base) { location.hash = base; return; } // hashchange rendert die Liste mit Filter
    }
    App.render();
  },
  filterByCategory(cat) {
    state.filter.category = cat;
    const base = state.route.name === 'gruppe' ? `#/gruppe/${state.route.a}` : '#/bibliothek';
    location.hash = base;
  },
  setDevice(id) { state.device = id; localStorage.setItem('rb_device', id); App.render(); },

  renderList() {
    const listEl = $('#recipe-list');
    if (!listEl) return;
    const { q, category, device } = state.filter;
    let items = state.route.name === 'gruppe'
      ? state.recipes.filter(r => r.group === state.route.a)
      : state.recipes.filter(r => !r.group);
    if (q) items = items.filter(r => (r.title + ' ' + r.markdown).toLowerCase().includes(q.toLowerCase()));
    if (category !== 'Alle') items = items.filter(r => r.category === category);
    if (device !== 'Alle') items = items.filter(r => r.device === device);
    items = [...items].sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
    if (!items.length) { listEl.innerHTML = '<div class="empty">Keine Rezepte gefunden.</div>'; return; }
    listEl.innerHTML = items.map(r => `
      <div class="card" onclick="App.openRecipe('${esc(r.id)}')">
        ${r.image ? `<img class="card-thumb" src="${esc(rawUrl(r.image, r.updated))}" alt="" loading="lazy" onerror="imgRetry(this)">` : ''}
        <div class="title">${r.favorite ? '★ ' : ''}${esc(r.title)}</div>
        <div class="meta">
          <span class="badge link" title="Liste auf diese Kategorie filtern" onclick="event.stopPropagation();App.filterByCategory('${esc(r.category)}')">${esc(r.category)}</span>
          <span class="badge device">${esc(deviceById(r.device).short)}</span>
          <span>${esc(fmtDate(r.updated))}</span>
        </div>
      </div>`).join('');
  },

  openRecipe(id) {
    state.viewDevice = null;
    const base = state.route.name === 'gruppe' ? `#/gruppe/${state.route.a}` : '#/bibliothek';
    location.hash = base + '/' + id;
  },

  showRecipeDetail(id) {
    const r = state.recipes.find(x => x.id === id);
    const main = $('#main');
    if (!r) { main.innerHTML = '<div class="empty">Rezept nicht gefunden.</div>'; return; }
    const base = state.route.name === 'gruppe' ? `#/gruppe/${state.route.a}` : '#/bibliothek';
    const ownerButtons = state.isOwner ? `
        <button class="btn small" id="btn-edit" onclick="App.openRecipeEditor('${esc(r.id)}')">✏️ Bearbeiten</button>
        <button class="btn small" id="btn-ai-revise" ${state.aiBusy ? 'disabled' : ''} onclick="App.openAI('${esc(r.id)}')">Mit KI überarbeiten</button>
        <button class="btn small danger" onclick="App.deleteRecipe('${esc(r.id)}')">Löschen</button>` : '';
    main.innerHTML = `
      <div class="no-print detail-head">
        <button class="btn small" onclick="location.hash='${base}'">← Zurück</button>
        <h2>${r.favorite ? '★ ' : ''}${esc(r.title)}</h2>
        <button class="btn small" onclick="App.toggleFav('${esc(r.id)}')">${r.favorite ? '★ Favorit' : '☆ Favorit'}</button>
        <button class="btn small" onclick="App.printRecipe()">Als PDF drucken</button>
        <button class="btn small" onclick="App.copyText('${esc(r.id)}')">📋 Text kopieren</button>
        ${ownerButtons}
      </div>
      <div class="seg no-print" style="max-width:460px;margin-bottom:12px">
        ${DEVICES.map(d => `<button type="button" class="${(state.viewDevice || r.device) === d.id ? 'active' : ''}" onclick="App.setViewDevice('${d.id}','${esc(r.id)}')">${esc(d.label)}</button>`).join('')}
      </div>
      <div class="meta" style="margin-bottom:10px">
        <span class="badge link" title="Liste auf diese Kategorie filtern" onclick="App.filterByCategory('${esc(r.category)}')">${esc(r.category)}</span>
        <span class="badge device">${esc(deviceById(state.viewDevice || r.device).label)}</span>
        <span class="badge">${esc(fmtDate(r.updated))}</span>
        ${state.isOwner ? '' : '<span class="badge">öffentlich · nur Lesen</span>'}
      </div>
      <div id="print-area" class="article">${r.image ? `<img class="recipe-img" src="${esc(rawUrl(r.image, r.updated))}" alt="${esc(r.title)}" onerror="imgRetry(this)">` : ''}${renderMarkdown((r.variants && r.variants[state.viewDevice || r.device]) || r.markdown)}</div>
    `;
  },

  setViewDevice(devId, recipeId) {
    state.viewDevice = devId;
    App.showRecipeDetail(recipeId);
  },

  /* ✏️ Rezept manuell bearbeiten – inkl. Foto-Upload (wird als images/recipe-<id>.jpg gespeichert) */
  openRecipeEditor(id) {
    if (!state.isOwner) { alert('Nur der Besitzer kann bearbeiten.'); return; }
    const r = state.recipes.find(x => x.id === id);
    if (!r) return;
    App.openModal(`
      <h3>✏️ Rezept bearbeiten</h3>
      <div class="field"><label>Foto</label>
        ${r.image ? `<img class="recipe-img" style="max-height:170px" src="${esc(rawUrl(r.image, r.updated))}" onerror="imgRetry(this)">` : '<div class="hint">Noch kein Foto.</div>'}
        <label class="btn small" style="margin-top:6px">🖼️ Bild auswählen / 📷 fotografieren<input id="edit-img" type="file" accept="image/*" style="display:none"></label>
        <div class="hint" id="edit-img-name">kein neues Foto ausgewählt – leer lassen = bestehendes behalten (wird automatisch verkleinert, max. 1400 px). Am Handy fragt das System: Kamera, Galerie oder Dateien.</div>
        ${r.image ? `<label style="display:flex;gap:6px;align-items:center;margin-top:6px"><input type="checkbox" id="edit-img-del"> Foto entfernen</label>` : ''}
      </div>
      <div class="field"><label>Titel</label><input id="edit-title" value="${esc(r.title)}"></div>
      <div class="field"><label>Kategorie</label>
        <select id="edit-cat">${CATEGORIES.filter(c => c !== 'Alle').map(c => `<option ${r.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
      <div class="field"><label>Rezept (Markdown – alle 3 Geräte-Varianten)</label>
        <textarea id="edit-md" rows="18">${esc(fullDoc(r))}</textarea></div>
      <div id="edit-status" class="status"></div>
      <div id="edit-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" id="btn-edit-save" onclick="App.saveRecipeEdit('${esc(r.id)}')">Speichern</button>
      </div>
    `);
    $('#edit-img').addEventListener('change', () => {
      const f = $('#edit-img').files[0];
      $('#edit-img-name').textContent = f ? 'Ausgewählt: ' + f.name : 'kein neues Foto ausgewählt – leer lassen = bestehendes behalten';
    });
  },

  async saveRecipeEdit(id) {
    const r = state.recipes.find(x => x.id === id);
    if (!r) return;
    const title = cleanTitle($('#edit-title').value.trim()) || r.title;
    const category = $('#edit-cat').value;
    const v = splitVariants($('#edit-md').value, r.device);
    let image = r.image || '';
    $('#edit-error').textContent = '';
    const status = $('#edit-status');
    status.innerHTML = '<span class="spinner"></span>Wird gespeichert …';
    const btn = $('#btn-edit-save'); if (btn) btn.disabled = true;
    try {
      const del = $('#edit-img-del');
      const f = $('#edit-img').files[0];
      if (del && del.checked) {
        if (image) { try { await deleteFile(state.libraryFull, image, 'Rezeptfoto entfernt'); } catch {} }
        image = '';
      } else if (f) {
        if (!f.type.startsWith('image/')) throw new Error('Nur Bilddateien erlaubt.');
        if (f.size > 20 * 1024 * 1024) throw new Error('Bild zu groß (max. 20 MB): ' + f.name);
        const dataUrl = await fileToImageDataUrl(f, 1400, 0.82);
        image = 'images/recipe-' + r.id + '.jpg';
        await putFileB64(state.libraryFull, image, dataUrl.split(',')[1], 'Rezeptfoto: ' + title);
      }
      await App.saveRecipe({
        id: r.id, title, category, device: v.device, group: r.group || '',
        created: r.created, image, variants: v.variants, markdown: v.markdown,
      });
      App.closeModal();
    } catch (e) {
      $('#edit-error').textContent = 'Fehler: ' + e.message;
      status.textContent = '';
      if (btn) btn.disabled = false;
    }
  },

  async saveRecipe(recipe) {
    if (!state.isOwner) { alert('Nur der Besitzer kann Rezepte erstellen/bearbeiten.'); return; }
    recipe.title = cleanTitle(recipe.title) || recipe.title;
    recipe.updated = nowISO();
    if (!recipe.created) recipe.created = nowISO();
    if (!recipe.id) recipe.id = uid();
    await putFile(state.libraryFull, `recipes/${recipe.id}.md`, encodeRecipeFile(recipe), 'Rezept speichern: ' + recipe.title);
    // lokal sofort übernehmen + Cache aktualisieren (frischer GitHub-Load kann am Rate-Limit scheitern)
    const fresh = { ...recipe, favorite: state.favorites.has(recipe.id) };
    const i = state.recipes.findIndex(x => x.id === recipe.id);
    if (i >= 0) state.recipes[i] = fresh; else state.recipes.unshift(fresh);
    saveCache();
    await ensureLibrary();
    App.render();
  },

  async deleteRecipe(id) {
    if (!state.isOwner) { alert('Nur der Besitzer kann löschen.'); return; }
    if (!confirm('Rezept wirklich löschen?')) return;
    const rr = state.recipes.find(x => x.id === id);
    await deleteFile(state.libraryFull, `recipes/${id}.md`, 'Rezept löschen');
    if (rr && rr.image) { try { await deleteFile(state.libraryFull, rr.image, 'Rezeptfoto mitgelöscht'); } catch {} }
    state.recipes = state.recipes.filter(x => x.id !== id);
    state.tombstones = state.tombstones || {}; state.tombstones[id] = Date.now();
    saveCache();
    await ensureLibrary();
    state.recipes = state.recipes.filter(x => x.id !== id); // nach evtl. veraltetem CDN-Load erneut filtern
    saveCache();
    history.back();
    App.render();
  },

  async toggleFav(id) {
    if (state.favorites.has(id)) state.favorites.delete(id); else state.favorites.add(id);
    localStorage.setItem('rb_favs', JSON.stringify([...state.favorites]));
    for (const r of state.recipes) r.favorite = state.favorites.has(r.id);
    App.render();
  },

  openGroupModal() {
    if (!state.isOwner) { alert('Nur der Besitzer kann Gruppen erstellen.'); return; }
    App.openModal(`
      <h3>Neue Gruppe</h3>
      <div class="field"><label>Gruppenname</label><input id="group-name" placeholder="z. B. Familie"></div>
      <div id="group-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" onclick="App.createGroup()">Gruppe erstellen</button>
      </div>
    `);
  },

  async createGroup() {
    const name = $('#group-name').value.trim();
    if (!name) { $('#group-error').textContent = 'Name eingeben.'; return; }
    const g = { id: uid(), name, created: nowISO() };
    state.groups.push(g);
    await putFile(state.libraryFull, 'groups.json', JSON.stringify(state.groups, null, 1), 'Gruppe: ' + name);
    App.closeModal();
    location.hash = '#/gruppe/' + g.id;
    App.render();
  },

  setBusy(b) {
    state.aiBusy = b;
    for (const id of ['btn-ai-go', 'btn-ai-revise', 'btn-ai-new', 'btn-ai-photo', 'btn-ai-photo-go', 'btn-plan-regen-all']) {
      const el = document.getElementById(id);
      if (el) el.disabled = b;
    }
  },

  openAI(existingId) {
    if (!state.isOwner) { alert('Nur der Besitzer kann Rezepte mit der KI erstellen/überarbeiten.'); return; }
    if (state.aiBusy) return;
    const existing = existingId ? state.recipes.find(r => r.id === existingId) : null;
    const groupOptions = ['<option value="">Bibliothek</option>']
      .concat(state.groups.map(g => `<option value="${g.id}" ${existing && existing.group === g.id ? 'selected' : ''}>${esc(g.name)}</option>`)).join('');
    App.openModal(`
      <h3>${existing ? 'Rezept mit KI überarbeiten' : 'Neues Rezept mit KI'}</h3>
      <div class="field">
        <label>${existing ? 'Änderungswunsch an die KI' : 'Dein Wunsch an die KI'}</label>
        <textarea id="ai-wish" rows="4" placeholder="${existing ? 'z. B. „weniger scharf, mehr Knoblauch“' : 'z. B. „Eine vegane Linsensuppe für 4 Personen, scharf, in 30 Minuten“'}"></textarea>
      </div>
      <div class="field"><label>Kategorie</label>
        <select id="ai-category">${CATEGORIES.filter(c => c !== 'Alle').map(c => `<option ${existing && existing.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
      <div class="field"><label>Ziel</label><select id="ai-group">${groupOptions}</select></div>
      <div id="ai-status" class="status"></div>
      <div id="ai-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" id="btn-ai-go" onclick="App.runAI(${existing ? `'${existing.id}'` : 'null'})">${existing ? 'Überarbeiten (KI)' : 'Rezept generieren'}</button>
      </div>
      <div id="ai-preview"></div>
    `);
  },

  async runAI(existingId) {
    const wish = $('#ai-wish').value.trim();
    if (!wish) { $('#ai-error').textContent = 'Bitte Wunsch eingeben.'; return; }
    const category = $('#ai-category').value;
    const group = $('#ai-group').value || '';
    const device = deviceById(state.device);
    $('#ai-error').textContent = '';
    $('#ai-status').innerHTML = '<span class="spinner"></span>Skill wird geladen …';
    App.setBusy(true);
    try {
      const skill = await getSkillBody();
      const systemPrompt = buildSystemPrompt(skill.body);
      let markdown;
      if (existingId) {
        const existing = state.recipes.find(r => r.id === existingId);
        $('#ai-status').textContent = 'KI überarbeitet das Rezept … (' + skill.source + ')';
        markdown = await aiChat(systemPrompt,
          'Überarbeite das folgende Rezept strikt gemäß diesem Änderungswunsch. Antworte ausschließlich mit dem vollständigen, überarbeiteten Rezept als Markdown.\n\nÄnderungswunsch:\n' + wish + '\n\nAktuelles Rezept:\n' + fullDoc(existing));
      } else {
        $('#ai-status').textContent = 'Rezept wird erstellt … (' + skill.source + ')';
        markdown = await aiChat(systemPrompt, wish);
      }
      $('#ai-status').textContent = 'Rezept wird kritisch geprüft & optimiert …';
      markdown = await reviewRecipe(markdown, device, skill);
      const v = splitVariants(markdown, device.id);
      const recipe = {
        id: existingId || null, title: extractTitle(v.markdown), category, device: v.device,
        group, created: existingId ? state.recipes.find(r => r.id === existingId).created : nowISO(),
        variants: v.variants, markdown: v.markdown,
      };

      $('#ai-status').textContent = 'Wird automatisch gespeichert …';
      App.setBusy(false);
      await App.saveRecipe(recipe);   // automatisch speichern, kein Confirm
      App.closeModal();
    } catch (e) {
      $('#ai-error').textContent = e.message;
      $('#ai-status').textContent = '';
      App.setBusy(false);
    }
  },

  openPhotoAI() {
    if (!state.isOwner) { alert('Nur der Besitzer kann Foto-Rezepte mit der KI erstellen.'); return; }
    if (state.aiBusy) return;
    App.openModal(`
      <h3>📷 Foto-Rezept mit KI</h3>
      <div class="field">
        <label>Fotos (max. 3 – am Handy Kamera/Galerie/Dateien im System-Dialog, mehrere auf einmal auswählbar; am Mac Datei(en) wählen; werden vor dem Versand automatisch verkleinert)</label>
        <input id="photo-input" type="file" accept="image/*" multiple>
        <div class="hint" id="photo-count">0 Fotos ausgewählt (max. 3)</div>
      </div>
      <div class="field">
        <label>Optional: Zusatzwunsch (z. B. „als Auflauf“, „vegetarisch“, „scharf“)</label>
        <textarea id="photo-wish" rows="3" placeholder="leer lassen = KI erkennt Gericht/Zutaten selbst"></textarea>
      </div>
      <div class="field"><label>Kategorie</label>
        <select id="photo-category">${CATEGORIES.filter(c => c !== 'Alle').map(c => `<option>${c}</option>`).join('')}</select></div>
      <div id="photo-status" class="status"></div>
      <div id="photo-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" id="btn-ai-photo-go" onclick="App.runPhotoAI()">Rezept aus Fotos erstellen</button>
      </div>
    `);
    const updateCount = () => {
      const all = ($('#photo-input').files || []);
      $('#photo-count').textContent = all.length + ' Foto(s) ausgewählt (max. 3' + (all.length > 3 ? ' – nur die ersten 3 werden verwendet' : '') + ')';
    };
    $('#photo-input').addEventListener('change', updateCount);
  },

  async runPhotoAI() {
    const files = [...($('#photo-input').files || [])].slice(0, 3);
    if (!files.length) { $('#photo-error').textContent = 'Bitte 1–3 Fotos auswählen.'; return; }
    for (const f of files) {
      if (!f.type.startsWith('image/')) { $('#photo-error').textContent = 'Nur Bilddateien erlaubt.'; return; }
      if (f.size > 20 * 1024 * 1024) { $('#photo-error').textContent = 'Bild zu groß (max. 20 MB): ' + f.name + ' – wird vor dem Versand automatisch verkleinert.'; return; }
    }
    const wish = $('#photo-wish').value.trim();
    const category = $('#photo-category').value;
    const device = deviceById(state.device);
    $('#photo-error').textContent = '';
    $('#photo-status').innerHTML = '<span class="spinner"></span>Fotos werden gelesen …';
    App.setBusy(true);
    try {
      // Fotos vor dem Versand klein rechnen – je mehr Fotos, desto kleiner (sonst „Load failed“/Anfrage zu groß)
      const maxPx = files.length >= 3 ? 1024 : (files.length === 2 ? 1280 : 1600);
      const qual = files.length >= 3 ? 0.72 : (files.length === 2 ? 0.78 : 0.85);
      const prep = async (px, q) => {
        const imgs = [];
        for (const f of files) {
          const dataUrl = await fileToImageDataUrl(f, px, q);
          imgs.push({ type: 'image_url', image_url: { url: dataUrl } });
        }
        return imgs;
      };
      $('#photo-status').textContent = 'Skill wird geladen …';
      const skill = await getSkillBody();
      const systemPrompt = buildSystemPrompt(skill.body);
      const userText = (wish ? 'Zusatzwunsch: ' + wish + '\n\n' : '') +
        'Erstelle aus diesen ' + files.length + ' Foto(s) ein vollständiges, realistisches Rezept ' +
        '(du siehst z. B. ein fertiges Gericht oder vorhandene Zutaten). Antworte ausschließlich mit dem Rezept als Markdown (Titel als H1, Portionen, Zutaten, Zubereitung).';
      $('#photo-status').textContent = 'KI analysiert die Fotos und erstellt das Rezept … (' + skill.source + ')';
      const visionModels = ['mistral-large-latest', 'pixtral-large-latest', 'pixtral-12b-2409'];
      const tryVision = async images => {
        const errs = [];
        for (const m of visionModels) {
          try { return await aiChatVision(systemPrompt, userText, images, m); }
          catch (e) { errs.push(m + ': ' + e.message); }
        }
        throw new Error('Vision-KI fehlgeschlagen – ' + errs.join(' | '));
      };
      let markdown;
      try {
        markdown = await tryVision(await prep(maxPx, qual));
      } catch (e) {
        // Netzwerk-/größenbedingter Fehler: einmal mit deutlich kleineren Bildern erneut versuchen
        if (/Netzwerkfehler|Load failed|Zeitüberschreitung|413|too large|payload/i.test(e.message)) {
          $('#photo-status').textContent = 'Anfrage zu groß – Fotos werden kleiner gerechnet und erneut gesendet …';
          markdown = await tryVision(await prep(960, 0.65));
        } else throw e;
      }
      $('#photo-status').textContent = 'Rezept wird kritisch geprüft & optimiert …';
      markdown = await reviewRecipe(markdown, device, skill);
      const v = splitVariants(markdown, device.id);
      const recipe = {
        id: null, title: extractTitle(v.markdown), category, device: v.device,
        group: state.route.name === 'gruppe' ? state.route.a : '',
        created: nowISO(), variants: v.variants, markdown: v.markdown,
      };

      $('#photo-status').textContent = 'Wird automatisch gespeichert …';
      App.setBusy(false);
      await App.saveRecipe(recipe);
      App.closeModal();
    } catch (e) {
      $('#photo-error').textContent = 'Fehler: ' + e.message;
      $('#photo-status').textContent = '';
      App.setBusy(false);
    }
  },

  openSettings() {
    App.openModal(`
      <h3>Einstellungen</h3>
      <div class="field">
        <label>Mistral API-Key (lokal im Browser; nur der Besitzer nutzt die KI)</label>
        <input id="mistral-key" type="password" value="${esc(state.mistralKey)}" placeholder="sk-…">
        <div class="hint">Key erstellen: <a href="https://console.mistral.ai" target="_blank" rel="noopener">console.mistral.ai</a> → API Keys. Wird nur an api.mistral.ai gesendet.</div>
      </div>
      <div class="field">
        <label>OpenAI API-Key (optional – nur Fallback für Food-Fotos; primär nutzt die App Mistral image_generation mit deinem Mistral-Key)</label>
        <input id="openai-key" type="password" value="${esc(state.openaiKey)}" placeholder="sk-…">
        <div class="hint">Key erstellen: <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">platform.openai.com</a> → Create new secret key. Wird nur an api.openai.com gesendet. Ohne Key werden die Post-Fotos als Stock-Fotos geladen. Kosten: ca. 0,04–0,08 $ pro Bild (DALL·E 3).</div>
      </div>
      <div class="field" style="border-top:1px solid var(--border);padding-top:12px">
        <button class="btn small danger" onclick="App.logout()">🚪 Abmelden</button>
        <span class="hint">GitHub-Token lokal löschen und ausloggen (auf dem Handy erreichbar, im Topbar ausgeblendet).</span>
      </div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" onclick="App.saveSettings()">Speichern</button>
      </div>
    `);
  },

  saveSettings() {
    state.mistralKey = $('#mistral-key').value.trim();
    localStorage.setItem('mistral_key', state.mistralKey);
    state.openaiKey = ($('#openai-key') ? $('#openai-key').value.trim() : state.openaiKey);
    localStorage.setItem('openai_key', state.openaiKey);
    App.closeModal();
  },

  printRecipe() { window.print(); },

  openPostEditor() {
    if (!state.isOwner) { alert('Nur der Besitzer kann den Monats-Post überarbeiten.'); return; }
    const p = state.post || { month: currentYearMonth(), recipeId: '', recipeTitle: '', title: 'Rezept des Monats', text: '', imageQuery: '', imageUrl: '', imageFile: '', created: nowISO(), updated: nowISO() };
    $('#modal-root').dataset.imageQuery = p.imageQuery || '';
    $('#modal-root').dataset.imageFile = p.imageFile || '';
    App.openModal(`
      <h3>✏️ Rezept des Monats – Post überarbeiten</h3>
      <div class="field"><label>Titel</label><input id="post-title" value="${esc(p.title)}"></div>
      <div class="field"><label>Rezept</label>
        <select id="post-recipe">
          <option value="">(kein Rezept verknüpft)</option>
          ${state.recipes.map(r => `<option value="${esc(r.id)}" ${p.recipeId === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
        </select></div>
      <div class="field"><label>Food-Foto (optional)</label>
        <input id="post-imgurl" value="${esc(p.imageUrl || '')}" placeholder="eigene Bild-URL – überschreibt die automatische Auswahl">
        <div class="hint">Hat das gewählte Rezept ein hochgeladenes Foto, wird dieses zwingend als Post-Foto verwendet (vor KI/URL). Leer lassen = automatisch: mit Mistral-Key (bzw. optional OpenAI-Key als Fallback) wird das Foto von der KI (FLUX/DALL·E) im immer gleichen Profi-Fotografen-Stil generiert und im Repo gespeichert${p.imageFile ? ' (aktuell: ' + esc(p.imageFile) + ')' : ''}; ohne Key wird ein passendes Stock-Foto geladen (${esc(p.imageQuery || fallbackQuery(p.recipeTitle))}). Eigene URL oben überschreibt beides.</div></div>
      <div class="field"><label>Post-Text (Markdown, max. 500 Wörter)</label>
        <textarea id="post-text" rows="14">${esc(p.text)}</textarea>
        <div class="hint" id="post-count"></div></div>
      <div class="field"><button class="btn small" id="btn-post-regen" onclick="App.regenPost()">✨ Mit KI neu generieren</button>
        <span class="hint">schreibt einen neuen Influencer-Post zum gewählten Rezept</span></div>
      <div id="post-status" class="status"></div>
      <div id="post-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Abbrechen</button>
        <button class="btn primary" onclick="App.savePost()">Speichern</button>
      </div>
    `);
    const count = () => { $('#post-count').textContent = wordCount($('#post-text').value) + ' Wörter (max. 500)'; };
    $('#post-text').addEventListener('input', count);
    count();
  },

  async regenPost() {
    const rid = $('#post-recipe').value;
    const recipe = state.recipes.find(r => r.id === rid);
    if (!recipe) { $('#post-error').textContent = 'Bitte zuerst ein Rezept wählen.'; return; }
    $('#post-error').textContent = '';
    $('#post-status').innerHTML = '<span class="spinner"></span>KI schreibt neuen Post …';
    const btn = $('#btn-post-regen'); btn.disabled = true;
    try {
      const skill = await getSkillBody();
      const raw = await aiChat(buildPostSystemPrompt(skill.body),
        'Rezept: **' + recipe.title + '** (Kategorie: ' + recipe.category + ')\n\nRezept-Markdown:\n' + (recipe.markdown || '') + '\n\nSchreibe JETZT den Influencer-Post (max. 500 Wörter).');
      $('#modal-root').dataset.imageQuery = extractImageQuery(raw, recipe.title);
      $('#post-text').value = stripFotoLine(raw);
      const ym = (state.post && state.post.month) || currentYearMonth();
      $('#modal-root').dataset.imageFile = await generatePostImageSafe(ym, recipe);
      $('#post-text').dispatchEvent(new Event('input'));
      $('#post-title').value = 'Rezept des Monats: ' + recipe.title;
      $('#post-status').textContent = 'Fertig – Text eingetragen. Wortzahl prüfen und speichern.';
    } catch (e) {
      $('#post-error').textContent = 'Fehler: ' + e.message;
      $('#post-status').textContent = '';
    }
    btn.disabled = false;
  },

  async savePost() {
    const title = $('#post-title').value.trim() || 'Rezept des Monats';
    const rid = $('#post-recipe').value;
    const recipe = state.recipes.find(r => r.id === rid);
    const text = $('#post-text').value.trim();
    if (!text) { $('#post-error').textContent = 'Text darf nicht leer sein.'; return; }
    if (wordCount(text) > 500) { $('#post-error').textContent = 'Zu lang: ' + wordCount(text) + ' Wörter (max. 500 erlaubt).'; return; }
    $('#post-error').textContent = '';
    $('#post-status').innerHTML = '<span class="spinner"></span>Wird gespeichert …';
    try {
      const prev = state.post || {};
      const post = {
        month: prev.month || currentYearMonth(),
        recipeId: rid, recipeTitle: recipe ? recipe.title : '',
        title, text,
        imageQuery: ($('#modal-root').dataset.imageQuery || prev.imageQuery || ''),
        imageUrl: ($('#post-imgurl') ? $('#post-imgurl').value.trim() : (prev.imageUrl || '')),
        imageFile: ($('#modal-root').dataset.imageFile || ((prev.recipeId === rid) ? (prev.imageFile || '') : '')),
        created: prev.created || nowISO(), updated: nowISO(),
      };
      if (recipe && recipe.image) post.imageFile = recipe.image; /* Rezeptfoto zwingend */
      state.posts = state.posts || {};
      state.posts[post.month] = post;
      await putFile(state.libraryFull, 'posts.json', JSON.stringify(state.posts, null, 2), 'Monats-Post speichern: ' + title);
      refreshCurrentPost();
      App.closeModal();
      App.render();
    } catch (e) {
      $('#post-error').textContent = 'Fehler: ' + e.message;
      $('#post-status').textContent = '';
    }
  },

  /* 🖼️ Nur das Foto des aktuellen Monats-Posts neu per KI generieren (Text bleibt gleich) */
  async regenPostImage() {
    if (!state.isOwner) { alert('Nur der Besitzer kann Fotos generieren.'); return; }
    const p = state.post;
    if (!p) { alert('Es gibt noch keinen Monats-Post.'); return; }
    const ym = p.month || currentYearMonth();
    const planned = (state.postPlan || {})[ym];
    const rid = planned || p.recipeId;
    const recipe = (rid && state.recipes.find(r => r.id === rid)) || pickRecipeForMonth(ym);
    if (!recipe) { alert('Kein Rezept für diesen Monat gefunden.'); return; }
    const btn = $('#btn-post-img'); if (btn) btn.disabled = true;
    const status = $('#post-img-status');
    if (status) status.innerHTML = '<span class="spinner"></span>' + (recipe.image
      ? 'Hochgeladenes Rezeptfoto wird für den Post übernommen …'
      : 'KI generiert neues Foto für „' + esc(p.recipeTitle || p.title) + '“ …');
    try {
      const f = await generatePostImage(ym, recipe);
      if (!f) throw new Error('kein Bild entstanden (kein Mistral-/OpenAI-Key konfiguriert)');
      state.posts = state.posts || {};
      state.posts[ym] = { ...p, imageFile: f, updated: nowISO() };
      await putFile(state.libraryFull, 'posts.json', JSON.stringify(state.posts, null, 2), 'Neues KI-Food-Foto für ' + ym + ': ' + recipe.title);
      refreshCurrentPost();
      App.render();
    } catch (e) {
      alert('Foto konnte nicht neu generiert werden: ' + e.message +
        (/403/.test(e.message) ? '\n\nHinweis: 403 = der Mistral-Key darf diesen Endpunkt nicht nutzen (fehlende Berechtigung oder kein aktives Billing im Workspace). Bitte console.mistral.ai prüfen (API-Key-Rechte / Billing) – oder in den Einstellungen einen OpenAI-Key als Fallback hinterlegen.' : ''));
      if (status) status.textContent = '';
      App.render();
    }
  },

  /* 🗓️ Monats-Planung: Admin wählt pro Monat (aktuell + 2 Folgemonate) sein Lieblingsrezept */
  openPostPlan() {
    if (!state.isOwner) { alert('Nur der Besitzer kann den Monats-Plan anpassen.'); return; }
    const months = [0, 1, 2].map(n => addMonths(currentYearMonth(), n));
    App.openModal(`
      <h3>🗓️ Monats-Planung – Lieblingsrezepte</h3>
      <div class="hint">Wähle pro Monat das Rezept, das die KI für den Monats-Post verwenden soll. „Automatisch“ = Rotation durch die Bibliothek. Mit 🔄 wird der Post des Monats sofort mit dem gewählten Rezept neu erstellt.</div>
      ${months.map(ym => {
        const existing = (state.posts || {})[ym];
        const sel = (state.postPlan || {})[ym] || (existing && existing.recipeId) || '';
        return `<div class="field" style="display:flex;gap:10px;align-items:center">
          <label style="min-width:120px;margin:0">${esc(fmtMonth(ym))}${existing ? ' ✅' : ''}</label>
          <select id="plan-sel-${ym}" style="flex:1">
            <option value="">🤖 Automatisch (Rotation)</option>
            ${state.recipes.map(r => `<option value="${esc(r.id)}" ${sel === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
          </select>
          <button class="btn small" id="plan-regen-${ym}" title="Post für diesen Monat mit gewähltem Rezept neu erstellen" onclick="App.regenMonth('${ym}')">🔄</button>
        </div>`;
      }).join('')}
      <div id="plan-status" class="status"></div>
      <div id="plan-error" class="error"></div>
      <div class="actions">
        <button class="btn" onclick="App.closeModal()">Schließen</button>
        <button class="btn small" id="btn-plan-regen-all" ${state.postBusy ? 'disabled' : ''} onclick="App.regenAllMonths()">🔄 Alle 3 Monate neu</button>
        <button class="btn primary" onclick="App.savePostPlan()">💾 Plan speichern</button>
      </div>
    `);
  },

  async savePostPlan() {
    const months = [0, 1, 2].map(n => addMonths(currentYearMonth(), n));
    const plan = {};
    for (const ym of months) {
      const el = $('#plan-sel-' + ym);
      if (el && el.value) plan[ym] = el.value;
    }
    $('#plan-error').textContent = '';
    $('#plan-status').innerHTML = '<span class="spinner"></span>Plan wird gespeichert …';
    try {
      await putFile(state.libraryFull, 'post-plan.json', JSON.stringify(plan, null, 2), 'Monats-Plan (Lieblingsrezepte) gespeichert');
      state.postPlan = plan;
      App.closeModal();
      App.render();
      ensureUpcomingPosts(); // fehlende Monate jetzt mit den geplanten Rezepten erstellen
    } catch (e) {
      $('#plan-error').textContent = 'Fehler: ' + e.message;
      $('#plan-status').textContent = '';
    }
  },

  async regenMonth(ym) {
    const sel = $('#plan-sel-' + ym);
    const rid = sel ? sel.value : '';
    const recipe = (rid && state.recipes.find(r => r.id === rid)) || pickRecipeForMonth(ym);
    if (!recipe) { $('#plan-error').textContent = 'Kein Rezept verfügbar.'; return; }
    $('#plan-error').textContent = '';
    $('#plan-status').innerHTML = '<span class="spinner"></span>Post für ' + esc(fmtMonth(ym)) + ' wird mit „' + esc(recipe.title) + '“ neu erstellt …';
    const btn = $('#plan-regen-' + ym); if (btn) btn.disabled = true;
    try {
      const skill = await getSkillBody();
      const raw = await aiChat(buildPostSystemPrompt(skill.body),
        'Monat: ' + ym + ' (' + fmtMonth(ym) + ')\nRezept des Monats: **' + recipe.title + '** (Kategorie: ' + recipe.category + ')\n\nRezept-Markdown:\n' + (recipe.markdown || '') + '\n\nSchreibe JETZT den Influencer-Post für ' + fmtMonth(ym) + ' (max. 500 Wörter).');
      state.posts = state.posts || {};
      state.posts[ym] = {
        month: ym, recipeId: recipe.id, recipeTitle: recipe.title,
        title: 'Rezept des Monats: ' + recipe.title,
        text: stripFotoLine(raw), imageQuery: extractImageQuery(raw, recipe.title), imageUrl: (state.posts[ym] || {}).imageUrl || '',
        // altes Bild nur behalten, wenn das Rezept gleich geblieben ist; bei neuem Rezept ohne neues KI-Bild -> '' (App sucht dann per Commons zum neuen Rezept)
        imageFile: (await generatePostImageSafe(ym, recipe)) || (((state.posts[ym] || {}).recipeId === recipe.id) ? ((state.posts[ym] || {}).imageFile || '') : ''),
        created: ((state.posts[ym] || {}).created || nowISO()), updated: nowISO(),
      };
      await putFile(state.libraryFull, 'posts.json', JSON.stringify(state.posts, null, 2), 'Monats-Post ' + ym + ' neu erstellt: ' + recipe.title);
      refreshCurrentPost();
      $('#plan-status').textContent = '✅ Post für ' + fmtMonth(ym) + ' neu erstellt (' + recipe.title + ').';
      App.render();
    } catch (e) {
      $('#plan-error').textContent = 'Fehler: ' + e.message;
      $('#plan-status').textContent = '';
    }
    if (btn) btn.disabled = false;
  },

  async regenAllMonths() {
    const months = [0, 1, 2].map(n => addMonths(currentYearMonth(), n));
    for (const ym of months) { await App.regenMonth(ym); }
    App.render();
  },



  async copyText(id) {
    const r = state.recipes.find(x => x.id === id);
    if (!r) return;
    try {
      await navigator.clipboard.writeText((r.variants && r.variants[state.viewDevice || r.device]) || r.markdown);
      alert('Rezepttext kopiert – in Cookidoo („Meine Kreationen“ → „+“ → „Neues Rezept“) einfügen.');
    } catch (e) {
      alert('Kopieren nicht möglich: ' + e.message);
    }
  },
  openModal(html) { $('#modal-root').innerHTML = `<div class="modal-backdrop" onclick="if(event.target===this)App.closeModal()"><div class="modal">${html}</div></div>`; },
  closeModal() { $('#modal-root').innerHTML = ''; },

  render() {
    state.route = parseRoute();
    $('#app').innerHTML = viewShell();
    const r = state.route;
    if (r.name === 'start') {
      // Startseite wird bereits in viewMain() gerendert
    } else if (r.name === 'gruppe' && r.a) {
      if (r.b) App.showRecipeDetail(r.b);
      else App.renderList();
    } else if (r.name === 'bibliothek' && r.a) {
      App.showRecipeDetail(r.a);
    } else if (r.name === 'gruppen') {
      App.renderList();
    } else {
      App.renderList();
    }
  },
};

/* ---------------- Markdown ---------------- */
function renderMarkdown(md) {
  try {
    if (window.marked && window.DOMPurify) return DOMPurify.sanitize(marked.parse(md));
    if (window.marked) return marked.parse(md);
  } catch (e) { console.warn(e); }
  return '<pre>' + esc(md) + '</pre>';
}

/* ---------------- Views ---------------- */
function viewShell() {
  const r = state.route;
  const groupsNav = state.groups.map(g => `
    <button class="nav-item ${r.name === 'gruppe' && r.a === g.id ? 'active' : ''}" onclick="location.hash='#/gruppe/${g.id}'">
      👥 ${esc(g.name)}
    </button>`).join('');
  const newGroupBtn = state.isOwner ? `<button class="btn small" style="margin-top:8px" onclick="App.openGroupModal()">+ Neue Gruppe</button>` : '';
  /* Auf der Startseite keine Kategorie-/Geräte-Filter in der Sidebar:
     Der Absprung zu den Rezepten erfolgt unten über die großen Knöpfe. */
  const filterNav = r.name === 'start' ? '' : `      <h3>Kategorie</h3>
      <select class="side-select mobile-only" onchange="App.setFilter('category', this.value)">
        ${CATEGORIES.map(c => `<option value="${esc(c)}" ${state.filter.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
      </select>
      <div class="desktop-only">
        ${CATEGORIES.map(c => `<button class="nav-item ${state.filter.category === c ? 'active' : ''}" onclick="App.setFilter('category', '${esc(c)}')">${esc(c)}</button>`).join('')}
      </div>
      <h3>Gerät</h3>
      <select class="side-select mobile-only" onchange="App.setFilter('device', this.value)">
        <option value="Alle" ${state.filter.device === 'Alle' ? 'selected' : ''}>Alle Geräte</option>
        ${DEVICES.map(d => `<option value="${d.id}" ${state.filter.device === d.id ? 'selected' : ''}>${esc(d.label)}</option>`).join('')}
      </select>
      <div class="desktop-only">
        <button class="nav-item ${state.filter.device === 'Alle' ? 'active' : ''}" onclick="App.setFilter('device', 'Alle')">Alle Geräte</button>
        ${DEVICES.map(d => `<button class="nav-item ${state.filter.device === d.id ? 'active' : ''}" onclick="App.setFilter('device', '${d.id}')">${esc(d.label)}</button>`).join('')}
      </div>
`;
  return `
  <div class="topbar no-print">
    <span class="logo" style="cursor:pointer" onclick="App.nav('start')">🧰 Maltes Kook Kist</span>
    ${state.isOwner ? '<span class="badge">Besitzer</span>' : '<span class="badge">öffentlich · nur Lesen</span>'}
    <span class="spacer"></span>
    ${state.user
      ? `<span class="user">${esc(state.user.login)}</span>
         <button class="btn small" onclick="App.openSettings()">⚙️</button>
         <button class="btn small desktop-only" onclick="App.logout()">Abmelden</button>`
      : `<button class="btn small" onclick="App.openOwnerLogin()">🔑 Besitzer-Login</button>`}
  </div>
  <div class="layout">
    <div class="sidebar no-print">
      <button class="nav-item ${r.name === 'start' ? 'active' : ''}" onclick="App.nav('start')">🏠 Start</button>
      <h3>Bibliothek</h3>
      <button class="nav-item ${r.name === 'bibliothek' ? 'active' : ''}" onclick="App.nav('bibliothek')">📖 Bibliothek (${state.recipes.filter(x => !x.group).length})</button>
      <h3>Gruppen</h3>
      ${groupsNav || '<div class="hint">Keine Gruppen.</div>'}
      ${newGroupBtn}
      ${filterNav}
    </div>
    <div class="main" id="main">${viewMain()}</div>
  </div>`;
}

function viewStart() {
  const p = state.post;
  const postRecipe = p ? state.recipes.find(r => r.id === p.recipeId) : null;
  let imgHtml = '';
  if (p) {
    const rec = postRecipe;
    const q = (rec && commonsQueryFor(rec)) || p.imageQuery || fallbackQuery(p.recipeTitle);
    const lf = 'https://loremflickr.com/1280/720/' + encodeURIComponent(q) + '?lock=' + lockFor(p);
    let src = lf;
    if (p.imageFile) src = 'https://raw.githubusercontent.com/' + state.libraryFull + '/main/' + p.imageFile + '?v=' + encodeURIComponent(p.updated || p.month || '1');
    if (p.imageUrl) src = p.imageUrl;
    /* Rezeptfoto (hochgeladen) hat zwingend Vorrang vor KI-/URL-/Stock-Foto */
    if (rec && rec.image) src = rawUrl(rec.image, rec.updated || p.updated || '1');
    imgHtml = `<img class="post-img" src="${esc(src)}" data-lf="${esc(lf)}" data-q="${esc(p.recipeTitle || p.title || '')}" data-ph-title="${esc(p.title || '')}" alt="${esc(p.title || 'Rezept des Monats')}" loading="lazy" onerror="postImgError(this)">`;
  }
  const postHtml = p ? `
    <div class="post-hero">
      ${imgHtml}
      <div class="meta" style="margin-bottom:8px">
        <span class="badge">✨ Rezept des Monats</span>
        ${p.month ? `<span class="badge">${esc(fmtMonth(p.month))}</span>` : ''}
      </div>
      <h1>${esc(p.title || 'Rezept des Monats')}</h1>
      <div class="article">${renderMarkdown(p.text || '')}</div>
      <div class="no-print" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">
        ${p.recipeId ? `<button class="btn primary" onclick="App.openRecipe('${esc(p.recipeId)}')">📖 Zum Rezept</button>` : ''}
        ${state.isOwner ? `<button class="btn small" id="btn-post-edit" onclick="App.openPostEditor()">✏️ Post überarbeiten</button>` : ''}
        ${state.isOwner ? `<button class="btn small" id="btn-post-plan" onclick="App.openPostPlan()">🗓️ Lieblingsrezepte (3 Monate)</button>` : ''}
        ${state.isOwner ? `<button class="btn small" id="btn-post-img" onclick="App.regenPostImage()" title="${postRecipe && postRecipe.image ? 'Das hochgeladene Rezeptfoto wird zwingend für den Post verwendet' : 'Neues KI-Foto (Mistral FLUX, korrekte Farben) für diesen Post generieren'}">${postRecipe && postRecipe.image ? '🖼️ Rezeptfoto verwenden' : '🖼️ Neues Foto generieren'}</button>` : ''}
      </div>
      ${state.isOwner ? '<div id="post-img-status" class="status" style="margin-top:8px"></div>' : ''}
      ${state.isOwner && state.postBusy ? '<div class="hint" style="margin-top:10px">✨ Neue Monats-Posts (aktueller + die nächsten 2 Monate) werden gerade mit der KI erstellt …</div>' : ''}
    </div>` : `<div class="empty">✨ Der erste Monats-Post wird erstellt, sobald der Besitzer die Seite öffnet …</div>`;
  const cats = CATEGORIES.filter(c => c !== 'Alle');
  return `
    ${postHtml}
    <h2 style="margin:30px 0 14px">Hier findest du mehr Rezepte</h2>
    <div class="cat-grid">
      ${cats.map(c => `<button class="cat-btn" onclick="App.filterByCategory('${esc(c)}')"><span class="emoji">${CAT_EMOJI[c] || '🍴'}</span><span>${esc(c)}</span></button>`).join('')}
      <button class="cat-btn all" onclick="App.nav('bibliothek')"><span class="emoji">📚</span><span>Alle Rezepte</span></button>
    </div>`;
}

function viewMain() {
  const r = state.route;
  if (!state.libraryReady) {
    return `<div class="empty">Die Bibliothek ist noch nicht erreichbar.<br>
      Entweder legt der Besitzer sie gerade an (erstes Besitzer-Login) – oder das Repo
      <code>${esc(LIBRARY_REPO)}</code> von @${esc(state.owner || '?')} ist noch <b>privat</b>
      (github.com/${esc(state.owner || '?')}/${esc(LIBRARY_REPO)} → Settings → Danger Zone → „Change visibility" → public).
      ${state.lastError ? `<br><br><b>Letzter Fehler:</b> <code>${esc(state.lastError)}</code>` : ''}
      <br><br><span class="hint">Hinweis: GitHub erlaubt anonymen Zugriffen nur <b>60 API-Anfragen pro Stunde und IP</b>
      („API rate limit exceeded“) – dann kurz warten oder als Besitzer einloggen (deutlich höheres Limit).
      Dateiinhalte lädt die App bereits über raw.githubusercontent.com (kein API-Limit); gecachte Daten halten 10 Min.</span>
      <br><br><button class="btn primary" onclick="localStorage.removeItem('rb_lib_cache_v1');location.reload()">🔄 Cache leeren &amp; erneut versuchen</button></div>`;
  }
  if (r.name === 'start') return viewStart();
  if (r.name === 'gruppen') {
    if (!state.groups.length) return '<div class="empty">Keine Gruppen.</div>';
    return `<h2>Gruppen</h2><div class="recipe-list">` + state.groups.map(g => `
      <div class="card" onclick="location.hash='#/gruppe/${g.id}'">
        <div class="title">👥 ${esc(g.name)}</div>
      </div>`).join('') + '</div>';
  }
  if (r.name === 'gruppe') {
    const g = state.groups.find(x => x.id === r.a);
    const aiBtn = state.isOwner ? `<button class="btn primary small" id="btn-ai-new" ${state.aiBusy ? 'disabled' : ''} onclick="App.openAI(null)">✨ Neues Rezept mit KI</button>` : '';
    const photoBtn = state.isOwner ? ` <button class="btn small" id="btn-ai-photo" ${state.aiBusy ? 'disabled' : ''} onclick="App.openPhotoAI()">📷 Foto-Rezept</button>` : '';
    return `
      <div class="toolbar no-print">
        <h2 style="margin:0;flex:1">Gruppe: ${esc(g ? g.name : '')}</h2>
        ${aiBtn}${photoBtn}
      </div>
      ${toolbarHtml()}
      <div class="recipe-list" id="recipe-list"></div>`;
  }
  const aiBtn = state.isOwner ? `<button class="btn primary small" id="btn-ai-new" ${state.aiBusy ? 'disabled' : ''} onclick="App.openAI(null)">✨ Neues Rezept mit KI</button>` : '';
  const photoBtn = state.isOwner ? ` <button class="btn small" id="btn-ai-photo" ${state.aiBusy ? 'disabled' : ''} onclick="App.openPhotoAI()">📷 Foto-Rezept</button>` : '';
  return `
    <div class="toolbar no-print">
      <h2 style="margin:0;flex:1">Bibliothek</h2>
      ${aiBtn}${photoBtn}
    </div>
    ${toolbarHtml()}
    <div class="recipe-list" id="recipe-list"></div>`;
}

function toolbarHtml() {
  const f = state.filter;
  const chips = [];
  if (f.category !== 'Alle') chips.push(`<button class="chip" title="Kategorie-Filter entfernen" onclick="App.setFilter('category','Alle')">Kategorie: ${esc(f.category)} ✕</button>`);
  if (f.device !== 'Alle') chips.push(`<button class="chip" title="Geräte-Filter entfernen" onclick="App.setFilter('device','Alle')">Gerät: ${esc(deviceById(f.device).label)} ✕</button>`);
  return `
  <div class="toolbar no-print">
    <input type="search" placeholder="Suchen …" value="${esc(f.q)}" oninput="App.setFilter('q', this.value)">
    ${chips.join('')}
  </div>`;
}

/* ---------------- Router ---------------- */
window.addEventListener('hashchange', () => App.render());
App.boot();
