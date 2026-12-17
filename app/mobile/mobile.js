// peek mobile UI (DESIGN.md section 8.5): the agents' files grouped by session, one file at a time in a sandboxed
// frame, notes back to the agent, and the version menu. A plain ES module; the server serves this folder as-is.
//
// Rules this file keeps:
//  - Everything that comes from the Mac (titles, session names, notes, paths) reaches the page as a text node or an
//    attribute value, never as parsed markup.
//  - The UI CSP forbids inline <script>, <style> and style="" attributes. The look is classes in mobile.css; the only
//    inline-style writes here are CSSOM (el.style.setProperty), which the CSP allows.
//  - Nothing listens for postMessage traffic. The artifact frame is untrusted and gets no way to talk to this page.
//  - Every URL is computed from this module's own location (ROOT): the same index.html is served at /<secret>/ and at
//    /<secret>/i/<id>, and Tailscale hides <secret> from the browser, so no path can be written down in advance.

const ROOT = new URL('../', import.meta.url); // the folder that holds api/, v/, i/ (and ui/, where this file is)
const at = (rel) => new URL(rel, ROOT);
const itemPath = (id) => `${ROOT.pathname}i/${encodeURIComponent(id)}`;
const $ = (id) => document.getElementById(id);

const BADGE = { html: 'HTML', markdown: 'MD', image: 'IMG', video: 'VID', audio: 'AUD', pdf: 'PDF', csv: 'CSV', text: 'TXT', url: 'URL', other: 'FILE' };
const AVATAR = {
  omp: ['av-omp', 'O'],
  claude: ['av-claude', 'C'],
  codex: ['av-codex', 'X'],
  terminal: ['av-term', '>'],
  cli: ['av-term', '>'],
  manual: ['av-manual', '나'],
};
const LIVE_MS = 2 * 60 * 1000; // a session that sent something within this long is "live"
const FOLD = 5; // items shown per session before "N개 더 보기"
const UI_KEY = 'peek.mobile.v1';
const PROBE_MS = 20000; // a cheap request while the page is open: SSE alone cannot notice a Mac that went to sleep
const TICK_MS = 30000; // relative times ("3분 전") and the live dot are redrawn this often

// ---------- small helpers ----------

/** Element with attributes and children; string children become text nodes, so data can never turn into markup. */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  pin: [['path', { d: 'M6 2.5h4l-.5 4 2 2v1h-7v-1l2-2zM8 9.5V14' }]],
  chev: [['path', { d: 'M4 6l4 4 4-4' }]],
  check: [['path', { d: 'M3.5 8.5l3 3 6-7' }]],
  doc: [['path', { d: 'M4 1.8h5.2L12 4.6v9.6H4z' }], ['path', { d: 'M9 1.8v3h3M6 8h4M6 10.4h4' }]],
  monitor: [['rect', { x: 2, y: 2.5, width: 12, height: 8.5, rx: 1.6 }], ['path', { d: 'M5.5 14h5M8 11v3' }]],
};
function icon(name, cls) {
  const el = document.createElementNS(SVG_NS, 'svg');
  el.setAttribute('viewBox', '0 0 16 16');
  el.setAttribute('aria-hidden', 'true');
  if (cls) el.setAttribute('class', cls);
  for (const [tag, attrs] of ICONS[name]) {
    const child = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
    el.append(child);
  }
  return el;
}

let skew = 0; // Mac clock minus phone clock, from the HTTP Date header, so "3분 전" and "live" follow the Mac's clock
const now = () => Date.now() + skew;

function rel(iso, long = false) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (now() - t) / 1000);
  const tail = long ? ' 전' : '';
  if (s < 45) return '방금';
  const m = Math.round(s / 60);
  if (m < 60) return `${Math.max(1, m)}분${tail}`;
  if (s < 86400) return `${Math.round(s / 3600)}시간${tail}`;
  if (s < 172800) return '어제';
  if (s < 14 * 86400) return `${Math.floor(s / 86400)}일${tail}`;
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** Korean subject particle: 이 after a final consonant, 가 otherwise (Latin names count as open). */
function iga(label) {
  const code = String(label ?? '').trim().slice(-1).charCodeAt(0);
  return code >= 0xac00 && code <= 0xd7a3 && (code - 0xac00) % 28 ? '이' : '가';
}

/** NFKD turns Hangul syllables and half-typed jamo into the same jamo stream, so "월ㅂ" still matches "월별". */
const nrm = (s) => String(s ?? '').normalize('NFKD').toLowerCase();
const byUpdated = (a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0);
const kindOf = (it) => (BADGE[it?.kind] ? it.kind : 'other');
const isWebUrl = (it) => it.kind === 'url' || !it.path; // a URL item is only meaningful on the desktop

