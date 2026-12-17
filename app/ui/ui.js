'use strict';

// peek UI (DESIGN.md §7): agent-session sidebar, address-bar style top bar, one or two preview panes,
// notes bar, and the ⌘K / ⌃Tab / revision overlays.
// The previews are native views that paint above this page, so anything drawn over them goes through
// overlay(): the app hides the views and hands back screenshots that are laid in their place.
// Narrow windows (docked beside a terminal, < NARROW_W) swap the sidebar for a 44px icon rail whose
// session list opens as a flyout over the preview; a window taller than wide stacks two panes top over bottom.

const api = window.peek;
const $ = (id) => document.getElementById(id);
const noop = () => {};
const isMac = api.platform === 'darwin';
const MOD = isMac ? '⌘' : 'Ctrl+';
const CTRL_TAB = isMac ? '⌃Tab' : 'Ctrl+Tab';
const CTRL_SHIFT_TAB = isMac ? '⌃⇧Tab' : 'Ctrl+Shift+Tab';
const TOGGLE_KEY = isMac ? '⌘⌥P' : 'Ctrl+Alt+P';
const FOLD = 5; // items shown per session before "N개 더"
const MRU_MAX = 8; // rows in the ⌃Tab switcher
const SWITCHER_DELAY = 120; // a quick ⌃Tab tap flips to the last item without drawing the switcher
const NARROW_W = 1000; // window widths below this turn the sidebar into the icon rail

const BADGE = { html: 'HTML', markdown: 'MD', image: 'IMG', video: 'VID', audio: 'AUD', pdf: 'PDF', csv: 'CSV', text: 'TXT', url: 'URL', other: 'FILE' };
const DIFFABLE = new Set(['markdown', 'text', 'csv', 'html']);
const AVATAR = {
  omp: ['av-omp', 'O'],
  claude: ['av-claude', 'C'],
  codex: ['av-codex', 'X'],
  terminal: ['av-term', '>'],
  cli: ['av-term', '>'],
  manual: ['av-manual', '나'],
};

const svg = (body) => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
const I = {
  pin: svg('<path d="M6 2.5h4l-.5 4 2 2v1h-7v-1l2-2zM8 9.5V14"/>'),
  x: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  chev: svg('<path d="M4 6l4 4 4-4"/>'),
  search: svg('<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3.3 3.3"/>'),
  split: svg('<rect x="2" y="3" width="12" height="10" rx="1.6"/><path d="M8 3v10"/>'),
  paneL: svg('<rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="M3.6 3.5H8v9H3.6A1.6 1.6 0 0 1 2 10.9V5.1a1.6 1.6 0 0 1 1.6-1.6z" fill="currentColor" stroke="none"/>'),
  paneR: svg('<rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="M8 3.5h4.4A1.6 1.6 0 0 1 14 5.1v5.8a1.6 1.6 0 0 1-1.6 1.6H8z" fill="currentColor" stroke="none"/>'),
  folder: svg('<path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/>'),
  trash: svg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8h6l.5-8M7 7v3.5M9 7v3.5"/>'),
  install: svg('<path d="M8 2.5v7M5 7l3 3 3-3M3 12.5h10"/>'),
  auto: svg('<path d="M3 6h8.5l-2-2M13 10H4.5l2 2"/>'),
  paneT: svg('<rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="M2 8V5.1a1.6 1.6 0 0 1 1.6-1.6h8.8A1.6 1.6 0 0 1 14 5.1V8z" fill="currentColor" stroke="none"/>'),
  paneB: svg('<rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="M2 8v2.9a1.6 1.6 0 0 0 1.6 1.6h8.8a1.6 1.6 0 0 0 1.6-1.6V8z" fill="currentColor" stroke="none"/>'),
  splitStack: svg('<rect x="2" y="3" width="12" height="10" rx="1.6"/><path d="M2 8h12"/>'),
  swapH: svg('<path d="M3 5.5h9M9.5 3 12 5.5 9.5 8M13 10.5H4M6.5 8 4 10.5 6.5 13"/>'),
  swapV: svg('<path d="M5.5 3v9M3 9.5 5.5 12 8 9.5M10.5 13V4M8 6.5 10.5 4 13 6.5"/>'),
};

// ---------- model ----------

let state = null;
let M = null; // derived from state on every render: which panes, which one is focused, current item
let sessById = new Map();
let query = '';
let cursorId = null; // keyboard cursor in the sidebar, distinct from the item that is open
let rowOrder = []; // visible sidebar rows, top to bottom
const fly = { key: null, ids: [] }; // the rail flyout: which group is open and its item ids, top to bottom
let lastSelId = null;
let narrow = window.innerWidth < NARROW_W; // body.narrow: the sidebar is the icon rail
const portraitMq = window.matchMedia('(orientation: portrait)');
/** A window taller than wide stacks two panes top over bottom (ui.css reads the same media query). */
const stacked = () => portraitMq.matches;
const paneWord = (side) => (stacked() ? (side === 'left' ? '위' : '아래') : side === 'left' ? '왼쪽' : '오른쪽');

const UI_KEY = 'peek.ui.v1';
// side: sidebar open in a wide window; rail: the rail is shown in a narrow one (remembered separately)
const ui = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
    return { side: v.side !== false, rail: v.rail !== false, folded: { ...v.folded }, more: { ...v.more } };
  } catch {
    return { side: true, rail: true, folded: {}, more: {} };
  }
})();
const sideOpen = () => (narrow ? ui.rail : ui.side);

function saveUi() {
  const keep = new Set([...(state?.sessions ?? []).map((s) => s.id), '__pinned']);
  for (const m of [ui.folded, ui.more]) for (const k of Object.keys(m)) if (!keep.has(k) || !m[k]) delete m[k];
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(ui));
  } catch {
    // storage unavailable: the layout just won't be remembered
  }
}

if (isMac) document.body.classList.add('mac');
document.body.classList.toggle('narrow', narrow);

// ---------- helpers ----------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Skip the DOM write when nothing changed, so hover, focus and scroll survive a state push. */
function setHtml(el, html) {
  if (el._html === html) return false;
  el._html = html;
  el.innerHTML = html;
  return true;
}

