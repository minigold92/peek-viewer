import { BrowserWindow, Menu, WebContentsView, clipboard, dialog, session, shell } from 'electron';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { SCHEME, entryUrl, makeArtifactHandler } from './artifact.js';

export const PARTITION = 'peek-preview';
const LOAD_TIMEOUT = 15000;
const INPUT_WINDOW = 1500;
const DNS_TTL = 3000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ipv4Private(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** Loopback, private, link-local and local-only names. */
export function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$|\.$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (net.isIPv4(h)) return ipv4Private(h);
  if (net.isIPv6(h)) {
    const ip = new URL(`http://[${h}]/`).hostname.slice(1, -1);
    // Also exclude IPv4-compatible and mapped addresses (including their hex spellings).
    return ip.startsWith('::') || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
  }
  return false;
}

/** host:port with loopback aliases (localhost, 127.0.0.1, ::1) treated as one host. */
function originKey(u) {
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const host = h === 'localhost' || h === '::1' || (net.isIPv4(h) && h.startsWith('127.')) ? 'loopback' : h;
  const port = u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80');
  return `${host}:${port}`;
}

/**
 * One preview pane: a sandboxed WebContentsView in the shared in-memory preview session.
 * `shown` is what it displays: { item, rev, diff } (rev/diff null = the file as it is now).
 */
class Pane {
  constructor(owner, name) {
    this.owner = owner;
    this.name = name;
    this.shown = null;
    this.loadSeq = 0;
    this.collector = null;
    this.status = { loading: false, error: null };
    this.view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        plugins: true, // Chromium PDF viewer
        spellcheck: false,
        backgroundThrottling: false,
        // A file dropped on the preview becomes a file: navigation, which will-navigate turns into
        // "open in peek". Pages cannot start file: navigations themselves (Chromium blocks them).
        navigateOnDragDrop: true,
      },
    });
    this.view.setVisible(false);
    owner.win.contentView.addChildView(this.view);
    owner.wire(this);
  }

  get wc() {
    return this.view.webContents;
  }

  get item() {
    return this.shown?.item ?? null;
  }

  setStatus(s) {
    this.status = { ...this.status, ...s };
    this.owner.onStatus();
  }

  setBounds(b) {
    if (!b) return;
    this.view.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.max(0, Math.round(b.width)), height: Math.max(0, Math.round(b.height)) });
  }

  clear() {
    this.shown = null;
    this.loadSeq += 1;
    this.status = { loading: false, error: null };
    this.view.setVisible(false);
    this.wc.loadURL('about:blank').catch(() => {});
  }

  /** Show an item (optionally an older revision or a diff). Returns load status and errors. */
  async display(item, { rev = null, diff = null, collect = false } = {}) {
    const seq = ++this.loadSeq;
    this.shown = { item, rev, diff };
    this.lastInput = 0;
    this.displayedAt = Date.now();
    this.displayedSig = item.sig ?? null;
    this.view.setBackgroundColor(!diff && (item.kind === 'html' || item.kind === 'url') ? '#ffffff' : '#00000000');
    if (!this.owner.hidden) this.view.setVisible(true);
    const errors = [];
    this.collector = collect ? errors : null;
    let timedOut = false;
    let failed = false;
    try {
      await Promise.race([
        this.wc.loadURL(entryUrl(item, { rev, diff })),
        sleep(LOAD_TIMEOUT).then(() => {
          timedOut = true;
        }),
      ]);
    } catch (e) {
      // loadURL also rejects when it cancels a navigation still in flight (an item shown a moment
      // earlier); ours carries on, so wait for it instead of reporting a failure
      const aborted = e?.errno === -3 || e?.code === 'ERR_ABORTED' || /ERR_ABORTED|\(-3\)/.test(String(e?.message));
      if (seq === this.loadSeq && aborted) {
        const until = Date.now() + LOAD_TIMEOUT;
        while (seq === this.loadSeq && this.wc.isLoading() && Date.now() < until) await sleep(50);
      } else if (seq === this.loadSeq) {
        failed = true;
        errors.push(`load failed: ${e.message}`);
      }
    }
    if (timedOut) errors.push(`load did not finish within ${LOAD_TIMEOUT / 1000}s`);
    if (collect && seq === this.loadSeq) await sleep(600); // let late script errors arrive
    if (this.collector === errors) this.collector = null;
    const superseded = seq !== this.loadSeq;
    const status = superseded ? 'superseded' : failed ? 'error' : timedOut ? 'timeout' : 'rendered';
    return { errors, superseded, status };
  }

  /** Re-render what is shown, keeping the scroll position. */
  async refresh() {
    const shown = this.shown;
    if (!shown) return;
    const { item } = shown;
    const seq = this.loadSeq;
    const still = () => this.shown === shown && this.loadSeq === seq;
    if (!shown.diff && item.kind !== 'html' && item.kind !== 'url' && item.kind !== 'pdf') {
      const done = await this.wc
        .executeJavaScript('typeof window.__peekRefresh === "function" ? (window.__peekRefresh(), true) : false')
        .catch(() => false);
      if (done || !still()) return;
    }
    if (item.kind === 'url') {
      this.wc.reload();
      return;
    }
    const pos = await this.wc.executeJavaScript('[scrollX, scrollY]').catch(() => null);
    if (!still()) return;
    const { superseded } = await this.display(item, { rev: shown.rev, diff: shown.diff });
    if (pos && !superseded) this.wc.executeJavaScript(`scrollTo(${Number(pos[0]) || 0}, ${Number(pos[1]) || 0})`).catch(() => {});
  }

  /** PNG of the pane as shown, or null when the window cannot be captured (hidden, screen locked). */
  async capture() {
    if (!this.shown) return null;
    const seq = this.loadSeq;
    try {
      const img = await this.wc.capturePage();
      return img.isEmpty() || seq !== this.loadSeq ? null : img;
    } catch {
      return null;
    }
  }
}