function fileName(it) {
  if (it?.path) return it.path.split(/[\\/]/).pop();
  try {
    const u = new URL(it?.url ?? '');
    return u.host + (u.pathname === '/' ? '' : u.pathname);
  } catch {
    return it?.url ?? '';
  }
}

const titleOf = (it) => it.title || fileName(it) || '(이름 없음)';

// ---------- network ----------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function fetchTimeout(url, init = {}, ms = 10000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function failure(res) {
  let message = `HTTP ${res.status}`;
  try {
    const body = await res.json();
    if (typeof body?.error === 'string') message = body.error;
  } catch { /* not JSON (a proxy's own error page): keep the status */ }
  return new HttpError(res.status, message);
}

function syncClock(res) {
  const t = Date.parse(res.headers.get('date') ?? '');
  if (Number.isFinite(t)) skew = t - Date.now();
}

async function getJSON(rel) {
  const res = await fetchTimeout(at(rel));
  if (!res.ok) throw await failure(res);
  syncClock(res);
  return res.json();
}

let session = null; // { token, owner, host, version }; the token changes whenever the Mac app restarts

async function refreshSession() {
  session = await getJSON('api/session');
  return session;
}

/** POST JSON with the write token. A stale token (the app restarted) is replaced once and the request repeated. */
async function post(rel, body, retried = false) {
  if (!session) await refreshSession();
  const res = await fetchTimeout(at(rel), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-peek-token': session.token },
    body: JSON.stringify(body),
  });
  if (res.status === 403 && !retried) {
    await refreshSession();
    return post(rel, body, true);
  }
  if (!res.ok) throw await failure(res);
  return res.json();
}

function describe(e) {
  if (e instanceof HttpError) {
    if (e.status === 403) return '이 폰의 Tailscale 계정으로는 열 수 없습니다 (403)';
    if (e.status === 404) return '주소를 찾을 수 없습니다 (404). Mac에서 “폰에서 보기”가 켜져 있는지 확인해 주세요';
    if (e.status >= 500) return `Mac의 peek이 응답하지 않습니다 (${e.status})`;
    return `응답 오류 (${e.status})`;
  }
  if (e?.name === 'AbortError') return '응답이 없습니다 (시간 초과)';
  return '응답이 없습니다. Mac이 잠자기 중이거나 Tailscale 연결이 끊겼을 수 있습니다';
}

// ---------- model ----------

let state = null; // GET api/state: { sessions, items, order, notes }
let stateText = ''; // the raw body: a push that changed nothing does no work
let sessById = new Map();
let query = '';
const net = { offline: false, detail: '', loaded: false };

const ui = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
    return { folded: { ...v.folded }, more: { ...v.more } };
  } catch {
    return { folded: {}, more: {} };
  }
})();

function saveUi() {
  const keep = new Set([...(state?.sessions ?? []).map((s) => s.id), '__pinned']);
  for (const m of [ui.folded, ui.more]) for (const k of Object.keys(m)) if (!keep.has(k) || !m[k]) delete m[k];
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(ui));
  } catch {
    // storage unavailable (private mode): the folds just are not remembered
  }
}

const itemsOf = () => state?.items ?? {};

function sessionOf(it) {
  return sessById.get(it?.session) ?? { id: it?.session ?? '?', kind: 'cli', label: '알 수 없음', name: '', project: '', place: '' };
}

const isLive = (s) => Boolean(s.lastActive) && now() - Date.parse(s.lastActive) < LIVE_MS;

function avatarSpec(s) {
  return AVATAR[s?.kind] ?? ['av-custom', [...String(s?.label ?? '').trim()][0]?.toUpperCase() ?? '?'];
}

function avatar(s, size = '') {
  const [cls, ch] = avatarSpec(s);
  return h('span', { class: `av ${cls}${size ? ` ${size}` : ''}`, 'aria-hidden': 'true' }, ch);
}

function paintAvatar(el, s, size) {
  const [cls, ch] = avatarSpec(s);
  el.className = `av ${cls} ${size}`;
  el.textContent = ch;
}

function sender(it) {
  const s = sessionOf(it);
  const label = s.label || s.name || '?';
  const title = s.title || label;
  const rest = [title !== label ? label : '', it?.updated ? rel(it.updated, true) : ''].filter(Boolean).join(' · ');
  return { s, label, title, rest };
}

const badge = (it) => h('span', { class: `badge k-${kindOf(it)}` }, BADGE[kindOf(it)]);

