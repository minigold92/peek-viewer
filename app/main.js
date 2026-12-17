import { BrowserWindow, Menu, app, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, protocol, screen, shell, systemPreferences } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DIFF_KINDS, SCHEME, protectHome } from './src/artifact.js';
import { endpointFor, ensureToken, peekHome, startIpcServer } from './src/ipc-server.js';
import { Docker } from './src/dock.js';
import { Mobile } from './src/mobile.js';
import { Previews } from './src/preview.js';
import { appLaunchPath, runSetup } from './src/setup.js';
import { PeekError, Store, normaliseSession, sessionTitle } from './src/store.js';
import { startUpdates } from './src/update.js';
import { Watcher, isInside } from './src/watcher.js';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const VERSION = app.getVersion();
const isMac = process.platform === 'darwin';
const TOGGLE_SHORTCUT = 'CommandOrControl+Alt+P';
const LIVE_MS = 2 * 60 * 1000;

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

const home = peekHome(app);
const stdinDir = path.join(home, 'stdin');
const endpointFile = path.join(home, 'endpoint');
let endpoint = null;
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
protectHome(home);
app.setPath('userData', home);
app.setPath('sessionData', path.join(home, 'session'));

let win = null;
let previews = null;
let quitting = false;
let draft = false;
let mruActive = false;
let dockActive = false;
let docker = null;
let setupReport = null;
let updateMenu;
const store = new Store(home);
const mobile = new Mobile({ store, version: VERSION, listState, testOwner: app.isPackaged ? null : process.env.PEEK_MOBILE_TEST_OWNER });
let mobileQueue = null;
const MANUAL = { id: 'manual', name: '직접 연 파일', agent: { kind: 'manual', label: '직접 연 파일' } };

/** What the two panes show. left/right: { id, rev } (rev null = latest). */
const view = { split: false, focus: 'left', left: null, right: null, compare: null };
const history = { stack: [], index: -1 };
let mru = [];
const waiters = new Map();
const watched = new Map();

const fail = (code, message) => {
  throw new PeekError(code, message);
};

// ---------- state for the UI ----------

const paneNames = () => (view.split ? ['left', 'right'] : ['left']);
const shownItem = (name) => (view[name] ? store.get(view[name].id) : null);
const focusName = () => (view.split ? view.focus : 'left');
const focusedItem = () => shownItem(focusName());
const isShown = (item) => paneNames().some((n) => view[n]?.id === item.id);

function waitingFor(item) {
  for (const w of waiters.values()) if (w.id === item.id || (!w.id && w.session && w.session === item.session)) return true;
  return false;
}

function publicItem(i) {
  return {
    id: i.id,
    path: i.path,
    url: i.url,
    kind: i.kind,
    title: i.title,
    session: i.session,
    added: i.added,
    updated: i.updated,
    revision: i.revision,
    revisions: i.revisions.map((r) => ({ rev: r.rev, at: r.at, available: Boolean(r.file) || r.rev === i.revision })),
    pinned: i.pinned,
    unread: i.unread,
    waiting: waitingFor(i),
  };
}

function listState() {
  const now = Date.now();
  const items = {};
  const bySession = new Map();
  for (const i of store.items) {
    items[i.id] = publicItem(i);
    if (!bySession.has(i.session)) bySession.set(i.session, []);
    bySession.get(i.session).push(i.id);
  }
  const sessions = [...bySession.entries()].map(([id, itemIds]) => {
    const s = store.sessions.get(id) ?? normaliseSession({ id });
    return {
      id,
      name: s.name,
      title: sessionTitle(s),
      kind: s.kind,
      label: s.label,
      project: s.project,
      place: s.place,
      cwd: s.cwd,
      lastActive: s.lastActive ?? null,
      live: Boolean(s.lastActive) && now - Date.parse(s.lastActive) < LIVE_MS,
      waiting: itemIds.some((x) => items[x].waiting),
      itemIds,
    };
  });
  sessions.sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? ''));
  return { sessions, items };
}

function snapshot() {
  const { sessions, items } = listState();
  const focused = focusedItem();
  return {
    version: VERSION,
    platform: process.platform,
    userHome: os.homedir(),
    shortcut: TOGGLE_SHORTCUT,
    setup: setupReport,
    settings: { alwaysOnTop: store.settings.alwaysOnTop, lockView: store.settings.lockView },
    sessions,
    items,
    view: {
      split: view.split,
      focus: focusName(),
      left: view.left,
      right: view.split ? view.right : null,
      compare: view.compare,
    },
    history: { canBack: canGo(-1), canForward: canGo(1) },
    mru: mru.filter((id) => items[id]),
    status: { left: previews?.left.status ?? {}, right: previews?.right.status ?? {} },
    notes: focused ? store.notes.filter((n) => n.artifact_id === focused.id).slice(-30) : [],
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    if (win && !win.isDestroyed()) win.webContents.send('state', snapshot());
    mobile.stateChanged();
  }, 16);
}
store.on('change', pushState);
store.on('note', (note) => mobile.noteAdded(note));