/**
 * The preview area: two panes (left, right) sharing one sandboxed session. Scripts in previews run
 * and reach the internet; they cannot reach this machine's other services, local files outside the
 * artifact folder, or the app.
 */
export class Previews {
  constructor(win, { onOpenPath, onStatus, revFile, onKey, itemMenu }) {
    this.win = win;
    this.itemMenu = itemMenu;
    this.onOpenPath = onOpenPath;
    this.onStatus = onStatus;
    this.onKey = onKey;
    this.hidden = false;
    this.dnsCache = new Map();
    this.lastExternal = 0;
    this.openingExternal = false;
    this.offscreen = new Map();

    const ses = session.fromPartition(PARTITION);
    this.session = ses;
    // Only items on screen (and one being captured offscreen) are served, so an artifact's
    // scripts cannot pull in other artifacts' files.
    ses.protocol.handle(SCHEME, makeArtifactHandler((id) => this.servedItem(id), revFile));
    const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'file://*/*'] };
    const check = (url, id, cb) => this.blocked(url, id).then(
      (cancel) => cb({ cancel }),
      () => cb({ cancel: true }),
    );
    ses.webRequest.onBeforeRequest(filter, (d, cb) => check(d.url, d.webContentsId, cb));
    // onBeforeRedirect is observational only. Cancel at the response headers, before following it.
    ses.webRequest.onHeadersReceived(filter, (d, cb) => {
      if (![301, 302, 303, 307, 308].includes(d.statusCode)) return cb({});
      const location = Object.entries(d.responseHeaders ?? {}).find(([key]) => key.toLowerCase() === 'location')?.[1];
      if (!location) return cb({});
      if (location.length !== 1 || !URL.canParse(location[0], d.url)) return cb({ cancel: true });
      check(new URL(location[0], d.url).href, d.webContentsId, cb);
    });
    const allowed = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
    ses.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
    ses.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));

    this.left = new Pane(this, 'left');
    this.right = new Pane(this, 'right');
  }

  panes() {
    return [this.left, this.right];
  }

  pane(name) {
    return name === 'right' ? this.right : this.left;
  }

  servedItem(id) {
    for (const p of this.panes()) if (p.item?.id === id) return p.item;
    return this.offscreen.get(id) ?? null;
  }

  paneOf(webContentsId) {
    return this.panes().find((p) => p.wc.id === webContentsId) ?? null;
  }

  /**
   * Requests from previews may go to the internet but not to this machine or the local network,
   * so a page cannot poke at dev servers, routers or cloud metadata. The one exception is the
   * local server the person opened on purpose (`peek http://localhost:5173`): its own origin.
   */
  async blocked(url, webContentsId) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return true;
    }
    if (!/^(https?|wss?):$/.test(u.protocol)) return true;
    let local;
    try {
      local = await this.privateHost(u.hostname);
    } catch {
      return true; // never grant the explicitly opened origin exception on a DNS failure
    }
    if (!local) return false;
    const opened = webContentsId && this.paneOf(webContentsId)?.item?.url;
    return !(opened && originKey(new URL(opened)) === originKey(u));
  }

  /** Use Chromium's preview-session resolver for both requests and browser handoffs. */
  async privateHost(host) {
    if (isPrivateHost(host)) return true;
    if (net.isIP(host.replace(/^\[|\]$/g, ''))) return false;
    const hit = this.dnsCache.get(host);
    if (hit && hit.until > Date.now()) return hit.value;
    const { endpoints } = await this.session.resolveHost(host);
    if (!endpoints.length || endpoints.some((e) => !net.isIP(e.address))) throw new Error('no resolved address');
    const value = endpoints.some((e) => isPrivateHost(e.address));
    if (this.dnsCache.size >= 500) this.dnsCache.clear();
    this.dnsCache.set(host, { value, until: Date.now() + DNS_TTL });
    return value;
  }

  /** Only the trusted app UI can request a browser handoff without a preview pane. */
  async openExternal(url, pane = null) {
    if (!URL.canParse(url)) return;
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return;
    const now = Date.now();
    if (this.openingExternal || now - this.lastExternal < INPUT_WINDOW) return;
    this.openingExternal = true;
    this.lastExternal = now;
    const shown = pane?.shown;
    const gesture = !pane || now - pane.lastInput < INPUT_WINDOW;
    try {
      if (await this.blocked(u.href)) return;
      if (pane && (!shown || pane.shown !== shown)) return;
      if (!gesture) {
        const { response } = await dialog.showMessageBox(this.win, {
          type: 'question', message: '기본 브라우저에서 이 주소를 열까요?', detail: u.href,
          buttons: ['취소', '열기'], defaultId: 0, cancelId: 0,
        });
        if (response !== 1 || pane.shown !== shown || await this.blocked(u.href)) return;
      }
      await shell.openExternal(u.href);
    } catch (e) {
      console.error('peek: opening external link failed', e);
    } finally {
      this.openingExternal = false;
    }
  }

  sameArtifact(pane, url) {
    try {
      const u = new URL(url);
      return u.protocol === `${SCHEME}:` && u.hostname === pane.item?.id;
    } catch {
      return false;
    }
  }

  wire(pane) {
    const wc = pane.wc;
    wc.setWebRTCIPHandlingPolicy('default_public_interface_only');
    wc.on('input-event', (_e, input) => {
      if (['mouseDown', 'keyDown', 'rawKeyDown'].includes(input.type)) pane.lastInput = Date.now();
    });
    wc.on('did-navigate', () => { pane.lastInput = 0; });
    wc.on('before-input-event', (e, input) => this.onKey(e, input, pane.name));
    wc.on('focus', () => this.onKey(null, { type: 'focus' }, pane.name));
    wc.setWindowOpenHandler(({ url }) => {
      if (this.sameArtifact(pane, url)) wc.loadURL(url);
      else this.openExternal(url, pane);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e) => {
      const url = e.url;
      if (url.startsWith('file:')) {
        // A file dropped onto the preview: open it in peek instead.
        e.preventDefault();
        try {
          this.onOpenPath(fileURLToPath(url), pane.name);
        } catch {
          // not a local path
        }
        return;
      }
      if (pane.item?.url) return; // browsing a URL item behaves like a browser
      if (this.sameArtifact(pane, url)) return;
      e.preventDefault();
      this.openExternal(url, pane);
    });
    wc.on('console-message', (...args) => {
      const d = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
      const isError = d.level === 'error' || d.level === 3;
      // a page being replaced can still log (an image cancelled mid-load); that is not this item's error
      const from = /^peek-artifact:\/\/([^/]+)/.exec(String(d.sourceId ?? ''))?.[1];
      const stale = from && from !== pane.shown?.item?.id;
      if (isError && !stale && pane.collector && pane.collector.length < 20) {
        const where = d.sourceId ? ` (${String(d.sourceId).split('/').pop()}:${d.lineNumber})` : '';
        pane.collector.push(`console: ${d.message}${where}`);
      }
    });
    wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (code === -3) return; // aborted by a newer load
      const msg = `load failed: ${desc} (${code}) ${url}`;
      if (pane.collector && pane.collector.length < 20) pane.collector.push(msg);
      if (isMain) pane.setStatus({ loading: false, error: msg });
    });
    wc.on('render-process-gone', (_e, d) => pane.setStatus({ loading: false, error: `renderer stopped: ${d.reason}` }));
    wc.on('did-start-loading', () => pane.setStatus({ loading: true, error: null }));
    wc.on('did-stop-loading', () => pane.setStatus({ loading: false }));
    wc.on('context-menu', (_e, p) => {
      const items = [];
      if (p.selectionText) items.push({ role: 'copy', label: '복사' });
      if (p.linkURL) items.push({ label: '링크 주소 복사', click: () => clipboard.writeText(p.linkURL) });
      if (p.srcURL && p.mediaType === 'image') items.push({ label: '이미지 복사', click: () => wc.copyImageAt(p.x, p.y) });
      if (pane.item?.url) {
        items.push({ label: '뒤로', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() });
        items.push({ label: '앞으로', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() });
      }
      items.push({ role: 'selectAll', label: '모두 선택' }, { type: 'separator' });
      items.push({ label: '새로고침', click: () => pane.refresh() });
      // the shown file itself: copy its path, reveal it, versions…
      const fileItems = pane.item && this.itemMenu?.(pane.item, pane.name);
      if (fileItems?.length) items.push({ type: 'separator' }, ...fileItems);
      items.push({ type: 'separator' }, { label: '요소 검사', click: () => wc.inspectElement(p.x, p.y) });
      Menu.buildFromTemplate(items).popup({ window: this.win });
    });
  }

  /** Hide the panes (an overlay is open) and return pictures of them to put in their place. */
  async hide() {
    const shots = {};
    for (const p of this.panes()) {
      const img = p.shown && p.view.getVisible() ? await p.capture() : null;
      shots[p.name] = img ? img.toDataURL() : null;
    }
    this.hidden = true;
    for (const p of this.panes()) p.view.setVisible(false);
    return shots;
  }

  show(split) {
    this.hidden = false;
    this.left.view.setVisible(Boolean(this.left.shown));
    this.right.view.setVisible(Boolean(split && this.right.shown));
  }

  /** Render an item in a hidden offscreen window of the same session and grab it. */
  async renderOffscreen(item, { width = 900, height = 1000 } = {}) {
    const off = new BrowserWindow({
      show: false,
      width: Math.max(320, width),
      height: Math.max(240, height),
      webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, plugins: true },
    });
    this.offscreen.set(item.id, item);
    try {
      off.webContents.setWebRTCIPHandlingPolicy('default_public_interface_only');
      off.webContents.setAudioMuted(true);
      off.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      off.webContents.on('will-navigate', (e) => e.preventDefault());
      await Promise.race([off.loadURL(entryUrl(item)).catch(() => {}), sleep(LOAD_TIMEOUT)]);
      await sleep(800);
      return await off.webContents.capturePage();
    } finally {
      this.offscreen.delete(item.id);
      off.destroy();
    }
  }
}