/** Sidebar groups as on the desktop: pinned items first, then one per agent session. */
function groups() {
  const items = itemsOf();
  const tokens = nrm(query).split(/\s+/).filter(Boolean);
  const hay = (it) => {
    const s = sessionOf(it);
    return nrm([it.title, it.path, it.url, s.title, s.label, s.name, s.project, s.place, BADGE[kindOf(it)]].filter(Boolean).join('\n'));
  };
  const ok = (it) => !tokens.length || tokens.every((t) => hay(it).includes(t));
  const out = [];
  const pinned = Object.values(items).filter((i) => i.pinned && ok(i)).sort(byUpdated);
  if (pinned.length) out.push({ key: '__pinned', pinned: true, ids: pinned.map((i) => i.id) });
  const listed = new Set();
  for (const s of state?.sessions ?? []) {
    for (const id of s.itemIds ?? []) listed.add(id);
    const ids = (s.itemIds ?? []).filter((id) => items[id] && !items[id].pinned && ok(items[id]));
    if (ids.length) out.push({ key: s.id, session: s, ids });
  }
  const loose = new Map(); // items whose session the app did not list
  for (const it of Object.values(items).sort(byUpdated)) {
    if (listed.has(it.id) || it.pinned || !ok(it)) continue;
    const key = it.session ?? '?';
    if (!loose.has(key)) loose.set(key, { key, session: sessionOf(it), ids: [] });
    loose.get(key).ids.push(it.id);
  }
  out.push(...loose.values());
  return out;
}

// ---------- list screen ----------

let touching = false; // a finger is down on the list: a redraw now would swallow the tap
let listDirty = false;

function rowEl(it, withAvatar) {
  const sub = [h('span', { class: 'ellip' }, rel(it.updated, true))];
  if (it.revision > 1) sub.push(h('span', { class: 'rev' }, `r${it.revision}`));
  if (withAvatar) sub.unshift(avatar(sessionOf(it), 'xs'));
  const flags = [];
  if (it.waiting) flags.push(h('span', { class: 'wdot', role: 'img', 'aria-label': '메모 기다리는 중' }));
  if (it.unread) flags.push(h('span', { class: 'dot', role: 'img', 'aria-label': '안 읽음' }));
  return h('a', { class: `row${it.unread ? ' unread' : ''}`, href: itemPath(it.id), 'data-id': it.id },
    badge(it),
    h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, titleOf(it)), h('span', { class: 'row-sub' }, sub)),
    flags.length ? h('span', { class: 'row-flags' }, flags) : null);
}

function headEl(g, folded) {
  const items = itemsOf();
  const unread = g.ids.filter((id) => items[id].unread).length;
  const count = h('span', { class: `g-count${folded && unread ? ' has-unread' : ''}` }, String(g.ids.length));
  const common = { class: 'g-head', type: 'button', 'aria-expanded': String(!folded), 'data-key': g.key };
  if (g.pinned) {
    return h('button', common, h('span', { class: 'g-ic' }, icon('pin')), h('span', { class: 'g-text' }, h('span', { class: 'g-name' }, '고정')), count, h('span', { class: 'g-chev' }, icon('chev')));
  }
  const s = g.session;
  const agent = s.label || s.name || '?';
  const name = s.title || agent;
  const sub = [agent !== name ? agent : '', s.project !== name ? s.project : '', s.place].filter(Boolean).join(' · ');
  let status = null;
  if (s.waiting) status = h('span', { class: 'wait' }, '메모 대기');
  else if (isLive(s)) status = h('span', { class: 'live', role: 'img', 'aria-label': '방금 보냄' });
  return h('button', common,
    avatar(s),
    h('span', { class: 'g-text' }, h('span', { class: 'g-name ellip' }, name), sub ? h('span', { class: 'g-sub ellip' }, sub) : null),
    status, folded ? count : null, h('span', { class: 'g-chev' }, icon('chev')));
}

function emptyEl(title, text) {
  return h('div', { class: 'list-empty' }, h('b', null, title), text);
}

function buildList() {
  const frag = document.createDocumentFragment();
  if (!state) {
    frag.append(emptyEl('불러오는 중…', ''));
    return frag;
  }
  const items = itemsOf();
  const gs = groups();
  if (!gs.length) {
    frag.append(Object.keys(items).length
      ? emptyEl('검색 결과가 없습니다', '다른 말로 찾아 보세요.')
      : emptyEl('여기에 띄운 파일이 쌓입니다', '에이전트가 peek show 로 띄운 결과물이 이 목록에 나타납니다.'));
  }
  const filtering = nrm(query).trim().length > 0;
  for (const g of gs) {
    const folded = !filtering && Boolean(ui.folded[g.key]);
    const all = filtering || Boolean(ui.more[g.key]);
    const shown = !all && g.ids.length > FOLD ? g.ids.slice(0, FOLD) : g.ids;
    const hidden = g.ids.length - shown.length;
    const group = h('section', { class: `group${folded ? ' folded' : ''}` }, headEl(g, folded));
    if (!folded) {
      for (const id of shown) group.append(rowEl(items[id], Boolean(g.pinned)));
      if (hidden > 0) group.append(h('button', { class: 'more', type: 'button', 'data-act': 'more', 'data-key': g.key }, `${hidden}개 더 보기`));
      else if (!filtering && g.ids.length > FOLD) group.append(h('button', { class: 'more', type: 'button', 'data-act': 'less', 'data-key': g.key }, '접기'));
    }
    frag.append(group);
  }
  if (session?.host) frag.append(h('p', { class: 'list-foot' }, `${session.host.split('.')[0]} · peek ${session.version ?? ''}`.trim()));
  return frag;
}