function rel(iso, long = false) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  const tail = long ? ' 전' : '';
  if (s < 45) return '방금';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}분${tail}`;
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
const errText = (e) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const kindOf = (it) => (BADGE[it?.kind] ? it.kind : 'other');

function fileName(it) {
  if (it?.path) return it.path.split(/[\\/]/).pop();
  if (it?.url) {
    try {
      const u = new URL(it.url);
      return u.host + (u.pathname === '/' ? '' : u.pathname);
    } catch {
      return it.url;
    }
  }
  return '';
}

function dirOf(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : p;
}

function shortPath(p) {
  const home = state?.userHome;
  return p && home && p.startsWith(home) ? `~${p.slice(home.length)}` : p || '';
}

function sessionOf(it) {
  return sessById.get(it?.session) ?? { id: it?.session ?? '?', kind: 'cli', label: it?.sessionName || it?.session || '알 수 없음', name: it?.sessionName || '', project: '', place: '' };
}

function avatar(s, size = '') {
  const [cls, ch] = AVATAR[s?.kind] ?? ['av-custom', [...String(s?.label ?? '').trim()][0]?.toUpperCase() ?? '?'];
  return `<span class="av ${cls}${size ? ` ${size}` : ''}" aria-hidden="true">${esc(ch)}</span>`;
}

/** label: the agent ("omp"); title: what its session is doing (see sessionTitle in store.js), the part that tells sessions apart. */
function sender(it) {
  const s = sessionOf(it);
  const label = s.label || s.name || '?';
  const title = s.title || label;
  const rest = [title !== label ? label : '', it?.updated ? rel(it.updated) : ''].filter(Boolean).join(' · ');
  const tip = [title, `${label} · ${[s.project, s.place].filter(Boolean).join(' · ')}`, s.cwd, it?.updated ? `보냄 ${rel(it.updated, true)}` : ''].filter(Boolean).join('\n');
  return { s, label, title, rest, tip };
}

const badge = (it) => `<span class="badge k-${kindOf(it)}">${BADGE[kindOf(it)]}</span>`;

let toastTimer = 0;
function toast(msg, bad = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('bad', bad);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, bad ? 4200 : 1800);
}

/** Fire an app command; failures surface as a toast instead of an unhandled rejection. */
async function act(channel, ...args) {
  try {
    await api.invoke(channel, ...args);
    return true;
  } catch (e) {
    toast(errText(e), true);
    return false;
  }
}

// ---------- derived view ----------

function derive() {
  const items = state.items ?? {};
  const v = state.view ?? {};
  sessById = new Map((state.sessions ?? []).map((s) => [s.id, s]));
  const cmp = v.compare && items[v.compare.id] ? v.compare : null;
  const diff = cmp?.mode === 'diff'; // one document: the change view takes the whole width
  const split = !diff && (Boolean(v.split) || Boolean(cmp));
  const focus = split && v.focus === 'right' ? 'right' : 'left';
  const known = (p) => (p && items[p.id] ? p : null);
  const pane = { left: known(v.left), right: split ? known(v.right) : null };
  const cp = pane[focus];
  M = { cmp, diff, split, focus, other: focus === 'left' ? 'right' : 'left', pane, cur: cp ? items[cp.id] : null, curRev: cp?.rev ?? null };
}

/** Item ids by recency, the one in the focused pane first. */
function mruIds() {
  const items = state.items ?? {};
  const out = [];
  const seen = new Set();
  const push = (id) => {
    if (id && items[id] && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  push(M.pane[M.focus]?.id);
  for (const id of state.mru ?? []) push(id);
  for (const it of Object.values(items).sort(byUpdated)) push(it.id);
  return out;
}

// ---------- top bar ----------

function crumbHtml() {
  const it = M.cur;
  if (!it) return '<span class="crumb-empty">peek</span>';
  const { s, title, rest, tip } = sender(it);
  const revs = it.revisions ?? [];
  const multi = revs.length > 1;
  const shown = M.curRev ?? it.revision ?? 1;
  const old = M.curRev != null && M.curRev !== it.revision;
  const name = fileName(it);
  const nameTxt = name && name !== it.title ? name : '';
  const revTxt = it.revision > 1 || multi ? `r${shown}` : '';
  let rev = '';
  if (nameTxt || revTxt) {
    const inner = `${nameTxt ? `<span class="cr-name">${esc(nameTxt)}</span>` : ''}${revTxt ? `<span class="cr-rev">${nameTxt ? '· ' : ''}${esc(revTxt)}</span>` : ''}`;
    rev = multi
      ? `<button id="btn-rev" class="crumb-rev${nameTxt ? ' named' : ''}${old ? ' old' : ''}" aria-haspopup="menu" title="버전 기록">${inner}${I.chev}</button>`
      : `<span class="crumb-rev plain${nameTxt ? ' named' : ''}">${inner}</span>`;
  }
  const from = `<span class="from" title="${esc(tip)}">${avatar(s, 'sm')}<span class="from-label">${esc(title)}</span>${rest ? `<span class="from-rest"> · ${esc(rest)}</span>` : ''}</span>`;
  return `${badge(it)}<span class="crumb-title" title="${esc(it.path ?? it.url ?? '')}">${esc(it.title)}</span>${rev}<span class="grow"></span>${from}`;
}

function renderBar() {
  const it = M.cur;
  const h = state.history ?? {};
  $('btn-back').disabled = !h.canBack;
  $('btn-fwd').disabled = !h.canForward;
  $('btn-reload').disabled = !it;
  const sp = $('btn-split');
  sp.classList.toggle('on', M.split);
  sp.setAttribute('aria-pressed', String(M.split));
  sp.title = `${M.split ? '나란히 끄기' : '나란히 보기'} (${MOD}\\)`;
  setHtml(sp, stacked() ? I.splitStack : I.split);
  const swap = $('btn-swap');
  const swapLabel = stacked() ? '위아래 바꾸기' : '좌우 바꾸기';
  swap.hidden = !M.split || Boolean(M.cmp);
  swap.title = swapLabel;
  swap.setAttribute('aria-label', swapLabel);
  setHtml(swap, stacked() ? I.swapV : I.swapH);
  $('btn-ext').disabled = !it;
  $('btn-reveal').disabled = !it?.path;
  $('btn-copy').disabled = !it;
  const pin = $('btn-pin');
  pin.disabled = !it;
  pin.classList.toggle('on', Boolean(it?.pinned));
  pin.title = it?.pinned ? '고정 해제' : '고정';
  pin.setAttribute('aria-pressed', String(Boolean(it?.pinned)));
  $('btn-side').setAttribute('aria-pressed', String(sideOpen()));
  // a collapsed sidebar would hide the "new" dots, so the toggle carries one
  $('btn-side').classList.toggle('has-dot', !sideOpen() && Object.values(state.items ?? {}).some((i) => i.unread));
  setHtml($('crumb'), crumbHtml());
}

// ---------- sidebar ----------

/** Sidebar groups: pinned items first, then one per agent session. The rail passes '' (it has no search box). */
function sidebarGroups(q = query) {
  const items = state.items ?? {};
  const sessions = state.sessions ?? [];
  const tokens = nrm(q).split(/\s+/).filter(Boolean);
  const hay = (it) => {
    const s = sessionOf(it);
    return nrm([it.title, it.path, it.url, s.label, s.name, s.project, s.place, BADGE[kindOf(it)]].filter(Boolean).join('\n'));
  };
  const ok = (it) => !tokens.length || tokens.every((t) => hay(it).includes(t));
  const groups = [];
  const pinned = Object.values(items).filter((i) => i.pinned && ok(i)).sort(byUpdated);
  if (pinned.length) groups.push({ key: '__pinned', pinned: true, ids: pinned.map((i) => i.id) });
  const listed = new Set();
  for (const s of sessions) {
    for (const id of s.itemIds ?? []) listed.add(id);
    const ids = (s.itemIds ?? []).filter((id) => items[id] && !items[id].pinned && ok(items[id]));
    if (ids.length) groups.push({ key: s.id, session: s, ids });
  }
  const loose = new Map(); // items whose session the app did not list
  for (const it of Object.values(items).sort(byUpdated)) {
    if (listed.has(it.id) || it.pinned || !ok(it)) continue;
    const key = it.session ?? '?';
    if (!loose.has(key)) loose.set(key, { key, session: sessionOf(it), ids: [] });
    loose.get(key).ids.push(it.id);
  }
  groups.push(...loose.values());
  return groups;
}

function rowHtml(it, withAvatar) {
  const l = M.pane.left?.id === it.id;
  const r = M.pane.right?.id === it.id;
  const here = M.focus === 'left' ? l : r;
  const cls = ['row'];
  if (here) cls.push('sel');
  else if (l || r) cls.push('sel2');
  if (it.id === cursorId) cls.push('cur');
  if (it.unread) cls.push('unread');
  const s = sessionOf(it);
  const meta = it.revision > 1 ? `r${it.revision}` : rel(it.updated);
  const ptag = M.split && l !== r ? `<span class="ptag" title="${paneWord(l ? 'left' : 'right')} 칸에 열림">${stacked() ? (l ? I.paneT : I.paneB) : l ? I.paneL : I.paneR}</span>` : '';
  const where = it.path ?? it.url ?? '';
  return `<div class="${cls.join(' ')}" data-id="${esc(it.id)}" role="option" aria-selected="${here}" title="${esc(`${it.title}\n${where}`)}">
    ${badge(it)}
    <span class="row-title">${esc(it.title)}</span>
    ${withAvatar ? avatar(s, 'xs') : ''}${ptag}
    <span class="row-meta">${esc(meta)}</span>
    ${it.waiting ? '<span class="wdot" title="메모 기다리는 중"></span>' : ''}${it.unread ? '<span class="dot" title="새로 옴"></span>' : ''}
    <span class="row-tools">
      <button data-act="pin" title="${it.pinned ? '고정 해제' : '고정'}" aria-label="${it.pinned ? '고정 해제' : '고정'}">${I.pin}</button>
      <button data-act="remove" title="목록에서 빼기" aria-label="목록에서 빼기">${I.x}</button>
    </span>
  </div>`;
}

/** What a group shows about itself in its sidebar head, its flyout head and its rail tooltip. */
function groupInfo(g) {
  const items = state.items ?? {};
  const unread = g.ids.filter((id) => items[id].unread).length;
  if (g.pinned) return { label: '고정', sub: '', live: false, waiting: false, unread, total: g.ids.length };
  const s = g.session;
  const agent = s.label || s.name || '?';
  const label = s.title || agent;
  // the agent and where it runs go small underneath; the project only if the title isn't already it
  const sub = [agent !== label ? agent : '', s.project !== label ? s.project : '', s.place].filter(Boolean).join(' · ');
  return { label, sub, live: Boolean(s.live), waiting: Boolean(s.waiting), unread, total: g.ids.length };
}

/** Waiting for a note wins over "just sent": it is the one that needs the person. */
function statusHtml(s) {
  if (s.waiting) return '<span class="wait" title="메모 기다리는 중">메모 대기</span>';
  if (s.live) return '<span class="live" title="방금 보냄"></span>';
  return '';
}

const sessionTip = (s) => [s.title, s.name, s.cwd, s.waiting ? '메모 기다리는 중' : '', s.live ? '방금 보냄' : ''].filter(Boolean).join('\n');

/**
 * A few characters under a rail avatar. omp titles start with a short tag ("🖼️ PREV: Improve layout" → "PREV"),
 * which is made for this; otherwise the first word that isn't a number ("2026-12-16-meetup" → "meetup").
 */
function railCaption(s) {
  const full = String(s.title || s.project || s.place || s.label || '?').trim();
  const tag = /^[^\p{L}\p{N}]*([\p{L}\p{N}][\p{L}\p{N}_-]{0,7}):/u.exec(full)?.[1];
  const word = tag ?? full.split(/[\s\-_.·/:]+/).find((w) => /\p{L}/u.test(w)) ?? full;
  return [...word].slice(0, 5).join('');
}

function headHtml(g, folded) {
  const info = groupInfo(g);
  const count = `<span class="g-count${folded && info.unread ? ' has-unread' : ''}">${info.total}</span>`;
  const chev = `<span class="g-chev">${I.chev}</span>`;
  if (g.pinned) {
    return `<div class="g-head" data-act="fold" role="button" aria-expanded="${!folded}"><span class="g-ic">${I.pin}</span><span class="g-text"><span class="g-name">${esc(info.label)}</span></span>${count}${chev}</div>`;
  }
  const s = g.session;
  return `<div class="g-head" data-act="fold" role="button" aria-expanded="${!folded}" title="${esc(sessionTip(s))}">${avatar(s)}<span class="g-text"><span class="g-name">${esc(info.label)}</span>${info.sub ? `<span class="g-sub">${esc(info.sub)}</span>` : ''}</span>${statusHtml(s)}${folded ? count : ''}${chev}</div>`;
}

function sidebarHtml() {
  const items = state.items ?? {};
  const groups = sidebarGroups();
  rowOrder = [];
  if (!groups.length) return `<div class="list-empty">${Object.keys(items).length ? '검색 결과가 없습니다' : '여기에 띄운 파일이 쌓입니다'}</div>`;
  const filtering = nrm(query).trim().length > 0;
  const open = new Set([M.pane.left?.id, M.pane.right?.id].filter(Boolean));
  let html = '';
  for (const g of groups) {
    const folded = !filtering && Boolean(ui.folded[g.key]);
    const all = filtering || Boolean(ui.more[g.key]);
    let shown = g.ids;
    if (!all && g.ids.length > FOLD) {
      const keep = new Set(g.ids.slice(0, FOLD));
      for (const id of g.ids) if (open.has(id)) keep.add(id); // never hide what is on screen
      shown = g.ids.filter((id) => keep.has(id));
    }
    const hidden = g.ids.length - shown.length;
    html += `<div class="group${folded ? ' folded' : ''}" data-key="${esc(g.key)}">${headHtml(g, folded)}`;
    if (!folded) {
      html += '<div class="g-items">';
      for (const id of shown) {
        rowOrder.push(id);
        html += rowHtml(items[id], Boolean(g.pinned));
      }
      if (hidden > 0) html += `<button class="more" data-act="more">${hidden}개 더</button>`;
      else if (!filtering && g.ids.length > FOLD) html += '<button class="more" data-act="less">접기</button>';
      html += '</div>';
    }
    html += '</div>';
  }
  return html;
}

// ---------- narrow window: the icon rail ----------

/** One avatar per group (pinned first). Status dots overlap its corners: green = just sent, yellow = waiting for a note
 * (shown instead of green), blue = unread items. A ring marks the session on screen. */
function railHtml() {
  const groups = sidebarGroups('');
  const keyOf = new Map();
  for (const g of groups) for (const id of g.ids) keyOf.set(id, g.key);
  const curKey = keyOf.get(M.cur?.id);
  const otherKey = M.split ? keyOf.get(M.pane[M.other]?.id) : undefined;
  // Every agent of a kind has the same face, so a caption under it tells sessions apart, numbered when two share one.
  const seen = new Map();
  const captions = groups.map((g) => {
    if (g.pinned) return '고정';
    const base = railCaption(g.session);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base}${n}` : base;
  });
  return groups
    .map((g, gi) => {
      const info = groupInfo(g);
      const status = [info.live && '방금 보냄', info.waiting && '메모 기다리는 중', info.unread > 0 && `안 읽음 ${info.unread}개`].filter(Boolean);
      const tip = [info.label, info.sub, [...status, `항목 ${info.total}개`].join(' · ')].filter(Boolean).join('\n');
      const open = g.key === fly.key;
      const cls = ['rail-av'];
      if (g.key === curKey) cls.push('cur');
      else if (g.key === otherKey) cls.push('cur2');
      if (open) cls.push('open');
      const face = g.pinned ? `<span class="rail-pin">${I.pin}</span>` : avatar(g.session, 'lg');
      const dots = `${info.unread > 0 ? '<span class="rd rd-new"></span>' : ''}${info.waiting ? '<span class="rd rd-wait"></span>' : info.live ? '<span class="rd rd-live"></span>' : ''}`;
      return `<button class="${cls.join(' ')}" data-key="${esc(g.key)}" title="${esc(tip)}" aria-label="${esc(tip.replace(/\n/g, ', '))}" aria-haspopup="dialog" aria-expanded="${open}"><span class="rail-face">${face}${dots}</span><span class="rail-cap">${esc(captions[gi])}</span></button>`;
    })
    .join('');
}

