import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fileReply, relOf, resolveInRoot, viewerAsset, viewerPage } from './artifact.js';
import { PeekError } from './store.js';

const run = promisify(execFile);
const LOOPBACK = '127.0.0.1';
// Mounted as a path on the HTTPS port tailnet ACLs most often allow, next to whatever else is served there.
const SERVE_PORT = '443';
const MOUNT = '/peek';
const SERVE = [`--https=${SERVE_PORT}`, '--set-path', MOUNT];
const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mobile');
// Artifacts run in an opaque-origin sandbox with no network APIs. No popups: a popup would leave the
// sandbox's CSP and could reach the phone's LAN or the tailnet. Code and fonts only from this server
// or well-known CDNs; images and media may come from any https host (a blind GET, nothing is read).
const CDNS = 'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://cdn.skypack.dev https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com https://d3js.org https://cdn.plot.ly';
const artifactCsp = (self) => `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${self} ${CDNS} blob:; style-src 'unsafe-inline' ${self} ${CDNS}; img-src ${self} https: data: blob:; font-src ${self} ${CDNS} data:; media-src ${self} https: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'`;
// The phone UI itself: same-origin only, never framed, its own browsing context group.
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const MAX_CLIENTS = 8; // SSE streams; the oldest is dropped beyond this
const MAX_RENDERS = 2; // concurrent /v text renders (each reads up to 20 MiB)
// Same preview limits as viewer.js; only the bounded slice is read into memory.
const TEXT_BYTES = 3 * 1024 * 1024;
const CSV_BYTES = 20 * 1024 * 1024;
const BODY_BYTES = 128 * 1024; // enough for 20,000 JSON-escaped UTF-16 code units
const TEXT_KINDS = new Set(['markdown', 'csv', 'text']);
const ITEM_PAGE = /^\/i\/[^/]+$/;
const ARTIFACT = /^\/a\/([^/]+)\/(.*)$/s;
const VIEW = /^\/v\/([^/]+)$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const unavailable = (message) => new PeekError('unavailable', message);
const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
const html = (res, body, headOnly) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(headOnly ? undefined : body);
};
const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');
const escapeAttr = (s) => s.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
const revisionNumber = (str) => {
  const n = Number(str);
  if (!/^[1-9]\d*$/.test(str) || !Number.isSafeInteger(n)) throw new HttpError(400, 'invalid revision');
  return n;
};

async function mobileSecret(home) {
  const file = path.join(home, 'mobile-secret');
  try {
    const info = await fs.lstat(file);
    if (!info.isFile()) throw unavailable('peek 모바일 비밀 키가 일반 파일이 아닙니다.');
    const secret = (await fs.readFile(file, 'utf8')).trim();
    if (!/^[0-9a-f]{64}$/.test(secret)) throw unavailable('peek 모바일 비밀 키 파일을 읽을 수 없습니다.');
    if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) await fs.chmod(file, 0o600);
    return secret;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const secret = randomBytes(32).toString('hex');
    await fs.writeFile(file, `${secret}\n`, { flag: 'wx', mode: 0o600 });
    return secret;
  }
}

async function tailscalePath() {
  const command = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  const candidates = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir, command));
  if (process.platform === 'darwin') candidates.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  if (process.platform === 'win32') candidates.push('C:\\Program Files\\Tailscale\\tailscale.exe');
  for (const file of candidates) {
    try {
      await fs.access(file, constants.X_OK);
      if ((await fs.stat(file)).isFile()) return file;
    } catch (e) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(e.code)) throw e;
    }
  }
  throw unavailable('Tailscale 실행 파일이 없습니다. Tailscale을 설치하고 로그인하세요.');
}