function renderList() {
  if (touching) {
    listDirty = true;
    return;
  }
  listDirty = false;
  $('list').replaceChildren(buildList());
}

function bindList() {
  const list = $('list');
  list.addEventListener('touchstart', () => { touching = true; }, { passive: true });
  const release = () => {
    touching = false;
    if (listDirty) renderList();
  };
  list.addEventListener('touchend', release, { passive: true });
  list.addEventListener('touchcancel', release, { passive: true });
  list.addEventListener('click', (e) => {
    const link = e.target.closest('a.row');
    if (link) {
      if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      openItem(link.dataset.id);
      return;
    }
    const btn = e.target.closest('button[data-key]');
    if (!btn) return;
    const key = btn.dataset.key;
    if (btn.classList.contains('g-head')) ui.folded[key] = !ui.folded[key];
    else if (btn.dataset.act === 'more') ui.more[key] = true;
    else if (btn.dataset.act === 'less') ui.more[key] = false;
    saveUi();
    renderList();
  });
  const search = $('search');
  search.addEventListener('input', () => {
    query = search.value;
    $('search-clear').hidden = query.length === 0;
    renderList();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') search.blur(); // the keyboard's "검색" key puts the keyboard away; results are already live
  });
  $('search-clear').addEventListener('click', () => {
    search.value = '';
    query = '';
    $('search-clear').hidden = true;
    renderList();
    search.focus();
  });
}

// ---------- item screen ----------

let route = { name: 'list' };
let cur = null; // viewRev = selection (null follows latest), shown = requested stage, loadedRev = visible frame
const drafts = new Map(); // note text per item, so leaving an item neither loses nor misdirects it
let sending = false;
let cleanupTimer = 0;
let toastTimer = 0;

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  el.style.animation = 'none'; // restart the entrance animation for a repeated toast (CSSOM)
  void el.offsetWidth;
  el.style.removeProperty('animation');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

function stageClear() {
  const stage = $('stage');
  for (const el of stage.querySelectorAll('.frame, .stage-msg')) el.remove();
  $('progress').hidden = true;
}

function stageMessage(iconName, title, text, extra) {
  stageClear();
  $('stage').append(h('div', { class: 'stage-msg' }, icon(iconName, 'stage-ic'), h('h3', null, title), text ? h('p', null, text) : null, extra));
}

function mountFrame(it, rev) {
  const stage = $('stage');
  for (const f of stage.querySelectorAll('.frame.pending, .stage-msg')) f.remove();
  const old = stage.querySelector('.frame');
  // A new element each time: pointing an existing frame at another URL would add a history entry that the phone's
  // back button then has to step through. The old frame stays on screen until the new one has loaded.
  const frame = h('iframe', {
    class: old ? 'frame pending' : 'frame',
    sandbox: 'allow-scripts',
    referrerpolicy: 'no-referrer',
    title: titleOf(it),
  });
  const done = () => {
    clearTimeout(timer);
    if (!frame.isConnected) return; // a newer revision or navigation superseded this load
    frame.classList.remove('pending');
    old?.remove();
    cur.loadedRev = rev;
    syncSend();
    $('progress').hidden = true;
  };
  const timer = setTimeout(done, 20000);
  frame.addEventListener('load', done, { once: true });
  $('progress').hidden = false;
  frame.src = at(`v/${encodeURIComponent(it.id)}?rev=${rev}`).href;
  stage.append(frame);
}