function setMobile(action = 'status') {
  if (action === 'status') return mobile.status();
  if (action !== 'on' && action !== 'off') fail('bad_request', 'mobile action must be on, off or status');
  if (quitting) fail('unavailable', 'peek is shutting down');
  const task = (mobileQueue ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (action === 'off') store.settings.mobile = false;
    try {
      if (action === 'on') {
        await mobile.start();
        store.settings.mobile = true;
      } else {
        await mobile.stop();
      }
      return mobile.status();
    } finally {
      store.flush(); // a restart should not lose a completed toggle
      buildMenu();
    }
  });
  mobileQueue = task;
  task.finally(() => {
    if (mobileQueue === task) mobileQueue = null;
  }).catch(() => {});
  return task;
}

function persistView() {
  store.view = { split: view.split, focus: view.focus, left: view.left, right: view.right };
}

// ---------- showing items ----------

function revealWindow(focus) {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (focus) {
    win.show();
    win.focus();
  } else if (!win.isVisible()) {
    win.showInactive();
  }
}

/** Watch every file on screen; a change records a revision and refreshes panes showing the latest. */
function syncWatchers() {
  const want = new Map();
  for (const i of paneNames().map((n) => shownItem(n))) if (i?.path) want.set(`${i.id}\n${i.root}`, i);
  for (const [key, w] of watched) {
    if (!want.has(key)) {
      w.stop();
      watched.delete(key);
    }
  }
  for (const [key, item] of want) {
    if (watched.has(key)) continue;
    const w = new Watcher(onFileChange, (p) => isInside(home, p)); // never react to peek's own files
    w.watch(item);
    watched.set(key, w);
  }
}

function onFileChange(item) {
  if (!store.get(item.id)) return;
  if (store.addRevision(item)) store.changed();
  for (const n of paneNames()) {
    const p = previews.pane(n);
    if (p.item?.id !== item.id || p.shown.rev) continue;
    // a show that just loaded this very content does not need a second load
    if (p.displayedSig === item.sig && Date.now() - p.displayedAt < 2000) continue;
    p.refresh();
  }
}

function touchMru(id) {
  mru = [id, ...mru.filter((x) => x !== id)].slice(0, 50);
}

function pushHistory(pane, id, rev) {
  const cur = history.stack[history.index];
  if (cur && cur.id === id && cur.rev === rev && cur.pane === pane) return;
  history.stack = history.stack.slice(0, history.index + 1);
  history.stack.push({ pane, id, rev });
  if (history.stack.length > 100) history.stack.shift();
  history.index = history.stack.length - 1;
}

const validEntry = (e) => {
  const i = store.get(e.id);
  return Boolean(i) && (!e.rev || Boolean(store.revisionFile(i, e.rev)));
};
const canGo = (delta) => {
  for (let i = history.index + delta; i >= 0 && i < history.stack.length; i += delta) if (validEntry(history.stack[i])) return true;
  return false;
};

/** Put an item in a pane. diff: { a, b } shows a line diff of two revisions instead. */
function displayIn(name, item, { rev = null, diff = null, collect = false, record = true } = {}) {
  const pane = previews.pane(name);
  // the file may have changed while nobody watched it
  if (item.path && !rev) store.addRevision(item);
  view[name] = { id: item.id, rev: rev ?? null };
  if (record && !diff) pushHistory(name, item.id, rev ?? null);
  touchMru(item.id);
  item.unread = false;
  persistView();
  syncWatchers();
  store.changed();
  return pane.display(item, { rev, diff, collect });
}

function setSplit(on, rightId = null) {
  if (on) {
    view.split = true;
    let right = rightId ? store.get(rightId) : null;
    if (!right) right = shownItem('right') ?? store.get(mru.find((id) => id !== view.left?.id && store.get(id)) ?? null);
    view.focus = 'right';
    if (right) displayIn('right', right);
    else {
      view.right = null;
      previews.right.clear();
    }
  } else {
    view.split = false;
    view.focus = 'left';
    view.right = null;
    previews.right.clear();
  }
  persistView();
  syncWatchers();
  store.changed();
}

function compareOff() {
  const c = view.compare;
  if (!c) return;
  view.compare = null;
  const item = store.get(c.id);
  if (c.mode === 'side') setSplit(false);
  if (item) displayIn('left', item, { record: false });
}

function compare(id, rev, mode) {
  const item = store.get(id);
  if (!item) fail('not_found', 'no such item');
  if (!store.revisionFile(item, rev)) fail('not_found', `revision ${rev} is no longer kept`);
  const useDiff = mode === 'diff' && DIFF_KINDS.has(item.kind);
  view.compare = { id, rev, mode: useDiff ? 'diff' : 'side' };
  if (useDiff) {
    if (view.split) setSplit(false);
    return displayIn('left', item, { diff: { a: rev, b: null } });
  }
  view.split = true;
  view.focus = 'right';
  displayIn('left', item, { rev, record: false });
  return displayIn('right', item, { record: false });
}

/**
 * Which pane a newly arrived item goes to, or null to only mark it unread. `before` holds the
 * sessions the panes showed before this show() re-labelled any items.
 */