async function tailscale(bin, args, secret) {
  try {
    const { stdout } = await run(bin, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    const reason = String(e.stderr || e.stdout || (e.killed ? '응답 시간 초과' : e.code ?? '')).trim().replaceAll(secret, '…');
    throw unavailable(`Tailscale ${args[0]} 명령에 실패했습니다.${reason ? ` ${reason.slice(0, 600)}` : ''}`);
  }
}

async function tailscaleJSON(bin, args, secret) {
  const output = await tailscale(bin, args, secret);
  try {
    const value = JSON.parse(output);
    if (value === null || (typeof value === 'object' && !Array.isArray(value))) return value;
  } catch { /* report the failing command, not its private output */ }
  throw unavailable(`Tailscale ${args[0]} 상태 응답을 해석할 수 없습니다.`);
}

async function identity(bin, secret) {
  const status = await tailscaleJSON(bin, ['status', '--json'], secret);
  const host = status?.Self?.DNSName?.replace(/\.$/, '');
  const owner = status?.User?.[status.Self?.UserID]?.LoginName;
  if (status?.BackendState !== 'Running' || !/^[a-z0-9.-]+\.[a-z0-9-]+$/i.test(host ?? '') || !owner) {
    throw unavailable('Tailscale이 연결되지 않았거나 이 기기의 MagicDNS 이름과 소유자 로그인을 확인할 수 없습니다.');
  }
  return { host, owner };
}

// The /peek handler on <host>:443 is ours only when it proxies to this installation's secret path.
// Other handlers on 443 are left alone. Refuse when 443 is shared through Funnel (that would put
// /peek on the internet), forwarded as raw TCP, or held by a foreground share.
function serveSlot(conf, host, secret) {
  const key = `${host.toLowerCase()}:${SERVE_PORT}`;
  const onPort = (entries) => Object.entries(entries ?? {}).filter(([k]) => k.toLowerCase().endsWith(`:${SERVE_PORT}`));
  if (onPort(conf?.AllowFunnel).some(([, enabled]) => enabled)) return { foreign: true, reason: 'funnel' };
  const tcp = conf?.TCP?.[SERVE_PORT];
  if (tcp && tcp.HTTPS !== true) return { foreign: true };
  if (Object.values(conf?.Foreground ?? {}).some((c) => c?.TCP?.[SERVE_PORT] || onPort(c?.Web).length)) return { foreign: true };
  const web = onPort(conf?.Web).find(([k]) => k.toLowerCase() === key)?.[1];
  const handler = web?.Handlers?.[MOUNT];
  if (!handler) return { target: null };
  const target = handler.Proxy;
  if (Object.keys(handler).length === 1 && new RegExp(`^http://127\\.0\\.0\\.1:[1-9]\\d{0,4}/${secret}/?$`).test(target ?? '')) {
    return { target: target.replace(/\/$/, '') };
  }
  return { foreign: true };
}

async function currentSlot(bin, host, secret) {
  return serveSlot(await tailscaleJSON(bin, ['serve', 'status', '--json'], secret), host, secret);
}

async function fileInfo(file) {
  const st = await fs.stat(file);
  if (!st.isFile()) throw new HttpError(404, 'not found');
  return { file, size: st.size };
}

async function writeFile(req, res, found, type) {
  const { status, headers, body } = fileReply(found, req.headers.range, req.method === 'HEAD');
  if (type) headers['content-type'] = type;
  res.writeHead(status, headers);
  if (body) await pipeline(body, res);
  else res.end();
}

async function sliceText(found, rel, kind) {
  const limit = kind === 'csv' ? CSV_BYTES : TEXT_BYTES;
  const tail = kind === 'text' && /\.log$/i.test(rel);
  const size = found.size;
  const length = Math.min(size, limit);
  const cut = size > limit;
  if (length === 0) return { text: '', cut, size };
  const fd = await fs.open(found.file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await fd.read({ buffer, length, position: tail ? size - length : 0 });
    let text = new TextDecoder().decode(buffer.subarray(0, bytesRead));
    if (cut) {
      const line = tail ? text.indexOf('\n') : text.lastIndexOf('\n');
      if (line > 0) text = tail ? text.slice(line + 1) : text.slice(0, line);
    }
    return { text, cut, size };
  } finally {
    await fd.close();
  }
}

async function readJSON(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_BYTES) throw new HttpError(413, 'request too large');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* same error for malformed and non-object JSON */ }
  throw new HttpError(400, 'invalid JSON');
}

export class Mobile {
  constructor({ store, version, listState, testOwner, findTailscale = tailscalePath }) {
    this.store = store;
    this.version = version;
    this.listState = listState;
    this.testOwner = testOwner;
    this.findTailscale = findTailscale;
    this.token = randomBytes(32).toString('hex');
    this.expectedToken = Buffer.from(this.token);
    this.server = null;
    this.tunnel = null;
    this.clients = new Set();
    this.renders = 0;
    this.viewed = new Set();
    this.ticker = null;
    this.url = null;
    this.owner = null;
    this.error = null;
  }