/** Build the stage for what the person asked for. Returns nothing; cur.shown remembers what it was built for. */
function mountStage(it) {
  const rev = cur.viewRev ?? it.revision;
  if (isWebUrl(it)) {
    cur.loadedRev = rev;
    stageMessage('monitor', '데스크톱에서만 열 수 있습니다', 'URL 항목은 폰에서 열지 않습니다. Mac의 peek에서 열어 주세요.', it.url ? h('p', { class: 'detail' }, it.url) : null);
  } else if (it.kind === 'pdf') {
    cur.loadedRev = rev;
    stageMessage('doc', 'PDF 문서', 'PDF는 브라우저의 PDF 보기로 새 탭에 엽니다.',
      h('a', { class: 'primary', href: at(`v/${encodeURIComponent(it.id)}?rev=${rev}`).href, target: '_blank', rel: 'noopener noreferrer' }, 'PDF 열기'));
  } else {
    mountFrame(it, rev);
  }
  cur.shown = { kind: it.kind, rev: cur.viewRev, live: it.revision };
}

function syncStage(it) {
  const want = { kind: it.kind, rev: cur.viewRev, live: it.revision };
  const shown = cur.shown;
  if (!shown || shown.kind !== want.kind || shown.rev !== want.rev) {
    mountStage(it);
  } else if (want.rev == null && shown.live !== want.live) {
    mountStage(it); // the file changed while it was open: load it again
    toast(`r${it.revision}로 갱신됨`);
  }
}

function renderBar(it) {
  const k = kindOf(it);
  $('bar-badge').className = `badge k-${k}`;
  $('bar-badge').textContent = BADGE[k];
  $('bar-name').textContent = titleOf(it);
  const { s, title, rest } = sender(it);
  paintAvatar($('bar-av'), s, 'xs');
  $('bar-from').replaceChildren(h('b', null, title), rest ? ` · ${rest}` : '');
  const revs = it.revisions ?? [];
  const multi = revs.length > 1;
  const shown = cur.viewRev ?? it.revision ?? 1;
  const old = cur.viewRev != null && cur.viewRev !== it.revision;
  const txt = it.revision > 1 || multi ? `r${shown}` : '';
  $('rev-btn').hidden = !multi;
  $('rev-btn').classList.toggle('old', old);
  $('rev-txt').textContent = txt;
  $('rev-plain').hidden = multi || !txt;
  $('rev-plain').textContent = txt;
}

function renderBand(it) {
  const old = cur.viewRev != null && cur.viewRev !== it.revision;
  $('band').hidden = !old;
  if (!old) return;
  const r = (it.revisions ?? []).find((x) => x.rev === cur.viewRev);
  $('band-text').textContent = `r${cur.viewRev}${r ? ` · ${rel(r.at, true)}` : ''} 버전을 보는 중 (최신 r${it.revision})`;
}

function renderNotes(it) {
  const list = state?.notes?.[it.id] ?? [];
  const box = $('note-list');
  // Rebuilt only when a note came or the minute turned (their "3분 전" labels), and kept where the person scrolled it.
  const ids = `${it.id}:${list.map((n) => n.note_id).join()}`;
  const sig = `${ids}|${Math.floor(now() / 60000)}`;
  if (box.dataset.sig !== sig) {
    const top = box.scrollTop;
    box.replaceChildren(...list.map((n) => h('div', { class: 'note' }, h('span', { class: 'note-meta' }, `${rel(n.created, true)} · r${n.revision}`), n.text)));
    box.scrollTop = box.dataset.ids === ids ? top : box.scrollHeight;
    box.dataset.sig = sig;
    box.dataset.ids = ids;
  }
  const wait = $('note-wait');
  wait.hidden = !it.waiting;
  if (it.waiting) {
    const { s, label } = sender(it);
    wait.replaceChildren(avatar(s, 'sm'), h('span', { class: 'ellip' }, `${label}${iga(label)} 메모를 기다리는 중`));
  }
}

function itemMissing(loaded) {
  $('bar-badge').className = 'badge k-other';
  $('bar-badge').textContent = BADGE.other;
  $('bar-name').textContent = loaded ? '항목을 찾을 수 없습니다' : '불러오는 중…';
  $('bar-av').className = 'av xs';
  $('bar-av').textContent = '';
  $('bar-from').textContent = '';
  $('rev-btn').hidden = true;
  $('rev-plain').hidden = true;
  $('band').hidden = true;
  $('notes').hidden = true;
  if (loaded) {
    stageMessage('doc', '항목을 찾을 수 없습니다', '목록에서 지워졌거나 주소가 잘못되었습니다.', h('button', { class: 'primary', type: 'button', 'data-act': 'to-list' }, '목록으로'));
    cur.shown = null;
    cur.loadedRev = null;
  } else {
    stageClear();
  }
}

function renderItem() {
  if (route.name !== 'item' || !cur) return;
  const it = state ? itemsOf()[cur.id] : null;
  if (!it) {
    itemMissing(Boolean(state));
    document.title = 'peek';
    return;
  }
  if (cur.viewRev != null && !(it.revisions ?? []).some((r) => r.rev === cur.viewRev && r.available)) cur.viewRev = null; // that copy is gone
  $('notes').hidden = false;
  document.title = `${titleOf(it)} · peek`;
  renderBar(it);
  renderBand(it);
  syncStage(it);
  renderNotes(it);
  syncSend();
  if (!cur.readSent || it.unread) markRead(it);
}