function arrivalPane(item, focus, before) {
  if (focus) return focusName();
  if (view.compare) return null; // a comparison stays put; the watcher keeps its "now" side fresh
  for (const n of paneNames()) if (view[n]?.id === item.id) return view[n].rev ? null : n;
  if (!shownItem('left')) return 'left';
  if (store.settings.lockView || draft) return null;
  for (const n of [focusName(), ...paneNames()]) {
    const cur = shownItem(n);
    if (cur && !cur.pinned && before[n] === item.session) return n;
  }
  return null;
}

async function show(args) {
  if (!Array.isArray(args.items) || args.items.length === 0) fail('bad_request', 'items is empty');
  const session = normaliseSession(args.session);
  let root = null;
  if (typeof args.root === 'string' && args.root) {
    if (!path.isAbsolute(args.root) || !fs.statSync(args.root, { throwIfNoEntry: false })?.isDirectory()) {
      fail('not_found', `root is not a folder: ${args.root}`);
    }
    root = path.resolve(args.root);
  }
  const results = [];
  let target = null;
  const before = { left: shownItem('left')?.session ?? null, right: shownItem('right')?.session ?? null };
  for (const it of args.items) {
    const title = args.items.length === 1 && typeof args.title === 'string' ? args.title.slice(0, 200) : null;
    if (typeof it?.path === 'string' && it.path) {
      const file = path.resolve(it.path);
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (!path.isAbsolute(it.path) || !st?.isFile()) {
        results.push({ path: it.path, status: 'error', shown: false, errors: ['file not found'] });
        continue;
      }
      const stdinName = isInside(stdinDir, file) ? path.basename(file).replace(/^\d{8}T[\d.]+Z-/, '') : null;
      const { item } = store.upsert({
        path: file,
        title: title || stdinName,
        session,
        root: root && isInside(root, file) ? root : path.dirname(file),
      });
      results.push({ item });
      target = item;
    } else if (typeof it?.url === 'string' && /^https?:\/\//i.test(it.url)) {
      const { item } = store.upsert({ url: it.url, title, session });
      results.push({ item });
      target = item;
    } else {
      results.push({ ...it, status: 'error', shown: false, errors: ['unsupported item'] });
    }
  }
  if (!target) fail('not_found', results.map((r) => r.errors?.[0]).join('; '));

  if (args.focus && view.compare) compareOff();
  const paneName = arrivalPane(target, Boolean(args.focus), before);
  const cursor = store.lastCursor(); // notes sent while this loads come after it
  for (const r of results) if (r.item && !(paneName && r.item === target) && !isShown(r.item)) r.item.unread = true;

  let loaded = null;
  if (paneName) {
    revealWindow(Boolean(args.focus));
    const p = displayIn(paneName, target, { collect: Boolean(args.wait) });
    loaded = args.wait ? await p : null;
  } else {
    store.changed();
  }
  // The CLI may have launched us and sent show before phone access was restored.
  if (store.settings.mobile && !mobile.status().enabled) await Promise.race([mobile.ready, sleep(3000)]);
  return {
    cursor,
    items: results.map((r) => {
      if (!r.item) return r;
      const i = r.item;
      const shown = Boolean(paneName) && i === target;
      const out = { id: i.id, kind: i.kind, revision: i.revision, shown, status: 'accepted' };
      if (i.path) out.path = i.path;
      else out.url = i.url;
      const phone = mobile.itemUrl(i.id);
      if (phone) out.mobile_url = phone;
      if (shown && loaded) {
        out.status = loaded.status;
        if (loaded.superseded) out.shown = false;
        if (loaded.errors.length) out.errors = loaded.errors;
      }
      return out;
    }),
  };
}

function waitForNote(filter, timeoutMs, signal) {
  return new Promise((resolve) => {
    const done = (notes) => {
      clearTimeout(timer);
      store.off('note', onNote);
      signal?.removeEventListener('abort', onAbort);
      resolve(notes);
    };
    const onNote = (n) => {
      if (filter(n)) done([n]);
    };
    const onAbort = () => done(null);
    const timer = setTimeout(() => done([]), timeoutMs);
    store.on('note', onNote);
    signal?.addEventListener('abort', onAbort);
  });
}