  status() {
    return { enabled: Boolean(this.url), url: this.url, owner: this.owner, error: this.error };
  }

  itemUrl(id) {
    return this.url && `${this.url}i/${id}`;
  }

  needsStop() {
    return Boolean(this.server || this.tunnel);
  }

  async start() {
    if (this.url) return;
    this.error = null;
    try {
      const secret = await mobileSecret(this.store.home);
      const bin = this.testOwner ? null : await this.findTailscale();
      const { owner, host } = bin ? await identity(bin, secret) : { owner: this.testOwner, host: LOOPBACK };
      const prefix = `/${secret}`;
      const browserPrefix = bin ? MOUNT : prefix;
      const context = { owner, host, prefix, browserPrefix, csp: null };
      const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
        this.request(req, res, context).catch((e) => {
          if (res.destroyed) return;
          if (res.headersSent) return res.destroy();
          const status = e.status ?? (['ENOENT', 'ENOTDIR'].includes(e.code) ? 404 : 500);
          if (status === 413) res.setHeader('connection', 'close');
          json(res, { error: status === 500 ? 'internal error' : status === 404 ? 'not found' : e.message }, status);
        });
      });
      this.server = server;
      server.listen(0, LOOPBACK);
      await once(server, 'listening');
      const port = server.address().port;
      context.csp = artifactCsp(bin ? `https://${host}` : `http://${LOOPBACK}:${port}`);
      context.hostHeader = bin ? host.toLowerCase() : null;
      if (bin) {
        const slot = await currentSlot(bin, host, secret);
        if (slot.reason === 'funnel') throw unavailable('Tailscale Funnel로 443을 인터넷에 공개하고 있어 켜지 않습니다. Funnel을 끈 뒤 다시 켜세요.');
        if (slot.foreign) throw unavailable(`Tailscale Serve의 https://${host}${MOUNT} 경로를 다른 대상이 쓰고 있습니다.`);
        const target = `http://${LOOPBACK}:${port}${prefix}`;
        this.tunnel = { bin, host, secret, target };
        try {
          await tailscale(bin, ['serve', '--bg', ...SERVE, target], secret);
        } catch (e) {
          const actual = await currentSlot(bin, host, secret).catch(() => null);
          if (actual?.target !== target) {
            if (actual) this.tunnel = null;
            throw e;
          }
        }
      }
      this.owner = owner;
      this.url = bin ? `https://${host}${MOUNT}/` : `http://${LOOPBACK}:${port}${prefix}/`;
    } catch (e) {
      this.closeServer();
      this.error = e instanceof PeekError ? e.message : `모바일 서버를 열지 못했습니다${e.code ? ` (${e.code})` : ''}.`;
      throw unavailable(this.error);
    }
  }

  closeServer() {
    this.url = null;
    this.owner = null;
    this.viewed.clear();
    clearInterval(this.ticker);
    this.ticker = null;
    for (const client of this.clients) client.end();
    this.clients.clear();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
  }

  async stop() {
    this.closeServer();
    this.error = null;
    if (!this.tunnel) return;
    const { bin, host, secret, target } = this.tunnel;
    try {
      const slot = await currentSlot(bin, host, secret);
      if (slot.target === target) {
        try {
          await tailscale(bin, ['serve', ...SERVE, 'off'], secret);
        } catch (e) {
          const actual = await currentSlot(bin, host, secret).catch(() => null);
          if (!actual || actual.target === target) throw e;
        }
      }
      this.tunnel = null;
    } catch (e) {
      this.error = e.message;
      throw e;
    }
  }

  stateChanged() {
    this.broadcast('event: state\ndata:\n\n');
  }

  noteAdded(note) {
    if (this.clients.size) this.broadcast(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
  }

  broadcast(message) {
    for (const client of this.clients) {
      if (client.writableNeedDrain) client.destroy(); // let EventSource reconnect and fetch fresh state
      else client.write(message);
    }
  }

  events(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': connected\n\n');
    if (this.clients.size >= MAX_CLIENTS) this.clients.values().next().value.destroy();
    this.clients.add(res);
    if (this.ticker === null) {
      let seconds = 0;
      this.ticker = setInterval(() => {
        // Desktop only watches its open panes. Check files requested by the phone as well.
        let changed = false;
        for (const id of this.viewed) {
          const item = this.store.get(id);
          if (!item) this.viewed.delete(id);
          else if (this.store.addRevision(item)) changed = true;
        }
        if (changed) this.store.changed();
        if (++seconds % 25 === 0) this.broadcast(': ping\n\n');
      }, 1000);
    }
    res.once('close', () => {
      if (!this.clients.delete(res) || this.clients.size) return;
      clearInterval(this.ticker);
      this.ticker = null;
    });
  }

  state() {
    const { sessions, items } = this.listState();
    const order = this.store.items.map((i) => i.id);
    const notes = Object.fromEntries(order.map((id) => [id, []]));
    let toFill = order.length;
    for (let i = this.store.notes.length - 1; i >= 0 && toFill; i--) {
      const note = this.store.notes[i];
      if (!Object.hasOwn(notes, note.artifact_id)) continue;
      const list = notes[note.artifact_id];
      if (list.length === 20) continue;
      if (list.push(note) === 20) toFill--;
    }
    for (const list of Object.values(notes)) list.reverse();
    return { sessions, items, order, notes };
  }

  async api(req, res, route, { owner, host }) {
    if (req.method === 'GET') {
      if (route === '/api/session') return json(res, { token: this.token, owner, host, version: this.version });
      if (route === '/api/state') return json(res, this.state());
      if (route === '/api/events') return this.events(res);
    } else if (req.method === 'POST' && (route === '/api/note' || route === '/api/read')) {
      const supplied = req.headers['x-peek-token'];
      if (typeof supplied !== 'string' || supplied.length !== this.token.length || !/^[a-f0-9]+$/.test(supplied) ||
          !timingSafeEqual(Buffer.from(supplied), this.expectedToken)) throw new HttpError(403, 'invalid token');
      const args = await readJSON(req);
      const item = this.store.get(args.id);
      if (!item) throw new HttpError(404, 'not found');
      if (route === '/api/read') {
        if (item.unread) {
          item.unread = false;
          this.store.changed();
        }
        return json(res, {});
      }
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text || text.length > 20000) throw new HttpError(400, 'note must contain 1–20000 characters');
      const rev = args.revision === undefined ? item.revision : args.revision;
      if (!Number.isSafeInteger(rev) || !item.revisions.some((r) => r.rev === rev)) throw new HttpError(400, 'invalid revision');
      const note = this.store.addNote(item, text, rev);
      this.store.changed();
      return json(res, note);
    }
    throw new HttpError(404, 'not found');
  }

  async artifact(item, rel, rev) {
    // Check the requested spelling before path.join or URL normalization can remove a segment.
    if (!rel || rel.includes('\0')) throw new HttpError(400, 'bad path');
    if (rev && rel === relOf(item)) {
      await resolveInRoot(item, rel, { allowEntry: false, allowMissing: true });
      const copy = this.store.revisionFile(item, rev);
      if (!copy) throw new HttpError(404, 'revision is no longer kept');
      return fileInfo(copy);
    }
    return resolveInRoot(item, rel, { allowEntry: false });
  }

  async view(req, res, item, rev, prefix) {
    const headOnly = req.method === 'HEAD';
    if (!item.path) return html(res, '<!doctype html><meta charset="utf-8"><p>데스크톱에서만 볼 수 있습니다.</p>', headOnly);
    const rel = relOf(item);
    const found = await this.artifact(item, rel, rev);
    if (!headOnly) this.viewed.add(item.id);
    const base = `${prefix}/a/${item.id}/${rev ? `r${rev}/` : ''}`;
    const src = `${base}${encodePath(rel)}`;
    if (item.kind === 'html' || item.kind === 'pdf') {
      // Preserve the entry file's directory so ordinary relative HTML assets keep working.
      res.writeHead(302, { location: src });
      return res.end();
    }
    if (TEXT_KINDS.has(item.kind)) {
      if (headOnly) return html(res, '', true);
      if (this.renders >= MAX_RENDERS) {
        res.setHeader('retry-after', '1');
        throw new HttpError(503, 'busy');
      }
      this.renders++;
      try {
        const content = await sliceText(found, rel, item.kind);
        const directory = src.slice(0, src.lastIndexOf('/') + 1);
        return html(res, viewerPage(rel, item.kind, { mobile: { assets: `${prefix}/v/_/`, directory, content } }), false);
      } finally {
        this.renders--;
      }
    }
    const url = escapeAttr(src);
    const media = item.kind === 'image' ? `<img src="${url}" alt="">`
      : item.kind === 'video' || item.kind === 'audio' ? `<${item.kind} controls preload="metadata" playsinline src="${url}"></${item.kind}>`
        : '<p>이 형식은 데스크톱에서 열어 주세요.</p>';
    return html(res, `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><style>body{margin:0;min-height:100dvh;display:grid;place-items:center}img,video,audio{max-width:100%;max-height:100dvh}</style>${media}</html>`, headOnly);
  }

  async request(req, res, context) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (req.url === context.prefix && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(302, { location: `${context.browserPrefix}/` }); // https://host/peek → /peek/
      return res.end();
    }
    if (!req.url.startsWith(`${context.prefix}/`)) throw new HttpError(404, 'not found');
    if (req.headers['tailscale-user-login'] !== context.owner) throw new HttpError(403, 'forbidden');
    if (req.headers['tailscale-funnel-request']) throw new HttpError(403, 'forbidden'); // never from the internet
    // tailscale serve keeps the browser's Host; anything else reached the port some other way
    if (context.hostHeader && String(req.headers.host).toLowerCase() !== context.hostHeader) throw new HttpError(403, 'forbidden');
    const queryAt = req.url.indexOf('?');
    const route = req.url.slice(context.prefix.length, queryAt < 0 ? undefined : queryAt);
    if (route.startsWith('/api/')) return this.api(req, res, route, context);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(404, 'not found');
    if (route.startsWith('/a/') || route.startsWith('/v/')) res.setHeader('content-security-policy', context.csp);
    if (route === '/' || ITEM_PAGE.test(route) || route.startsWith('/ui/')) {
      res.setHeader('content-security-policy', UI_CSP);
      res.setHeader('cross-origin-opener-policy', 'same-origin');
      res.setHeader('x-frame-options', 'DENY');
      if (!route.startsWith('/ui/')) return html(res, await uiIndex(context.browserPrefix), req.method === 'HEAD');
      const name = decodePath(route.slice(4));
      if (!name) throw new HttpError(404, 'not found');
      const found = await resolveInRoot({ root: UI_ROOT }, name, { allowEntry: false });
      if (path.basename(found.file).toLowerCase() === 'dev-server.mjs') throw new HttpError(404, 'not found');
      return writeFile(req, res, found, name.endsWith('.webmanifest') ? 'application/manifest+json' : undefined);
    }
    if (route.startsWith('/v/_/')) {
      const file = viewerAsset(route.slice(5));
      if (!file) throw new HttpError(404, 'not found');
      return writeFile(req, res, await fileInfo(file));
    }
    const a = ARTIFACT.exec(route);
    if (a) {
      const item = this.store.get(a[1]);
      if (!item?.path) throw new HttpError(404, 'not found');
      let rel = decodePath(a[2]);
      const old = /^r([1-9]\d*)\/(.*)$/s.exec(rel);
      if (old) rel = old[2];
      const found = await this.artifact(item, rel, old ? revisionNumber(old[1]) : null);
      if (item.kind === 'pdf' && rel === relOf(item) && req.method === 'GET') this.viewed.add(item.id);
      return writeFile(req, res, found);
    }
    const v = VIEW.exec(route);
    if (v) {
      const item = this.store.get(v[1]);
      if (!item) throw new HttpError(404, 'not found');
      const rev = queryAt < 0 ? null : new URLSearchParams(req.url.slice(queryAt)).get('rev');
      return this.view(req, res, item, rev === null ? null : revisionNumber(rev), context.browserPrefix);
    }
    throw new HttpError(404, 'not found');
  }
}

/** The page is served at / and /i/<id>; its "ui/…" links become absolute so both depths load the same files. */
async function uiIndex(prefix) {
  return (await fs.readFile(path.join(UI_ROOT, 'index.html'), 'utf8')).replace(/(href|src)="ui\//g, `$1="${prefix}/ui/`);
}

function decodePath(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'bad path');
  }
}