function markRead(it) {
  if (document.hidden || cur.reading) return;
  cur.readSent = true;
  cur.reading = true;
  post('api/read', { id: it.id }).catch(() => { /* the dot just stays until the next push */ }).finally(() => {
    if (cur) cur.reading = false;
  });
}

// ---------- notes ----------

const noteEl = () => $('note');

function autoGrow() {
  const el = noteEl();
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight + 2, 128)}px`;
}

function setNoteErr(msg) {
  $('note-err').hidden = !msg;
  $('note-err').textContent = msg;
  noteEl().classList.toggle('failed', Boolean(msg));
}

function syncSend() {
  $('send').disabled = !cur?.loadedRev || sending || !noteEl().value.trim();
}

function noteFailure(e) {
  if (e instanceof HttpError) {
    if (e.status === 404) return '이 항목은 목록에서 지워졌습니다';
    if (e.status === 413) return '메모가 너무 깁니다';
    if (e.status === 400) return /revision/.test(e.message) ? '그 버전은 더 이상 보관되어 있지 않습니다' : '메모는 1~20000자여야 합니다';
  }
  return describe(e);
}

async function sendNote() {
  const it = cur && itemsOf()[cur.id];
  const revision = cur?.loadedRev;
  const draft = noteEl().value;
  const text = draft.trim();
  if (!it || !revision || !text || sending) return;
  sending = true;
  syncSend();
  try {
    const note = await post('api/note', { id: it.id, text, revision });
    addNote(note);
    if (drafts.get(it.id) === draft) drafts.delete(it.id);
    if (cur?.id === it.id && noteEl().value === draft) {
      noteEl().value = '';
      autoGrow();
      setNoteErr('');
      noteEl().blur(); // put the keyboard away: the sent note is in the list above
    }
  } catch (e) {
    if (cur?.id === it.id) setNoteErr(`보내지 못했습니다 · ${noteFailure(e)}`);
  } finally {
    sending = false;
    syncSend();
  }
}

/** A note from the POST reply or the SSE stream; both can deliver the same one. */
function addNote(note) {
  if (!state || !note?.artifact_id) return;
  const list = (state.notes[note.artifact_id] ??= []);
  if (list.some((n) => n.note_id === note.note_id)) return;
  list.push(note);
  if (list.length > 20) list.shift();
  if (cur?.id === note.artifact_id) renderNotes(itemsOf()[cur.id] ?? { id: cur.id });
}

function bindNotes() {
  const el = noteEl();
  el.addEventListener('input', () => {
    autoGrow();
    syncSend();
    if (!$('note-err').hidden) setNoteErr('');
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendNote();
    }
  });
  const send = $('send');
  send.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the focus (and the keyboard) where it is until the send is done
  send.addEventListener('click', sendNote);
}

// ---------- version sheet ----------

let sheetOpener = null;

function openSheet() {
  const it = cur && itemsOf()[cur.id];
  if (!it) return;
  const viewing = cur.viewRev ?? it.revision;
  const rows = [...(it.revisions ?? [])].reverse().map((r) => {
    const latest = r.rev === it.revision;
    const tags = [];
    if (latest) tags.push(h('span', { class: 's-tag' }, '최신'));
    if (!r.available) tags.push(h('span', { class: 's-tag na' }, '보관 안 됨'));
    const active = r.rev === viewing;
    return h('button', { class: `sheet-row${active ? ' active' : ''}`, type: 'button', 'data-rev': String(r.rev), 'aria-current': active ? 'true' : null, disabled: r.available ? null : true },
      h('span', { class: 's-rev' }, `r${r.rev}`), h('span', { class: 's-time' }, rel(r.at, true)), tags,
      h('span', { class: 's-check' }, active ? icon('check') : null));
  });
  $('sheet-file').textContent = fileName(it);
  $('sheet-list').replaceChildren(...rows);
  sheetOpener = document.activeElement;
  behindSheet(true);
  $('sheet').hidden = false;
  $('sheet-panel').focus({ preventScroll: true });
}

/** A modal sheet: what is behind it is out of reach for taps, the keyboard and screen readers. */
function behindSheet(on) {
  for (const id of ['bar', 'stage', 'notes']) $(id).inert = on;
}

function closeSheet() {
  if ($('sheet').hidden) return;
  $('sheet').hidden = true;
  behindSheet(false);
  sheetOpener?.focus?.({ preventScroll: true });
  sheetOpener = null;
}

function pickRevision(rev) {
  const it = cur && itemsOf()[cur.id];
  if (!it) return;
  cur.viewRev = rev === it.revision ? null : rev;
  closeSheet();
  renderItem();
}

// ---------- navigation (history API) ----------

let animateNext = false; // the next popstate comes from our own back button, so slide; a swipe-back already animated

function currentRoute() {
  const prefix = `${ROOT.pathname}i/`;
  if (location.pathname.startsWith(prefix)) {
    try {
      const id = decodeURIComponent(location.pathname.slice(prefix.length));
      if (id && !id.includes('/')) return { name: 'item', id };
    } catch { /* malformed escape: treat as the list */ }
  }
  return { name: 'list' };
}

function enterItem(id) {
  clearTimeout(cleanupTimer);
  if (cur?.id === id) return;
  if (cur) drafts.set(cur.id, noteEl().value);
  cur = { id, viewRev: null, shown: null, loadedRev: null, readSent: false, reading: false };
  stageClear();
  closeSheet();
  noteEl().value = drafts.get(id) ?? '';
  setNoteErr('');
  autoGrow();
  syncSend();
  $('toast').hidden = true;
}

function leaveItem() {
  if (!cur) return;
  drafts.set(cur.id, noteEl().value);
  closeSheet();
  const left = cur.id;
  clearTimeout(cleanupTimer);
  // after the slide-out: drop the frame (stops media, frees memory) and forget the item
  cleanupTimer = setTimeout(() => {
    if (cur?.id !== left || route.name === 'item') return;
    stageClear();
    cur = null;
  }, 320);
}

function applyRoute(next, animate) {
  const wasItem = route.name === 'item';
  route = next;
  const app = $('app');
  app.classList.toggle('instant', !animate);
  if (next.name === 'item') enterItem(next.id);
  else leaveItem();
  app.dataset.screen = next.name;
  const onItem = next.name === 'item';
  $('list-screen').inert = onItem;
  $('list-screen').setAttribute('aria-hidden', String(onItem));
  $('item-screen').inert = !onItem;
  $('item-screen').setAttribute('aria-hidden', String(!onItem));
  if (onItem) {
    renderItem();
    $('bar-name').focus({ preventScroll: true });
  } else {
    document.title = 'peek';
    if (wasItem) $('list').querySelector(`a.row[data-id="${CSS.escape(cur?.id ?? '')}"]`)?.focus({ preventScroll: true });
  }
}

function openItem(id) {
  const depth = (history.state?.depth ?? 0) + 1;
  history.pushState({ peek: 1, depth }, '', itemPath(id));
  applyRoute({ name: 'item', id }, true);
}

function goBack() {
  if ((history.state?.depth ?? 0) > 0) {
    animateNext = true;
    history.back(); // popstate does the rest
    return;
  }
  // entered straight on an item (a link from the agent): there is no list entry behind this one to step back to
  history.replaceState({ peek: 1, depth: 0 }, '', ROOT.pathname);
  applyRoute({ name: 'list' }, true);
}

function bindNav() {
  window.addEventListener('popstate', () => {
    const animate = animateNext;
    animateNext = false;
    applyRoute(currentRoute(), animate);
  });
  $('back').addEventListener('click', goBack);
  $('rev-btn').addEventListener('click', openSheet);
  $('band-latest').addEventListener('click', () => pickRevision(cur ? itemsOf()[cur.id]?.revision : null));
  $('sheet-scrim').addEventListener('click', closeSheet);
  $('sheet-close').addEventListener('click', closeSheet);
  $('sheet-list').addEventListener('click', (e) => {
    const row = e.target.closest('button[data-rev]');
    if (row && !row.disabled) pickRevision(Number(row.dataset.rev));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });
  $('stage').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="to-list"]')) goBack();
  });
}

// ---------- connection ----------

const connBanners = ['conn-list', 'conn-item'];

function buildConn() {
  for (const id of connBanners) {
    $(id).replaceChildren(
      h('span', { class: 'spin', 'aria-hidden': 'true' }),
      h('span', { class: 'conn-text' }, h('b', null, 'Mac의 peek에 연결할 수 없습니다'), h('span', { class: 'conn-sub' }, '다시 연결하는 중…')),
      h('button', { class: 'conn-btn', type: 'button', 'data-act': 'retry' }, '다시 시도'));
  }
}

function renderNet() {
  const banner = net.offline && net.loaded;
  for (const id of connBanners) $(id).hidden = !banner;
  $('offline').hidden = !(net.offline && !net.loaded);
  $('offline-detail').textContent = net.offline ? net.detail : '';
}

function setOffline(e) {
  net.offline = true;
  net.detail = describe(e);
  renderNet();
}

function setOnline() {
  if (!net.offline) return;
  net.offline = false;
  renderNet();
}

let flight = null;
let again = false;

/** Fetch the whole state and redraw if it differs. Calls made while one is running collapse into one more run. */
function refreshState() {
  if (flight) {
    again = true;
    return flight;
  }
  flight = (async () => {
    try {
      do {
        again = false;
        let text;
        try {
          // Every SSE open fetches state. A restarted app needs this ID even when the JSON is unchanged.
          const url = at('api/state');
          if (route.name === 'item' && cur?.shown) url.searchParams.set('view', cur.id);
          const res = await fetchTimeout(url);
          if (!res.ok) throw await failure(res);
          syncClock(res);
          text = await res.text();
        } catch (e) {
          setOffline(e);
          return;
        }
        setOnline();
        if (text === stateText) continue;
        stateText = text;
        state = JSON.parse(text);
        applyState();
      } while (again);
    } finally {
      flight = null;
    }
  })();
  return flight;
}

function applyState() {
  sessById = new Map((state.sessions ?? []).map((s) => [s.id, s]));
  state.notes ??= {};
  saveUi();
  if (!net.loaded) {
    net.loaded = true;
    renderNet();
  }
  renderList();
  renderItem();
}

let es = null;
let esBackoff = 1000;
let esTimer = 0;
let offlineTimer = 0;
let pushTimer = 0;

function connect() {
  clearTimeout(esTimer);
  es?.close();
  es = new EventSource(at('api/events'));
  es.addEventListener('open', () => {
    esBackoff = 1000;
    clearTimeout(offlineTimer);
    refreshState(); // anything pushed while the stream was down is only in the state
  });
  es.addEventListener('state', () => {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(refreshState, 120);
  });
  es.addEventListener('note', (e) => {
    try {
      addNote(JSON.parse(e.data));
    } catch { /* a malformed event: the state push that follows has the note */ }
  });
  es.addEventListener('error', () => {
    // EventSource retries a dropped stream by itself, but gives up for good on an HTTP error; then retry here.
    if (es.readyState === EventSource.CLOSED) {
      es.close();
      esTimer = setTimeout(connect, esBackoff);
      esBackoff = Math.min(esBackoff * 2, 15000);
    }
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(probe, 1500); // a blip is not an outage: ask once before saying so
  });
}

/** One small request that proves the Mac answers. It also picks up a new write token after an app restart. */
async function probe() {
  if (document.hidden) return;
  try {
    await refreshSession();
  } catch (e) {
    setOffline(e);
    return;
  }
  if (net.offline || !state) {
    setOnline();
    refreshState();
  }
  if (!es || es.readyState === EventSource.CLOSED) connect();
}

function retryNow() {
  const btn = $('refresh');
  btn.classList.remove('spinning');
  void btn.offsetWidth;
  btn.classList.add('spinning');
  probe().then(refreshState);
}

// ---------- viewport, links, timers ----------

/** While a keyboard is up, #app is sized to the visual viewport so the note field is never behind it. */
function fitViewport() {
  const vv = window.visualViewport;
  const root = document.documentElement.style;
  if (!vv || vv.scale > 1.01) { // pinch-zoomed: leave the layout alone
    root.removeProperty('--vvh');
    root.removeProperty('--vvt');
    return;
  }
  root.setProperty('--vvh', `${vv.height}px`);
  root.setProperty('--vvt', `${vv.offsetTop}px`);
}

function tick() {
  if (document.hidden) return;
  renderList();
  if (route.name === 'item' && cur) {
    const it = itemsOf()[cur.id];
    if (it) {
      renderBar(it);
      renderBand(it);
      renderNotes(it);
    }
  }
}

function start() {
  buildConn();
  bindList();
  bindNotes();
  bindNav();
  fitViewport();
  window.visualViewport?.addEventListener('resize', fitViewport);
  window.visualViewport?.addEventListener('scroll', fitViewport);
  window.addEventListener('resize', fitViewport);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="retry"]')) retryNow();
  });
  $('offline-retry').addEventListener('click', retryNow);
  $('refresh').addEventListener('click', retryNow);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    fitViewport();
    probe();
    refreshState();
    if (route.name === 'item' && cur && state) renderItem(); // an item opened in a background tab is read now
  });
  window.addEventListener('online', probe);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      connect();
      probe();
    }
  });
  window.addEventListener('pagehide', () => es?.close());
  setInterval(probe, PROBE_MS);
  setInterval(tick, TICK_MS);

  history.replaceState(history.state?.peek ? history.state : { peek: 1, depth: 0 }, '');
  renderList();
  applyRoute(currentRoute(), false);
  connect();
  refreshState();
}

start();