function renderSidebar() {
  if (narrow) {
    setHtml($('rail-groups'), railHtml());
    return;
  }
  setHtml($('list'), sidebarHtml());
  if (cursorId && !rowOrder.includes(cursorId)) cursorId = null; // the row went away (filtered, folded or removed)
}

function renderFoot() {
  const s = state.settings ?? {};
  $('btn-lock').classList.toggle('on', !s.lockView);
  $('btn-lock').textContent = s.lockView ? '자동 전환 꺼짐' : '자동 전환';
  $('btn-top').classList.toggle('on', Boolean(s.alwaysOnTop));
  const lock = $('rail-lock');
  lock.setAttribute('aria-pressed', String(!s.lockView));
  lock.title = `자동 전환 ${s.lockView ? '꺼짐' : '켜짐'} · 새 결과가 오면 보던 화면을 바꿉니다 (Ctrl/⌘+Shift+L)`;
  const top = $('rail-top');
  top.setAttribute('aria-pressed', String(Boolean(s.alwaysOnTop)));
  top.title = `항상 위 ${s.alwaysOnTop ? '켜짐' : '꺼짐'} · 창을 다른 창 위에 둡니다 (Ctrl/⌘+Shift+T)`;
  const setup = state.setup;
  const msgs = [];
  if (setup?.cli && !setup.cli.ok) msgs.push(`CLI 설치 실패: ${setup.cli.message}`);
  else if (setup?.cli?.message) msgs.push(setup.cli.message);
  if (setup?.skill && !setup.skill.ok) msgs.push(`스킬 설치 실패: ${setup.skill.message}`);
  else if (setup?.skill?.message) msgs.push(setup.skill.message);
  $('setup-msg').hidden = msgs.length === 0;
  setHtml($('setup-msg'), msgs.map(esc).join('<br>') + (msgs.length ? ' <button id="btn-setup">다시 설치</button>' : ''));
  // the rail has no room for the message, so the install button appears there with it as the tooltip
  $('rail-setup').hidden = msgs.length === 0;
  $('rail-setup').title = msgs.length ? `${msgs.join('\n')}\n눌러서 다시 설치` : 'CLI·스킬 설치';
}

const syncSideClass = () => document.body.classList.toggle('side-off', !sideOpen());

function applySide() {
  syncSideClass();
  if (state) renderBar();
  syncBounds();
}

function setCursor(id) {
  cursorId = id;
  renderSidebar();
  $('list').querySelector('.row.cur')?.scrollIntoView({ block: 'nearest' });
}

/** The row one step from the keyboard cursor (or from the open item), clamped to the ends of `order`. */
function stepCursor(order, delta) {
  if (!order.length) return null;
  let i = cursorId ? order.indexOf(cursorId) : -1;
  if (i < 0) {
    const open = M.pane[M.focus]?.id;
    i = open ? order.indexOf(open) : -1;
  }
  return order[i < 0 ? (delta > 0 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, i + delta))];
}

function moveCursor(delta) {
  const id = stepCursor(rowOrder, delta);
  if (id) setCursor(id);
}

function setQuery(q) {
  query = q;
  cursorId = null;
  $('k-hint').hidden = q.length > 0;
  renderSidebar();
}