let waiterSeq = 0;
const handlers = {
  ping: () => ({
    version: VERSION,
    pid: process.pid,
    window: win ? {
      visible: win.isVisible(), focused: win.isFocused(), minimized: win.isMinimized(), bounds: win.getBounds(), split: view.split,
      panes: Object.fromEntries(previews.panes().filter((p) => p.view.getVisible()).map((p) => [p.name, { id: p.item?.id ?? null, bounds: p.view.getBounds() }])),
    } : null,
  }),
  show,
  mobile: (args) => setMobile(args.action),
  list: (args) => {
    const items = typeof args.session === 'string' && args.session && !args.all
      ? store.items.filter((i) => i.session === args.session)
      : store.items;
    return {
      items: items.map((i) => {
        const s = store.sessions.get(i.session);
        return {
          id: i.id, path: i.path, url: i.url, kind: i.kind, title: i.title, session: i.session,
          sessionName: s?.name ?? null, sessionTitle: s ? sessionTitle(s) : null, agent: s?.label ?? null, added: i.added, updated: i.updated,
          revision: i.revision, pinned: i.pinned, unread: i.unread, shown: isShown(i),
        };
      }),
    };
  },
  notes: async (args, { signal }) => {
    let id = null;
    if (typeof args.id === 'string' && args.id) id = store.find(args.id)?.id ?? args.id;
    const session = typeof args.session === 'string' && args.session ? args.session : null;
    let after = Number.isInteger(args.after) ? args.after : null;
    if (after === null) after = args.wait ? store.lastCursor() : 0;
    const found = store.notesFor({ id, session, after });
    if (found.length || !args.wait) {
      return { status: found.length ? 'received' : 'empty', cursor: found.at(-1)?.cursor ?? after, notes: found };
    }
    const secs = Number.isFinite(args.timeout) ? args.timeout : 600;
    const timeout = Math.min(Math.max(secs, 1), 24 * 3600) * 1000;
    const key = ++waiterSeq;
    waiters.set(key, { id, session: id ? null : session });
    pushState();
    try {
      const got = await waitForNote((n) => n.cursor > after && (!id || n.artifact_id === id) && (!session || n.session === session), timeout, signal);
      if (!got?.length) return { status: 'timeout', cursor: after, notes: [] };
      return { status: 'received', cursor: got.at(-1).cursor, notes: got };
    } finally {
      waiters.delete(key);
      pushState();
    }
  },
  open: (args) => {
    revealWindow(Boolean(args.focus));
    return {};
  },
  /** Put the window beside another app's window (Herdr), or put things back (toggle/off). */
  dock: async (args) => {
    const appName = typeof args.app === 'string' && args.app ? args.app.slice(0, 80) : 'Herdr';
    const off = Boolean(args.off) || (Boolean(args.toggle) && dockActive && win.isVisible());
    const exec = Boolean(args.exec); // the CLI moves the other window (macOS: its Accessibility, not peek's)
    if (off) {
      dockActive = false;
      win.setAlwaysOnTop(store.settings.alwaysOnTop);
      if (isMac) win.hide();
      else win.minimize();
      return docker.undock(win, { exec });
    }
    const ratio = Number.isFinite(args.ratio) ? Math.min(Math.max(args.ratio, 0.2), 0.8) : 0.4;
    const opts = { appName, side: args.side === 'left' ? 'left' : 'right', ratio };
    dockActive = true;
    if (!exec) return docker.dock(win, opts);
    const t = args.target && typeof args.target === 'object' ? args.target : null;
    const target = t && [t.pid, t.x, t.y, t.width, t.height].every(Number.isFinite)
      ? { pid: t.pid, x: t.x, y: t.y, width: t.width, height: t.height, fullScreen: Boolean(t.fullScreen) }
      : await docker.find(appName);
    return docker.plan(win, { ...opts, target });
  },
  'dock-commit': (args) => docker.commit(win, Boolean(args.resized)),
  shot: async (args) => {
    if (typeof args.out !== 'string' || !path.isAbsolute(args.out)) fail('bad_request', 'out must be an absolute path');
    let item = focusedItem();
    if (typeof args.id === 'string' && args.id) {
      item = store.find(args.id);
      if (!item) fail('not_found', `no item ${args.id}`);
    }
    if (!item) fail('not_found', 'nothing is shown');
    // The visible pane only if it shows this item as it is now; anything else renders offscreen
    // so the person's view is left alone.
    const pane = paneNames().map((n) => previews.pane(n)).find((p) => p.item === item && !p.shown.rev && !p.shown.diff);
    let img = pane && !pane.status.loading ? await pane.capture() : null;
    let source = 'window';
    if (!img) {
      const b = previews.left.view.getBounds();
      img = await previews.renderOffscreen(item, { width: b.width || 900, height: b.height || 1000 });
      source = 'offscreen';
    }
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, img.toPNG());
    const size = img.getSize();
    return { path: args.out, width: size.width, height: size.height, source };
  },
};

// ---------- keyboard: Ctrl+Tab recent switcher, from any part of the window ----------

function onKey(e, input, source) {
  if (input.type === 'focus') {
    if (view.split && source !== view.focus && (source === 'left' || source === 'right')) {
      view.focus = source;
      pushState();
    }
    return;
  }
  const send = (phase) => win?.webContents.send('mru', { phase });
  if (input.type === 'keyDown' && input.key === 'Tab' && input.control && !input.meta && !input.alt) {
    e.preventDefault();
    mruActive = true;
    send(input.shift ? 'prev' : 'next');
  } else if (mruActive && input.type === 'keyUp' && input.key === 'Control') {
    mruActive = false;
    send('commit');
  } else if (mruActive && input.type === 'keyDown' && input.key === 'Escape') {
    e.preventDefault();
    mruActive = false;
    send('cancel');
  }
}

// ---------- window ----------

function defaultBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.round(Math.max(720, wa.width * 0.45));
  return { x: wa.x + wa.width - width, y: wa.y, width, height: wa.height };
}