function focusSearch() {
  if (narrow) {
    openPalette(); // the rail has no search box; the palette is the search
    return;
  }
  if (!ui.side) {
    ui.side = true;
    saveUi();
    applySide();
  }
  $('search').focus();
  $('search').select();
}

// ---------- panes ----------

const P = {};
for (const side of ['left', 'right']) {
  const el = $(`pane-${side}`);
  P[side] = {
    el,
    head: el.querySelector('.pane-head'),
    band: el.querySelector('.pane-band'),
    prog: el.querySelector('.pane-progress'),
    err: el.querySelector('.pane-err'),
    body: el.querySelector('.pane-body'),
  };
}

function statusOf(side) {
  const st = state.status ?? {};
  return st[side] ?? (side === 'left' && !('right' in st) ? st : {});
}

function paneHeadHtml(side, p, it) {
  const close = M.cmp ? '' : `<button class="ph-x" data-act="close-pane" title="이 칸 닫기" aria-label="이 칸 닫기">${I.x}</button>`;
  if (!it) return `<span class="ph-empty">${paneWord(side)} 칸 · 비어 있음</span><span class="grow"></span>${close}`;
  const { s, title, tip } = sender(it);
  let rev = '';
  if (M.cmp) rev = `<span class="ph-rev${side === 'left' ? ' old' : ''}">r${p.rev ?? it.revision} ${side === 'left' ? '이전' : '최신'}</span>`;
  else if (p.rev != null && p.rev !== it.revision) rev = `<span class="ph-rev old">r${p.rev}</span>`;
  else if (it.revision > 1) rev = `<span class="ph-rev">r${it.revision}</span>`;
  return `${badge(it)}<span class="ph-title" title="${esc(it.path ?? it.url ?? '')}">${esc(it.title)}</span>${rev}<span class="grow"></span><span class="ph-from" title="${esc(tip)}">${avatar(s, 'xs')}<span class="ph-label">${esc(title)}</span></span>${close}`;
}

function bandHtml(p, it) {
  if (!it || M.cmp || !p || p.rev == null || p.rev === it.revision) return '';
  const at = (it.revisions ?? []).find((r) => r.rev === p.rev)?.at;
  return `<span class="band-text"><b>r${p.rev}</b>${at ? ` (${esc(rel(at, true))})` : ''} 보는 중</span><span class="sep">·</span><button class="band-btn" data-act="band-latest">최신으로</button><span class="sep">·</span><button class="band-btn" data-act="band-cmp">비교</button>`;
}

function emptyHtml(side) {
  const has = Object.keys(state.items ?? {}).length > 0;
  if (side === 'right') {
    return `<div class="empty"><div class="empty-title">이 칸이 비어 있습니다</div><div class="empty-lines"><div>목록에서 파일을 고르면 이 칸에 뜹니다</div><div><kbd>${esc(MOD)}K</kbd> 로 빠르게 찾기</div></div></div>`;
  }
  if (has) {
    return `<div class="empty"><div class="empty-title">보고 싶은 파일을 고르세요</div><div class="empty-lines"><div>${narrow ? '왼쪽 세션 아이콘을 눌러 고르거나' : '왼쪽 목록에서 고르거나'} <kbd>${esc(MOD)}K</kbd></div></div></div>`;
  }
  return `<div class="empty"><div class="empty-title">띄운 파일이 없습니다</div><div class="empty-lines"><div>터미널에서 <code>peek 파일경로</code></div><div>또는 이 창으로 파일을 끌어다 놓기</div><div>창 열고 닫기 <kbd>${esc(TOGGLE_KEY)}</kbd></div></div></div>`;
}

function renderPane(side) {
  const r = P[side];
  const shown = side === 'left' || M.split;
  r.el.hidden = !shown;
  if (!shown) return;
  const p = M.pane[side];
  const it = p ? state.items[p.id] : null;
  r.el.classList.toggle('focused', M.split && M.focus === side);
  r.head.hidden = !M.split;
  if (M.split) setHtml(r.head, paneHeadHtml(side, p, it));
  const band = bandHtml(p, it);
  r.band.hidden = !band;
  if (band) setHtml(r.band, band);
  const st = statusOf(side);
  r.prog.classList.toggle('on', Boolean(it && st.loading));
  r.err.hidden = !(it && st.error);
  r.err.textContent = it && st.error ? st.error : '';
  setHtml(r.body, it ? '' : emptyHtml(side));
}

function renderCompareBand() {
  const el = $('compare-band');
  const c = M.cmp;
  const it = c ? state.items[c.id] : null;
  el.hidden = !it;
  if (!it) return;
  const canDiff = DIFFABLE.has(it.kind);
  setHtml(
    el,
    `<span class="band-text"><b>r${c.rev}</b> ↔ <b>r${it.revision}</b></span><span class="sep">·</span>
    <span class="seg" role="group" aria-label="비교 방식"><button data-act="cmp-mode" data-mode="side" class="${c.mode === 'diff' ? '' : 'on'}">나란히</button><button data-act="cmp-mode" data-mode="diff" class="${c.mode === 'diff' ? 'on' : ''}"${canDiff ? '' : ' disabled title="이 종류는 변경점 보기를 지원하지 않습니다"'}>변경점</button></span>
    <span class="grow"></span><button class="band-btn" data-act="cmp-off">끄기</button>`,
  );
}

function renderStage() {
  $('panes').classList.toggle('split', M.split);
  renderCompareBand();
  renderPane('left');
  renderPane('right');
}

function focusPane(side) {
  if (M.split && side !== M.focus) return act('focus-pane', side);
  return Promise.resolve(true);
}

/** Close one pane: whichever item survives ends up in the left pane, focused, then split turns off. */
async function closePane(side) {
  if (!M.split) return;
  if (side === 'left') await act('swap-panes');
  await act('focus-pane', 'left'); // always: the cached focus may lag behind the app
  await act('split', false);
}

const toggleSplit = () => act('split', !M.split);

/** Show an item in the focused pane, or in the other one (turning split on if needed). */
function openItem(id, other = false) {
  if (!id || !state.items?.[id]) return;
  if (other) {
    if (!M.split) return act('split', true, id);
    return act('select', id, { pane: M.other });
  }
  const p = M.pane[M.focus];
  if (p && p.id === id && p.rev == null && !M.cmp) return undefined;
  return act('select', id);
}

// ---------- notes ----------

const noteEl = $('note');
const drafts = new Map(); // note text per item, so switching items neither loses nor misdirects it
let noteFor = null;
let draftSent = false;
let sending = false;

function autoGrow() {
  noteEl.style.height = 'auto';
  noteEl.style.height = `${Math.min(noteEl.scrollHeight + 2, 120)}px`;
}

function setNoteErr(msg) {
  $('note-err').hidden = !msg;
  $('note-err').textContent = msg;
  noteEl.classList.toggle('failed', Boolean(msg));
}

function updateNoteUi() {
  const on = noteEl.value.trim().length > 0;
  $('btn-send').disabled = !on || sending;
  if (on !== draftSent) {
    draftSent = on;
    api.invoke('draft', on).catch(noop);
  }
}

function renderNotes() {
  const it = M.cur;
  $('notes').hidden = !it;
  if (!it) return;
  if (noteFor !== it.id) {
    if (noteFor) drafts.set(noteFor, noteEl.value);
    noteFor = it.id;
    noteEl.value = drafts.get(it.id) ?? '';
    setNoteErr('');
    autoGrow();
    updateNoteUi();
  }
  const wait = $('note-wait');
  wait.hidden = !it.waiting;
  if (it.waiting) {
    const { s, label } = sender(it);
    setHtml(wait, `${avatar(s, 'sm')}<span>${esc(label)}${iga(label)} 메모를 기다리는 중</span>`);
  }
  const notes = (state.notes ?? []).filter((n) => !n.artifact_id || n.artifact_id === it.id);
  const list = $('note-list');
  const html = notes.map((n) => `<div class="note"><span class="note-meta">${esc(rel(n.created, true))} · r${esc(n.revision)}</span>${esc(n.text)}</div>`).join('');
  if (setHtml(list, html)) list.scrollTop = list.scrollHeight;
}

async function sendNote() {
  const it = M?.cur;
  const text = noteEl.value.trim();
  if (!it || !text || sending) return;
  sending = true;
  updateNoteUi();
  try {
    await api.invoke('note', it.id, text);
    drafts.delete(it.id);
    if (noteFor === it.id) {
      noteEl.value = '';
      autoGrow();
    }
    setNoteErr('');
  } catch (e) {
    setNoteErr(`보내지 못했습니다 · ${errText(e)}`);
  } finally {
    sending = false;
    updateNoteUi();
  }
}

// ---------- bounds: where the native preview views go ----------

let lastBounds = '';

function rectOf(el) {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return null;
  const x = Math.round(r.left);
  const y = Math.round(r.top);
  const width = Math.round(r.right) - x;
  const height = Math.round(r.bottom) - y;
  return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
}

/** Tell the app where the preview panes are. Reading the rects forces layout, so this is exact right after a DOM
 * update; identical rects are not sent twice. Called after every render, on resize and from the ResizeObserver. */
function syncBounds() {
  if (!state) return;
  const left = rectOf(P.left.body) ?? { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
  const right = M.split ? rectOf(P.right.body) : null;
  const key = JSON.stringify([left, right]);
  if (key === lastBounds) return;
  lastBounds = key;
  api.invoke('bounds', { left, right }).catch(noop);
}

// ---------- overlay plumbing (palette, switcher, revision menu) ----------

const ov = { kind: null, token: 0, call: Promise.resolve(), timer: 0, prevFocus: null };

function showShots(shots) {
  const host = $('ov-shots');
  host.textContent = '';
  for (const side of ['left', 'right']) {
    const src = shots?.[side];
    if (typeof src !== 'string' || !src.startsWith('data:image/') || (side === 'right' && !M.split)) continue;
    const r = rectOf(P[side].body);
    if (!r) continue;
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.src = src;
    img.style.left = `${r.x}px`;
    img.style.top = `${r.y}px`;
    img.style.width = `${r.width}px`;
    img.style.height = `${r.height}px`;
    host.append(img);
  }
}

/** Open the overlay layer. The box exists at once (so typing is not lost) but stays invisible until the
 * screenshots are laid over the hidden previews, or a short timeout passes. */
function ovOpen(kind, dim) {
  const root = $('ov');
  ov.prevFocus = document.activeElement;
  ov.kind = kind;
  const token = ++ov.token;
  root.hidden = false;
  root.dataset.kind = kind;
  root.classList.toggle('nodim', !dim);
  root.classList.add('pending');
  $('ov-shots').textContent = '';
  const reveal = () => {
    if (ov.token === token) root.classList.remove('pending');
  };
  clearTimeout(ov.timer);
  ov.timer = setTimeout(reveal, 400);
  ov.call = ov.call
    .then(() => api.invoke('overlay', true))
    .then((shots) => {
      if (ov.token === token && ov.kind) showShots(shots);
    }, noop)
    .then(reveal);
}

function ovClose() {
  if (!ov.kind) return;
  if (ov.kind === 'flyout') endFlyout();
  const root = $('ov');
  ov.kind = null;
  ov.token += 1;
  clearTimeout(ov.timer);
  root.hidden = true;
  root.classList.remove('pending');
  $('ov-shots').textContent = '';
  $('ov-box').textContent = '';
  // strictly after the open call, so the app never sees hide-after-show out of order
  ov.call = ov.call.then(() => api.invoke('overlay', false)).then(noop, noop);
  const back = ov.prevFocus;
  ov.prevFocus = null;
  if (back && document.contains(back) && /^(INPUT|TEXTAREA)$/.test(back.tagName)) back.focus();
  else document.activeElement?.blur?.();
}

// ---------- ⌘K palette ----------

const pal = { q: '', idx: 0, rows: [] };

function commands() {
  const s = state.settings ?? {};
  return [
    { label: M.split ? '나란히 끄기' : '나란히 보기', icon: stacked() ? I.splitStack : I.split, hint: `${MOD}\\`, kw: '나란히 보기 끄기 split side by side 분할', run: toggleSplit },
    { label: '항상 위', icon: I.pin, tag: s.alwaysOnTop ? '켜짐' : '꺼짐', on: Boolean(s.alwaysOnTop), kw: 'always on top pin 위', run: () => act('toggle-top') },
    { label: '자동 전환', icon: I.auto, tag: s.lockView ? '꺼짐' : '켜짐', on: !s.lockView, sub: '새 결과가 오면 보던 화면을 바꿉니다', kw: 'auto switch follow lock 잠금 전환', run: () => act('toggle-lock') },
    { label: '비우기', icon: I.trash, sub: '고정하지 않은 항목을 목록에서 지웁니다', kw: 'clear remove 지우기 정리', run: () => act('clear') },
    { label: 'CLI·스킬 설치', icon: I.install, kw: 'setup install cli skill 설치', run: () => act('setup') },
    { label: '파일 열기', icon: I.folder, hint: `${MOD}O`, kw: 'open file dialog 열기', run: () => act('open-dialog') },
  ];
}

const SEP = /[\s/\\._\-·()]/;

/** Substring beats subsequence; word starts and runs of consecutive letters score higher. */
function fz(q, t) {
  if (!t) return 0;
  const at = t.indexOf(q);
  if (at >= 0) {
    let s = 100 - Math.min(at, 50);
    if (at === 0 || SEP.test(t[at - 1])) s += 20;
    if (t.length === q.length) s += 30;
    return s;
  }
  let from = 0;
  let prev = -2;
  let s = 0;
  for (let i = 0; i < q.length; i++) {
    const j = t.indexOf(q[i], from);
    if (j < 0) return 0;
    s += 4 + (j === prev + 1 ? 6 : 0) + (j === 0 || SEP.test(t[j - 1]) ? 5 : 0);
    prev = j;
    from = j + 1;
  }
  return Math.max(1, Math.min(60, s) - t.length * 0.05);
}

function scoreOf(tokens, fields) {
  let total = 0;
  for (const tk of tokens) {
    let best = 0;
    for (const [text, w] of fields) best = Math.max(best, fz(tk, text) * w);
    if (!best) return 0;
    total += best;
  }
  return total;
}

function paletteRows() {
  const items = state.items ?? {};
  const tokens = nrm(pal.q).split(/\s+/).filter(Boolean);
  const cmds = commands();
  if (!tokens.length) {
    return [
      ...mruIds().slice(0, 6).map((id) => ({ type: 'item', id, sec: '최근 항목' })),
      ...cmds.map((cmd) => ({ type: 'cmd', cmd, sec: '명령' })),
    ];
  }
  const hits = [];
  for (const it of Object.values(items)) {
    const s = sessionOf(it);
    const score = scoreOf(tokens, [
      [nrm(it.title), 1],
      [nrm(fileName(it)), 0.9],
      [nrm([s.title, s.label, s.name, s.project, s.place].filter(Boolean).join(' ')), 0.6],
      [nrm(it.path ?? it.url), 0.45],
    ]);
    if (score > 0) hits.push({ type: 'item', id: it.id, score, at: Date.parse(it.updated) || 0 });
  }
  hits.sort((a, b) => b.score - a.score || b.at - a.at);
  const found = hits.slice(0, 40);
  for (const cmd of cmds) {
    const score = scoreOf(tokens, [[nrm(cmd.label), 1], [nrm(cmd.kw), 0.7]]);
    if (score > 0) found.push({ type: 'cmd', cmd, score, at: 0 });
  }
  // one list ranked by match quality; items and commands look different enough to need no headings
  return found.sort((a, b) => b.score - a.score || b.at - a.at);
}

function palRowHtml(r, i) {
  const active = i === pal.idx ? ' active' : '';
  if (r.type === 'cmd') {
    const c = r.cmd;
    return `<div class="pal-row cmd${active}" data-i="${i}" role="option"><span class="pal-ic">${c.icon}</span><span class="pal-main"><span class="pal-title">${esc(c.label)}</span>${c.sub ? `<span class="pal-sub">${esc(c.sub)}</span>` : ''}</span>${c.tag ? `<span class="pal-tag${c.on ? ' on' : ''}">${esc(c.tag)}</span>` : ''}${c.hint ? `<kbd>${esc(c.hint)}</kbd>` : ''}</div>`;
  }
  const it = state.items[r.id];
  const { s, title } = sender(it);
  const open = M.pane.left?.id === it.id || M.pane.right?.id === it.id;
  const sub = it.path ? `${fileName(it)} · ${shortPath(dirOf(it.path))}` : it.url;
  return `<div class="pal-row${active}" data-i="${i}" role="option">${badge(it)}<span class="pal-main"><span class="pal-title">${esc(it.title)}</span><span class="pal-sub">${esc(sub)}</span></span>${open ? '<span class="pal-tag on">열림</span>' : ''}<span class="pal-from">${avatar(s, 'sm')}<span>${esc(title)}</span></span></div>`;
}

function renderPalette(keepScroll = true) {
  const list = $('pal-list');
  if (!list) return;
  pal.rows = paletteRows();
  pal.idx = Math.min(pal.idx, Math.max(0, pal.rows.length - 1));
  if (!pal.rows.length) {
    list.innerHTML = '<div class="pal-none">일치하는 항목이 없습니다</div>';
    return;
  }
  const top = list.scrollTop;
  let html = '';
  let sec = null;
  pal.rows.forEach((r, i) => {
    if (r.sec && r.sec !== sec) {
      sec = r.sec;
      html += `<div class="pal-sec">${esc(sec)}</div>`;
    }
    html += palRowHtml(r, i);
  });
  list.innerHTML = html;
  if (keepScroll) list.scrollTop = top;
}

function palActive(i, scroll) {
  const list = $('pal-list');
  pal.idx = i;
  list.querySelector('.pal-row.active')?.classList.remove('active');
  const row = list.querySelector(`.pal-row[data-i="${i}"]`);
  row?.classList.add('active');
  if (scroll) row?.scrollIntoView({ block: 'nearest' });
}

function palRun(i, other) {
  const r = pal.rows[i];
  if (!r) return;
  if (r.type === 'item') openItem(r.id, other);
  else r.cmd.run();
  ovClose();
}

function openPalette() {
  if (!state) return;
  if (ov.kind === 'palette') {
    ovClose();
    return;
  }
  if (ov.kind === 'flyout') ovClose(); // the rail's search button and ⌘K work with a flyout open
  if (ov.kind) return;
  pal.q = '';
  pal.idx = 0;
  $('ov-box').innerHTML = `<div class="palette" role="dialog" aria-label="빠른 전환">
    <div class="pal-input">${I.search}<input id="pal-q" type="text" placeholder="파일, 에이전트, 명령 검색" spellcheck="false" autocomplete="off"><kbd>esc</kbd></div>
    <div id="pal-list" class="pal-list" role="listbox"></div>
    <div class="pal-foot"><span><kbd>↑↓</kbd> 이동</span><span><kbd>↵</kbd> 열기</span><span><kbd>⇧↵</kbd> 다른 칸에 열기</span><span><kbd>esc</kbd> 닫기</span></div>
  </div>`;
  const input = $('pal-q');
  input.addEventListener('input', () => {
    pal.q = input.value;
    pal.idx = 0;
    renderPalette(false);
    $('pal-list').scrollTop = 0;
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const n = pal.rows.length;
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault();
      if (n) palActive((pal.idx + 1) % n, true);
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault();
      if (n) palActive((pal.idx + n - 1) % n, true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      palRun(pal.idx, e.shiftKey);
    } else if (e.key === 'Tab') {
      e.preventDefault();
    }
  });
  const list = $('pal-list');
  $('ov-box').firstElementChild.addEventListener('mousedown', (e) => {
    if (e.target !== input) e.preventDefault(); // clicks inside the box must not steal the typing focus
  });
  list.addEventListener('mousemove', (e) => {
    const row = e.target.closest('.pal-row');
    if (row && Number(row.dataset.i) !== pal.idx) palActive(Number(row.dataset.i), false);
  });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.pal-row');
    if (row) palRun(Number(row.dataset.i), e.shiftKey);
  });
  ovOpen('palette', true);
  renderPalette(false);
  // ⌘K then Enter flips to the last item, so start past whatever is already on screen
  const open = new Set([M.pane.left?.id, M.pane.right?.id]);
  const first = pal.rows.findIndex((r) => r.type === 'item' && !open.has(r.id));
  if (first > 0) palActive(first, false);
  input.focus();
}