function savedBounds() {
  const b = store.settings.bounds;
  if (!b) return defaultBounds();
  const visible = screen.getAllDisplays().some((d) => {
    const w = d.workArea;
    return b.x < w.x + w.width - 80 && b.x + b.width > w.x + 80 && b.y < w.y + w.height - 40 && b.y + b.height > w.y;
  });
  return visible ? b : defaultBounds();
}

function createWindow() {
  win = new BrowserWindow({
    ...savedBounds(),
    minWidth: 560,
    minHeight: 380,
    show: false,
    title: 'peek',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17181b' : '#f7f7f8',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 14 },
    autoHideMenuBar: true,
    alwaysOnTop: store.settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(appDir, 'ui', 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('before-input-event', (e, input) => onKey(e, input, 'ui'));
  win.loadFile(path.join(appDir, 'ui', 'index.html'));
  win.once('ready-to-show', () => (isMac ? win.showInactive() : win.show()));

  let boundsTimer = null;
  const keepBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win.isMinimized() && !win.isFullScreen()) {
        store.settings.bounds = win.getNormalBounds();
        store.save();
      }
    }, 400);
  };
  win.on('resize', keepBounds);
  win.on('move', keepBounds);
  win.on('close', (e) => {
    if (isMac && !quitting) {
      e.preventDefault();
      win.hide();
    }
  });

  docker = new Docker(screen, systemPreferences);
  docker.keepOnTop = () => store.settings.alwaysOnTop;
  previews = new Previews(win, {
    onOpenPath: (p, pane) => openPaths([p], pane),
    onStatus: pushState,
    revFile: (item, rev) => store.revisionFile(item, rev),
    itemMenu: (item, paneName) => itemMenu(item.id, paneName),
    onKey,
  });
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible() && win.isFocused()) win.hide();
  else revealWindow(true);
}

function setAlwaysOnTop(on) {
  store.settings.alwaysOnTop = on;
  win?.setAlwaysOnTop(on);
  store.changed();
  buildMenu();
}

function setLock(on) {
  store.settings.lockView = on;
  store.changed();
  buildMenu();
}

function openPaths(paths, pane = null) {
  const files = paths.filter((p) => typeof p === 'string' && fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!files.length) return null;
  if (pane && view.split) view.focus = pane;
  return show({ items: files.map((p) => ({ path: p })), session: MANUAL, focus: true });
}

const command = (name) => () => win?.webContents.send('command', { name });