// ---------- ⌃Tab switcher ----------

const sw = { on: false, ids: [], idx: 0, timer: 0 };

function renderSwitcher() {
  const list = $('sw-list');
  if (!list) return;
  list.innerHTML = sw.ids
    .map((id, i) => {
      const it = state.items?.[id];
      if (!it) return '';
      const { s, title } = sender(it);
      return `<div class="sw-row${i === sw.idx ? ' active' : ''}" data-i="${i}">${avatar(s, 'md')}${badge(it)}<span class="sw-main"><span class="sw-title">${esc(it.title)}</span><span class="sw-sub">${esc(title)}</span></span>${i === 0 ? '<span class="pal-tag">보는 중</span>' : ''}</div>`;
    })
    .join('');
  list.querySelector('.sw-row.active')?.scrollIntoView({ block: 'nearest' });
}

function showSwitcher() {
  clearTimeout(sw.timer);
  if (!sw.on || ov.kind) return;
  $('ov-box').innerHTML = `<div class="switcher" role="dialog" aria-label="최근 항목 전환">
    <div id="sw-list" class="sw-list"></div>
    <div class="pal-foot"><span><kbd>${esc(CTRL_TAB)}</kbd> 다음</span><span><kbd>${esc(CTRL_SHIFT_TAB)}</kbd> 이전</span><span>${isMac ? '⌃' : 'Ctrl'}을 떼면 이동</span><span><kbd>esc</kbd> 취소</span></div>
  </div>`;
  $('sw-list').addEventListener('click', (e) => {
    const row = e.target.closest('.sw-row');
    if (!row) return;
    sw.idx = Number(row.dataset.i);
    mruEvent('commit');
  });
  ovOpen('switcher', true);
  renderSwitcher();
}

function endSwitcher() {
  clearTimeout(sw.timer);
  sw.on = false;
}

function mruEvent(phase) {
  if (!state) return;
  if (phase === 'next' || phase === 'prev') {
    if (!sw.on) {
      if (ov.kind) return;
      const ids = mruIds().slice(0, MRU_MAX);
      if (!ids.length) return;
      sw.on = true;
      sw.ids = ids;
      sw.idx = phase === 'next' ? (ids.length > 1 ? 1 : 0) : ids.length - 1;
      sw.timer = setTimeout(showSwitcher, SWITCHER_DELAY);
      return;
    }
    const n = sw.ids.length;
    sw.idx = (sw.idx + (phase === 'next' ? 1 : n - 1)) % n;
    if (ov.kind === 'switcher') renderSwitcher();
    else showSwitcher();
  } else if (phase === 'commit' || phase === 'cancel') {
    if (!sw.on) return;
    const id = phase === 'commit' ? sw.ids[sw.idx] : null;
    endSwitcher();
    if (id) openItem(id);
    if (ov.kind === 'switcher') ovClose();
  }
}

// ---------- revision menu ----------

const rm = { id: null, idx: 0 };

function revRows(it) {
  return [...(it.revisions ?? [])].reverse(); // newest first
}

function renderRevMenu() {
  const menu = $('revmenu');
  const it = state.items?.[rm.id];
  if (!menu) return;
  if (!it) {
    ovClose();
    return;
  }
  const rows = revRows(it);
  const viewed = M.cur?.id === it.id ? M.curRev ?? it.revision : it.revision;
  rm.idx = Math.min(rm.idx, Math.max(0, rows.length - 1));
  menu.innerHTML = `<div class="rm-head"><span>버전 기록</span><span class="rm-file">${esc(fileName(it))}</span></div>
    <div class="rm-list">${rows
      .map((r, i) => {
        const latest = r.rev === it.revision;
        const now = r.rev === viewed;
        const tag = !r.available ? '<span class="rm-tag na">내용 없음</span>' : latest ? '<span class="rm-tag">최신</span>' : '';
        const cur = now ? '<span class="rm-tag on">보는 중</span>' : '';
        return `<div class="rm-row${i === rm.idx ? ' active' : ''}${r.available ? '' : ' na'}" data-i="${i}" data-rev="${r.rev}" role="menuitem">
          <span class="rm-rev">r${r.rev}</span><span class="rm-time">${esc(rel(r.at, true))}</span>${tag}${cur}<span class="grow"></span>
          <button class="rm-btn" data-act="rm-view" ${r.available && !now ? '' : 'disabled'}>보기</button>
          <button class="rm-btn" data-act="rm-cmp" ${r.available && !latest ? '' : 'disabled'}>비교</button>
        </div>`;
      })
      .join('')}</div>
    <div class="pal-foot"><span><kbd>↑↓</kbd> 선택</span><span><kbd>↵</kbd> 보기</span><span><kbd>⇧↵</kbd> 비교</span></div>`;
  menu.querySelector('.rm-row.active')?.scrollIntoView({ block: 'nearest' });
}

function placeRevMenu() {
  const menu = $('revmenu');
  const anchor = $('btn-rev');
  if (!menu) return;
  const a = anchor ? anchor.getBoundingClientRect() : { left: 80 };
  const width = menu.offsetWidth || 340;
  menu.style.left = `${Math.max(8, Math.min(a.left, window.innerWidth - width - 8))}px`;
  menu.style.top = `${$('bar').getBoundingClientRect().bottom + 4}px`;
}

function revRun(i, mode) {
  const it = state.items?.[rm.id];
  const r = it ? revRows(it)[i] : null;
  if (!r || !r.available) return;
  if (mode === 'compare') {
    if (r.rev === it.revision) return;
    act('compare', it.id, r.rev, 'side');
  } else {
    act('open-rev', it.id, r.rev === it.revision ? null : r.rev);
  }
  ovClose();
}

function openRevMenu() {
  const it = M?.cur;
  if (!it || (it.revisions?.length ?? 0) < 2) return;
  if (ov.kind === 'rev') {
    ovClose();
    return;
  }
  if (ov.kind) return;
  rm.id = it.id;
  const viewed = M.curRev ?? it.revision;
  rm.idx = Math.max(0, revRows(it).findIndex((r) => r.rev === viewed));
  $('ov-box').innerHTML = '<div id="revmenu" class="revmenu" role="menu" tabindex="-1"></div>';
  const menu = $('revmenu');
  menu.addEventListener('keydown', (e) => {
    const n = revRows(state.items[rm.id] ?? it).length;
    const step = (d) => {
      const rows = revRows(state.items[rm.id] ?? it);
      let i = rm.idx;
      for (let k = 0; k < rows.length; k++) {
        i = (i + d + rows.length) % rows.length;
        if (rows[i].available) break;
      }
      rm.idx = i;
      renderRevMenu();
    };
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'Enter' && n) {
      e.preventDefault();
      revRun(rm.idx, e.shiftKey ? 'compare' : 'view');
    }
  });
  menu.addEventListener('mousemove', (e) => {
    const row = e.target.closest('.rm-row');
    if (row && !row.classList.contains('na') && Number(row.dataset.i) !== rm.idx) {
      rm.idx = Number(row.dataset.i);
      menu.querySelector('.rm-row.active')?.classList.remove('active');
      row.classList.add('active');
    }
  });
  menu.addEventListener('click', (e) => {
    const row = e.target.closest('.rm-row');
    if (!row || row.classList.contains('na')) return;
    const btn = e.target.closest('button');
    if (btn?.disabled) return;
    revRun(Number(row.dataset.i), btn?.dataset.act === 'rm-cmp' ? 'compare' : 'view');
  });
  ovOpen('rev', false);
  renderRevMenu();
  placeRevMenu();
  menu.focus();
}

// ---------- narrow window: a session's list as a flyout beside the rail ----------

function flyHeadHtml(g) {
  const info = groupInfo(g);
  const count = `<span class="g-count" title="항목 ${info.total}개">${info.total}</span>`; // unread shows as the blue dots on the rows
  if (g.pinned) return `<span class="g-ic">${I.pin}</span><span class="g-text"><span class="g-name">${esc(info.label)}</span></span>${count}`;
  const s = g.session;
  return `${avatar(s)}<span class="g-text"><span class="g-name">${esc(info.label)}</span>${info.sub ? `<span class="g-sub">${esc(info.sub)}</span>` : ''}</span>${statusHtml(s)}${count}`;
}

function renderFlyout() {
  if (!$('fly')) return;
  const g = sidebarGroups('').find((x) => x.key === fly.key);
  if (!g) {
    ovClose(); // its last item went away
    return;
  }
  fly.ids = g.ids;
  if (cursorId && !g.ids.includes(cursorId)) cursorId = null;
  const head = $('fly-head');
  setHtml(head, flyHeadHtml(g));
  head.title = g.pinned ? '' : sessionTip(g.session);
  $('fly').setAttribute('aria-label', `${groupInfo(g).label} 항목`);
  const items = state.items ?? {};
  const list = $('fly-list');
  const top = list.scrollTop;
  if (setHtml(list, g.ids.map((id) => rowHtml(items[id], Boolean(g.pinned))).join(''))) list.scrollTop = top;
}

/** Bring the keyboard cursor row (else the open item's row) into view. */
function flyScroll() {
  const list = $('fly-list');
  (list.querySelector('.row.cur') ?? list.querySelector('.row.sel'))?.scrollIntoView({ block: 'nearest' });
}

function flyMove(delta) {
  const id = stepCursor(fly.ids, delta);
  if (!id) return;
  cursorId = id;
  renderFlyout();
  flyScroll();
}

/** Open the row (⇧/⌘/Ctrl: in the other pane), then close, the way the palette does. */
function flyRun(id, other) {
  openItem(id, other);
  ovClose();
}

/** Keys while the flyout is open. The document handler routes them here whatever has focus (the flyout, or the rail button just clicked). */
function flyKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault();
    flyMove(1);
  } else if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault();
    flyMove(-1);
  } else if (e.key === 'Enter' && cursorId && !e.target.closest?.('button')) {
    e.preventDefault();
    flyRun(cursorId, e.shiftKey);
  }
}

function endFlyout() {
  fly.key = null;
  fly.ids = [];
  cursorId = null;
  renderSidebar(); // takes the "open" mark off the rail
}

/** Open the flyout for group `g`; `delta` first moves the keyboard cursor from the open item (j/k from the keyboard). */
function startFlyout(g, delta = 0) {
  fly.key = g.key;
  fly.ids = g.ids;
  cursorId = delta ? stepCursor(g.ids, delta) : null;
  $('ov-box').innerHTML = `<div id="fly" class="flyout" role="dialog" tabindex="-1">
    <div id="fly-head" class="fly-head"></div>
    <div id="fly-list" class="fly-list" role="listbox" aria-label="띄운 파일"></div>
  </div>`;
  const el = $('fly');
  el.addEventListener('click', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    const what = e.target.closest('[data-act]')?.dataset.act;
    if (what === 'pin' || what === 'remove') act(what, row.dataset.id);
    else flyRun(row.dataset.id, e.shiftKey || e.metaKey || e.ctrlKey);
  });
  el.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.row');
    if (row) {
      e.preventDefault();
      act('context-menu', { kind: 'item', id: row.dataset.id });
    } else if (e.target.closest('.fly-head') && fly.key !== '__pinned') {
      e.preventDefault();
      act('context-menu', { kind: 'session', id: fly.key });
    }
  });
  ovOpen('flyout', false);
  renderFlyout();
  renderSidebar(); // marks the avatar as open
  flyScroll();
  el.focus();
}

/** Point the flyout that is already up at another group. The overlay stays, so there is no second screenshot round trip. */
function switchFlyout(g) {
  fly.key = g.key;
  fly.ids = g.ids;
  cursorId = null;
  renderFlyout();
  renderSidebar(); // moves the "open" mark
  $('fly-list').scrollTop = 0;
  flyScroll();
}

/** A rail avatar was pressed: open its list, close it if it is the open one, or switch to it in place. */
function toggleFlyout(key) {
  if (!state || !narrow) return;
  if (ov.kind === 'flyout' && fly.key === key) {
    ovClose();
    return;
  }
  if (ov.kind && ov.kind !== 'flyout') return;
  const g = sidebarGroups('').find((x) => x.key === key);
  if (!g) return;
  if (ov.kind === 'flyout') switchFlyout(g);
  else startFlyout(g);
}

/** j/k/arrows with no list in front of the person: open the list of the session on screen, cursor one step along. */
function openFlyoutNear(delta) {
  if (!state || !narrow || ov.kind) return;
  const groups = sidebarGroups('');
  const id = M.pane[M.focus]?.id;
  const g = groups.find((x) => id && x.ids.includes(id)) ?? groups[0];
  if (g) startFlyout(g, delta);
}

// ---------- render ----------

function section(name, fn) {
  try {
    fn();
  } catch (e) {
    console.error(`peek ui: ${name}`, e);
  }
}

function render() {
  if (!state) return;
  section('derive', derive);
  section('bar', renderBar);
  section('sidebar', renderSidebar);
  section('foot', renderFoot);
  section('stage', renderStage);
  section('notes', renderNotes);
  section('overlay', () => {
    if (ov.kind === 'palette') renderPalette();
    else if (ov.kind === 'flyout') renderFlyout();
    else if (ov.kind === 'rev') {
      renderRevMenu();
      placeRevMenu();
    }
  });
  const selId = M.pane[M.focus]?.id ?? null;
  if (selId !== lastSelId) {
    lastSelId = selId;
    $('list').querySelector('.row.sel')?.scrollIntoView({ block: 'nearest' });
  }
  syncBounds();
}

// ---------- events: toolbar and sidebar ----------