function buildMenu() {
  const appItems = [
    ...updateMenu(),
    { type: 'separator' },
    { label: 'CLI·스킬 설치', click: doSetup },
    {
      label: '오픈 소스 라이선스',
      click: async () => {
        const error = await shell.openPath(path.join(app.isPackaged ? process.resourcesPath : appDir, 'vendor', 'THIRD_PARTY_NOTICES.txt'));
        if (error) dialog.showErrorBox('Open source licenses', error);
      },
    },
  ];
  const template = [
    ...(isMac ? [{ role: 'appMenu', submenu: [
      { role: 'about' }, { type: 'separator' }, ...appItems, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] }] : []),
    {
      label: '파일',
      submenu: [
        { label: '열기…', accelerator: 'CommandOrControl+O', click: openDialog },
        { label: '빠른 전환…', accelerator: 'CommandOrControl+K', click: command('palette') },
        { label: '목록 검색', accelerator: 'CommandOrControl+F', click: command('find') },
        ...(isMac ? [] : [{ type: 'separator' }, ...appItems]),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: '보기',
      submenu: [
        { label: '뒤로', accelerator: isMac ? 'Command+[' : 'Alt+Left', click: command('back') },
        { label: '앞으로', accelerator: isMac ? 'Command+]' : 'Alt+Right', click: command('forward') },
        { label: '나란히 보기', accelerator: 'CommandOrControl+\\', click: command('split') },
        { type: 'separator' },
        { label: '미리보기 새로고침', accelerator: 'CommandOrControl+R', click: () => previews?.pane(focusName()).refresh() },
        { label: '미리보기 개발자 도구', accelerator: isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I', click: () => previews?.pane(focusName()).wc.toggleDevTools() },
        { type: 'separator' },
        { label: '항상 위', type: 'checkbox', accelerator: 'CommandOrControl+Shift+T', checked: store.settings.alwaysOnTop, click: (m) => setAlwaysOnTop(m.checked) },
        { label: '자동 전환 잠금', type: 'checkbox', accelerator: 'CommandOrControl+Shift+L', checked: store.settings.lockView, click: (m) => setLock(m.checked) },
        { type: 'separator' },
        {
          label: '폰에서 보기(Tailscale)', type: 'checkbox', checked: mobile.status().enabled,
          click: (m) => setMobile(m.checked ? 'on' : 'off').catch((e) => dialog.showErrorBox('peek · 폰에서 보기', e.message)),
        },
        {
          label: '폰 주소 복사', enabled: mobile.status().enabled,
          click: () => { const { url } = mobile.status(); if (url) clipboard.writeText(url); },
        },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function openDialog() {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  if (!r.canceled) openPaths(r.filePaths);
}

async function doSetup() {
  setupReport = await runSetup(app, store.settings);
  if (setupReport.cli?.ok && setupReport.skill?.ok) store.settings.setupVersion = VERSION;
  store.changed();
  return setupReport;
}

// ---------- UI bridge ----------

function itemOrFail(id) {
  const item = store.get(id);
  if (!item) fail('not_found', 'no such item');
  return item;
}

const paneArg = (p) => (p === 'right' && view.split ? 'right' : p === 'left' ? 'left' : null);

function goHistory(delta) {
  let i = history.index + delta;
  while (i >= 0 && i < history.stack.length && !validEntry(history.stack[i])) i += delta;
  if (i < 0 || i >= history.stack.length) return;
  history.index = i;
  const entry = history.stack[i];
  if (view.compare) compareOff();
  const name = entry.pane === 'right' && view.split ? 'right' : 'left';
  view.focus = name;
  displayIn(name, store.get(entry.id), { rev: entry.rev, record: false });
}

function wireUi() {
  const on = (ch, fn) => ipcMain.handle(ch, (e, ...a) => {
    if (e.sender !== win?.webContents) return null;
    return fn(...a);
  });
  on('state', () => snapshot());
  on('select', async (id, opts) => {
    const item = itemOrFail(id);
    if (view.compare) compareOff();
    const name = paneArg(opts?.pane) ?? focusName();
    view.focus = name;
    await displayIn(name, item);
  });
  on('back', () => goHistory(-1));
  on('forward', () => goHistory(1));
  on('open-rev', async (id, rev) => {
    const item = itemOrFail(id);
    if (view.compare) compareOff();
    const r = Number.isInteger(rev) && rev !== item.revision ? rev : null;
    if (r && !store.revisionFile(item, r)) fail('not_found', `revision ${r} is no longer kept`);
    const name = view[focusName()]?.id === id ? focusName() : (paneNames().find((n) => view[n]?.id === id) ?? focusName());
    await displayIn(name, item, { rev: r });
  });
  on('compare', (id, rev, mode) => compare(id, rev, mode));
  on('compare-off', () => compareOff());
  on('split', (on, id) => {
    if (view.compare) compareOff();
    setSplit(Boolean(on), typeof id === 'string' ? id : null);
  });
  on('focus-pane', (name) => {
    const n = paneArg(name);
    if (n) {
      view.focus = n;
      persistView();
      pushState();
    }
  });
  on('swap-panes', async () => {
    if (!view.split || view.compare) return;
    const l = shownItem('left');
    const r = shownItem('right');
    const lr = view.left?.rev ?? null;
    const rr = view.right?.rev ?? null;
    view.focus = view.focus === 'left' ? 'right' : 'left';
    const put = (name, item, rev) => {
      if (item) displayIn(name, item, { rev, record: false });
      else {
        view[name] = null;
        previews.pane(name).clear();
      }
    };
    put('left', r, rr);
    put('right', l, lr);
    persistView();
    syncWatchers();
    store.changed();
  });
  on('pin', (id) => {
    const i = itemOrFail(id);
    i.pinned = !i.pinned;
    store.changed();
  });
  on('remove', (id) => removeItem(id));
  on('clear', () => {
    const keep = new Set([view.left?.id, view.right?.id]);
    for (const i of store.items.filter((x) => !x.pinned && !keep.has(x.id))) store.remove(i.id);
    mru = mru.filter((id) => store.get(id));
    store.changed();
  });
  on('open-external', (id) => {
    const i = itemOrFail(id);
    return i.url ? previews.openExternal(i.url) : shell.openPath(i.path);
  });
  on('reveal', (id) => {
    const i = itemOrFail(id);
    if (i.path) shell.showItemInFolder(i.path);
  });
  on('copy-path', (id) => {
    const i = itemOrFail(id);
    clipboard.writeText(i.path ?? i.url);
  });
  on('reload', () => previews.pane(focusName()).refresh());
  on('note', (id, text) => {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t) return null;
    if (t.length > 20000) fail('bad_request', 'note is too long');
    const item = itemOrFail(id);
    // the revision the person is looking at, which may be an older one
    const pane = view[focusName()]?.id === id ? focusName() : paneNames().find((n) => view[n]?.id === id);
    const rev = (pane && view[pane].rev) || item.revision;
    const note = store.addNote(item, t, rev);
    store.changed();
    return note;
  });
  on('toggle-top', () => setAlwaysOnTop(!store.settings.alwaysOnTop));
  on('toggle-lock', () => setLock(!store.settings.lockView));
  on('bounds', (b) => {
    if (!b || typeof b !== 'object') return;
    // The UI measures in CSS px; with the app zoomed (View > Zoom) window px differ.
    const z = win.webContents.getZoomFactor();
    const scale = (r) => r && { x: r.x * z, y: r.y * z, width: r.width * z, height: r.height * z };
    previews.left.setBounds(scale(b.left));
    if (b.right) previews.right.setBounds(scale(b.right));
    if (!previews.hidden) previews.right.view.setVisible(Boolean(view.split && b.right && previews.right.shown));
  });
  let previewHadFocus = false;
  on('overlay', async (open) => {
    if (open) {
      previewHadFocus = previews.panes().some((p) => p.wc.isFocused());
      const shots = await previews.hide();
      win.webContents.focus(); // the palette's input needs the keyboard even if a preview had it
      return shots;
    }
    previews.show(view.split);
    const p = previews.pane(focusName());
    if (previewHadFocus && p.shown) p.wc.focus();
    previewHadFocus = false;
    return null;
  });
  on('context-menu', (target) => {
    const menu = target?.kind === 'session' ? sessionMenu(target.id) : itemMenu(target?.id, target?.pane);
    if (!menu) return null;
    Menu.buildFromTemplate(menu).popup({ window: win });
    return menu.map((m) => (m.type === 'separator' ? '—' : `${m.label}${m.enabled === false ? ' (꺼짐)' : ''}`));
  });
  on('draft', (v) => {
    draft = Boolean(v);
  });
  on('open-paths', (paths) => openPaths(Array.isArray(paths) ? paths : []));
  on('open-dialog', () => openDialog());
  on('setup', () => doSetup());
}

// ---------- right-click menus ----------

const REVEAL = isMac ? 'Finder에서 보기' : '탐색기에서 보기';
const COPYABLE = new Set(['markdown', 'text', 'csv', 'html']);
const MAX_COPY = 2 * 1024 * 1024;

/** Copy/open/version actions for one item (sidebar row, pane header, address bar, preview). */
function itemMenu(id, paneName = null) {
  const item = store.get(id);
  if (!item) return null;
  const s = store.sessions.get(item.session);
  const otherPane = view.split ? (focusName() === 'left' ? 'right' : 'left') : 'right';
  const open = (name) => async () => {
    if (view.compare) compareOff();
    if (name === 'right' && !view.split) return setSplit(true, id);
    view.focus = name;
    return displayIn(name, item);
  };
  const t = [];
  if (!paneName) {
    t.push({ label: '열기', click: open(focusName()) });
    t.push({ label: view.split ? '다른 칸에서 열기' : '나란히 열기', click: open(otherPane) });
    t.push({ type: 'separator' });
  }
  if (item.path) {
    const exists = fs.existsSync(item.path);
    t.push({ label: '기본 앱으로 열기', enabled: exists, click: () => shell.openPath(item.path) });
    t.push({ label: REVEAL, enabled: exists, click: () => shell.showItemInFolder(item.path) });
    t.push({ type: 'separator' });
    t.push({ label: '경로 복사', click: () => clipboard.writeText(item.path) });
    if (s?.cwd && isInside(s.cwd, item.path) && path.dirname(item.path) !== path.resolve(s.cwd)) {
      t.push({ label: '상대 경로 복사', sublabel: s.project ?? undefined, click: () => clipboard.writeText(path.relative(s.cwd, item.path)) });
    }
    t.push({ label: '파일 이름 복사', click: () => clipboard.writeText(path.basename(item.path)) });
    if (COPYABLE.has(item.kind)) {
      const size = fs.statSync(item.path, { throwIfNoEntry: false })?.size ?? Infinity;
      t.push({ label: '내용 복사', enabled: size <= MAX_COPY, click: () => clipboard.writeText(fs.readFileSync(item.path, 'utf8')) });
    } else if (item.kind === 'image') {
      t.push({
        label: '이미지 복사',
        enabled: exists,
        click: () => {
          const img = nativeImage.createFromPath(item.path);
          if (!img.isEmpty()) clipboard.writeImage(img);
        },
      });
    }
  } else {
    t.push({ label: '브라우저에서 열기', click: () => previews.openExternal(item.url) });
    t.push({ label: '주소 복사', click: () => clipboard.writeText(item.url) });
  }
  const kept = item.revisions.filter((r) => r.rev !== item.revision && r.file).reverse();
  if (kept.length) {
    const showIn = paneName && view[paneName]?.id === id ? paneName : focusName();
    t.push({ type: 'separator' });
    t.push({
      label: '버전',
      submenu: [
        { label: `r${item.revision} (최신)`, click: () => displayIn(showIn, item) },
        ...kept.map((r) => ({ label: `r${r.rev} · ${new Date(r.at).toLocaleString()}`, click: () => displayIn(showIn, item, { rev: r.rev }) })),
      ],
    });
    const prev = kept[0].rev;
    t.push({ label: `r${prev}와 비교`, click: () => compare(id, prev, COPYABLE.has(item.kind) ? 'diff' : 'side') });
  }
  t.push({ type: 'separator' });
  t.push({ label: item.pinned ? '고정 해제' : '고정', click: () => { item.pinned = !item.pinned; store.changed(); } });
  t.push({ label: '목록에서 빼기', click: () => removeItem(id) });
  return t;
}

function sessionMenu(sessionId) {
  const s = store.sessions.get(sessionId);
  const ids = store.items.filter((i) => i.session === sessionId).map((i) => i.id);
  if (!ids.length) return null;
  const t = [];
  if (s?.cwd && fs.existsSync(s.cwd)) {
    t.push({ label: `${REVEAL} (${s.project ?? path.basename(s.cwd)})`, click: () => shell.openPath(s.cwd) });
    t.push({ label: '폴더 경로 복사', click: () => clipboard.writeText(s.cwd) });
  }
  t.push({ label: '세션 이름 복사', click: () => clipboard.writeText(s?.name ?? sessionId) });
  t.push({ label: '모든 파일 경로 복사', click: () => clipboard.writeText(ids.map((x) => store.get(x)).map((i) => i.path ?? i.url).join('\n')) });
  t.push({ type: 'separator' });
  t.push({ label: `이 세션 항목 모두 빼기 (${ids.length})`, click: () => ids.filter((x) => !store.get(x)?.pinned).forEach(removeItem) });
  return t;
}

/** Take an item out of the list (and off the screen). */
function removeItem(id) {
  if (view.compare?.id === id) compareOff();
  for (const n of ['left', 'right']) {
    if (view[n]?.id === id) {
      view[n] = null;
      previews.pane(n).clear();
    }
  }
  store.remove(id);
  mru = mru.filter((x) => x !== id);
  persistView();
  syncWatchers();
  store.changed();
}

/** Delete files older than `days` in a scratch folder, keeping ones still in the list. */
function pruneOld(dir, days) {
  if (!fs.existsSync(dir)) return;
  const keep = new Set(store.items.map((i) => i.path));
  const cutoff = Date.now() - days * 86400000;
  for (const name of fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name)) {
    const file = path.join(dir, name);
    try {
      if (!keep.has(file) && fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    } catch {
      // in use or already gone
    }
  }
}

function restoreView() {
  const v = store.view;
  const usable = (x) => {
    const i = x?.id ? store.get(x.id) : null;
    return i && (!i.path || fs.existsSync(i.path)) ? i : null;
  };
  const left = usable(v?.left);
  if (left) displayIn('left', left);
  if (v?.split) {
    view.split = true;
    const right = usable(v.right);
    if (right) displayIn('right', right);
    view.focus = v.focus === 'right' ? 'right' : 'left';
  }
  persistView();
}

// ---------- lifecycle ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const files = argv.slice(1).filter((a) => !a.startsWith('-') && path.isAbsolute(a));
    if (files.length) openPaths(files);
    else revealWindow(true);
  });
  app.on('open-file', (e, file) => {
    e.preventDefault();
    if (app.isReady()) openPaths([file]);
  });

  app.whenReady().then(async () => {
    const token = ensureToken(home);
    store.load();
    pruneOld(stdinDir, 14);
    // PEEK_THEME=light|dark pins the look regardless of the system setting (screenshots, testing)
    if (['light', 'dark'].includes(process.env.PEEK_THEME)) nativeTheme.themeSource = process.env.PEEK_THEME;
    createWindow();
    wireUi();
    updateMenu = startUpdates(store, win, buildMenu);
    buildMenu();

    if (store.settings.mobile && !quitting) {
      mobile.ready = setMobile('on').catch((e) => dialog.showErrorBox('peek · 폰에서 보기', e.message));
    }
    endpoint = endpointFor(home);
    try {
      await startIpcServer({ endpoint, token, handlers, version: VERSION });
      fs.writeFileSync(endpointFile, `${endpoint}\n`, { mode: 0o600 });
    } catch (e) {
      dialog.showErrorBox('peek', `CLI 연결 통로를 열지 못했습니다: ${e.message}`);
    }
    if (app.isPackaged || process.env.PEEK_WRITE_APP_PATH) fs.writeFileSync(path.join(home, 'app-path'), `${appLaunchPath()}\n`);
    if (app.isPackaged && store.settings.setupVersion !== VERSION) doSetup().catch((e) => console.error('peek: setup failed', e));

    globalShortcut.register(TOGGLE_SHORTCUT, toggleWindow);
    nativeTheme.on('updated', pushState);
    setInterval(pushState, 30000); // "live" dots and relative times age out
    restoreView();
  });

  app.on('activate', () => revealWindow(true));
  let quitPrepared = false;
  app.on('before-quit', (e) => {
    if (!quitPrepared && (quitting || docker?.docked || mobileQueue || mobile.needsStop())) {
      e.preventDefault();
      if (quitting) return;
      quitting = true;
      const undock = docker?.docked ? docker.undock(win) : null;
      const unserve = (mobileQueue ?? Promise.resolve()).catch(() => {}).then(() => mobile.stop());
      Promise.allSettled([undock, unserve]).then(([, stopped]) => {
        if (stopped.status === 'rejected') console.error('peek: Tailscale Serve 종료 실패:', stopped.reason.message);
        quitPrepared = true;
        app.quit();
      });
      return;
    }
    quitting = true;
    store.flush();
    for (const w of watched.values()) w.stop();
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    for (const f of [endpointFile, process.platform === 'win32' ? null : endpoint]) {
      try {
        if (f) fs.unlinkSync(f);
      } catch {
        // already gone
      }
    }
  });
  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });
}