$('btn-side').onclick = () => {
  if (narrow) ui.rail = !ui.rail;
  else ui.side = !ui.side;
  saveUi();
  applySide();
};
$('btn-back').onclick = () => act('back');
$('btn-fwd').onclick = () => act('forward');
$('btn-reload').onclick = () => act('reload');
$('btn-split').onclick = toggleSplit;
$('btn-swap').onclick = () => act('swap-panes');
$('btn-ext').onclick = () => M.cur && act('open-external', M.cur.id);
$('btn-reveal').onclick = () => M.cur && act('reveal', M.cur.id);
$('btn-copy').onclick = async () => {
  if (M.cur && (await act('copy-path', M.cur.id))) toast('경로를 복사했습니다');
};
$('btn-pin').onclick = () => M.cur && act('pin', M.cur.id);
$('crumb').addEventListener('click', (e) => {
  if (e.target.closest('#btn-rev')) openRevMenu();
});

$('btn-open').onclick = () => act('open-dialog');
$('btn-lock').onclick = () => act('toggle-lock');
$('btn-top').onclick = () => act('toggle-top');
$('btn-clear').onclick = () => act('clear');
$('setup-msg').addEventListener('click', (e) => {
  if (e.target.id === 'btn-setup') act('setup');
});
$('k-hint').onclick = openPalette;

// the rail (narrow window): search, one avatar per session, and the three footer switches
$('rail-search').onclick = openPalette;
$('rail-open').onclick = () => act('open-dialog');
$('rail-lock').onclick = () => act('toggle-lock');
$('rail-top').onclick = () => act('toggle-top');
$('rail-setup').onclick = () => act('setup');
$('rail-groups').addEventListener('click', (e) => {
  const av = e.target.closest('.rail-av');
  if (av) toggleFlyout(av.dataset.key);
});
$('rail-groups').addEventListener('contextmenu', (e) => {
  const av = e.target.closest('.rail-av');
  if (!av || av.dataset.key === '__pinned') return;
  e.preventDefault();
  act('context-menu', { kind: 'session', id: av.dataset.key });
});

$('search').addEventListener('input', (e) => setQuery(e.target.value.trim()));
$('search').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.target.value = '';
    setQuery('');
    e.target.blur();
  } else if (e.key === 'Enter' && rowOrder.length) {
    e.preventDefault();
    openItem(rowOrder[0], e.shiftKey);
  } else if (e.key === 'ArrowDown' && rowOrder.length) {
    e.preventDefault();
    e.target.blur();
    setCursor(rowOrder[0]);
  }
});

$('list').addEventListener('click', (e) => {
  const group = e.target.closest('.group');
  const row = e.target.closest('.row');
  const what = e.target.closest('[data-act]')?.dataset.act;
  if (what === 'pin' || what === 'remove') {
    if (row) act(what, row.dataset.id);
  } else if ((what === 'more' || what === 'less') && group) {
    ui.more[group.dataset.key] = what === 'more';
    saveUi();
    renderSidebar();
  } else if (what === 'fold' && group) {
    ui.folded[group.dataset.key] = !ui.folded[group.dataset.key];
    saveUi();
    renderSidebar();
  } else if (row) {
    cursorId = null;
    openItem(row.dataset.id, e.shiftKey || e.metaKey || e.ctrlKey);
  }
});

// Right-click: a native menu from the app (copy path, reveal, open, versions…)
$('list').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row');
  const group = e.target.closest('.group');
  if (row) {
    e.preventDefault();
    act('context-menu', { kind: 'item', id: row.dataset.id });
  } else if (group && group.dataset.key !== '__pinned' && e.target.closest('.g-head')) {
    e.preventDefault();
    act('context-menu', { kind: 'session', id: group.dataset.key });
  }
});
$('panes').addEventListener('contextmenu', (e) => {
  const pane = e.target.closest('.pane');
  const p = pane && M.pane[pane.dataset.side];
  if (!p || !e.target.closest('.pane-head')) return;
  e.preventDefault();
  act('context-menu', { kind: 'item', id: p.id, pane: pane.dataset.side });
});
$('crumb').addEventListener('contextmenu', (e) => {
  const p = M?.pane?.[M.focus];
  if (!p) return;
  e.preventDefault();
  act('context-menu', { kind: 'item', id: p.id, pane: M.focus });
});

// ---------- events: panes, compare band, notes ----------

$('panes').addEventListener('pointerdown', (e) => {
  const pane = e.target.closest('.pane');
  if (pane && M?.split && !e.target.closest('[data-act="close-pane"]')) focusPane(pane.dataset.side);
});
$('panes').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  const pane = e.target.closest('.pane');
  if (!btn || !pane) return;
  const side = pane.dataset.side;
  if (btn.dataset.act === 'close-pane') {
    closePane(side);
    return;
  }
  const p = M.pane[side];
  if (!p) return;
  if (btn.dataset.act === 'band-latest') focusPane(side).then(() => act('open-rev', p.id, null));
  else if (btn.dataset.act === 'band-cmp' && p.rev != null) act('compare', p.id, p.rev, 'side');
});
$('compare-band').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  const c = M?.cmp;
  if (!btn || !c) return;
  if (btn.dataset.act === 'cmp-off') act('compare-off');
  else if (btn.dataset.act === 'cmp-mode' && btn.dataset.mode !== c.mode) act('compare', c.id, c.rev, btn.dataset.mode);
});

noteEl.addEventListener('input', () => {
  autoGrow();
  updateNoteUi();
  if (noteEl.classList.contains('failed')) setNoteErr('');
});
noteEl.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    sendNote();
  } else if (e.key === 'Escape') {
    noteEl.blur();
  }
});
$('btn-send').onclick = sendNote;

// ---------- events: scrim, keyboard, app commands ----------

$('ov-scrim').addEventListener('mousedown', (e) => {
  e.preventDefault();
  if (ov.kind === 'switcher') mruEvent('cancel');
  else ovClose();
});

document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (ov.kind) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (ov.kind === 'switcher') mruEvent('cancel');
      else ovClose();
    } else if (ov.kind === 'flyout') {
      flyKey(e);
    }
    return;
  }
  if (!state) return;
  const t = e.target;
  const typing = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t?.isContentEditable;
  if (typing || e.altKey || e.metaKey || e.ctrlKey) return;
  if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault();
    if (narrow) openFlyoutNear(1);
    else moveCursor(1);
  } else if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault();
    if (narrow) openFlyoutNear(-1);
    else moveCursor(-1);
  } else if (e.key === 'Enter' && cursorId && !t.closest?.('button, [role="button"]')) {
    e.preventDefault();
    const id = cursorId;
    cursorId = null;
    openItem(id, e.shiftKey);
  } else if (e.key === 'Escape' && cursorId) {
    cursorId = null;
    renderSidebar();
  }
});

api.on('command', (m) => {
  if (!state) return;
  switch (m?.name) {
    case 'palette':
      openPalette();
      break;
    case 'back':
      if (!ov.kind) act('back');
      break;
    case 'forward':
      if (!ov.kind) act('forward');
      break;
    case 'split':
      if (!ov.kind) toggleSplit();
      break;
    case 'find':
      if (!ov.kind) focusSearch();
      break;
    default:
  }
});
api.on('mru', (m) => mruEvent(m?.phase));

// ---------- drag and drop onto the app chrome (the previews handle their own drops) ----------

let dragDepth = 0;
const hasFiles = (e) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth += 1;
  $('drop').hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop').hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  const paths = [...(e.dataTransfer?.files ?? [])].map((f) => api.pathForFile(f)).filter(Boolean);
  if (paths.length) act('open-paths', paths);
});

// ---------- boot ----------

const ro = new ResizeObserver(syncBounds);
for (const el of [P.left.body, P.right.body, $('main')]) ro.observe(el);
window.addEventListener('resize', () => {
  if (ov.kind === 'flyout') ovClose(); // docking or resizing moves the previews; the screenshots under it would sit at the old rects
  const n = window.innerWidth < NARROW_W;
  if (n !== narrow) {
    // wide <-> narrow: the sidebar and the rail are different surfaces, so redraw both and drop what points into either
    narrow = n;
    document.body.classList.toggle('narrow', narrow);
    cursorId = null;
    syncSideClass();
    if (state) render();
  }
  syncBounds();
});
// the same media query lays the two panes out top over bottom in ui.css; here the wording and icons follow it
portraitMq.addEventListener('change', () => {
  if (state) render();
  syncBounds();
});
setInterval(() => {
  if (!state || document.hidden || ov.kind) return;
  section('bar', renderBar);
  section('sidebar', renderSidebar);
}, 30000); // keep "n분 전" fresh
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) render();
});

api.on('state', (s) => {
  state = s;
  render();
});
api
  .invoke('state')
  .then((s) => {
    if (!state && s) {
      state = s;
      render();
    }
  })
  .catch((e) => console.error('peek ui: state', e));
applySide();
$('k-hint').textContent = isMac ? '⌘K' : 'Ctrl K';
