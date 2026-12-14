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
import { fileReply, openChecked, relOf, resolveInRoot, viewerAsset, viewerPage } from './artifact.js';
import { PeekError } from './store.js';

const run = promisify(execFile);
const LOOPBACK = '127.0.0.1';
const DEFAULT_PORT = 8443;
// Specifying '/' matters: without --set-path, `serve ... off` removes every handler on that port.
const serveFlags = (port, mount) => [`--https=${port}`, '--set-path', mount];
const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mobile');
// Artifacts run in an opaque-origin sandbox. Blob workers inherit this CSP; local worker files carry it too.
const CDNS = 'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com';
const SCRIPTS = `${CDNS} https://esm.sh https://cdn.skypack.dev https://cdn.tailwindcss.com https://d3js.org https://cdn.plot.ly`;
// Residual risk: images and media can still send HTTPS requests to the internet, LAN or tailnet.
export const artifactCsp = (self) => `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${self} ${SCRIPTS} blob:; worker-src ${self} blob:; style-src 'unsafe-inline' ${self} ${CDNS} https://fonts.googleapis.com; img-src ${self} https: data: blob:; font-src ${self} ${CDNS} https://fonts.gstatic.com data:; media-src ${self} https: blob:; connect-src 'none'; frame-src 'none'; frame-ancestors ${self}; form-action 'none'; base-uri 'none'`;
// The phone UI itself: same-origin only, never framed, its own browsing context group.
export const UI_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const MAX_CLIENTS = 8; // SSE streams; the oldest is dropped beyond this
const MAX_RENDERS = 2; // concurrent /v text renders (each reads up to 20 MiB)
// Same preview limits as viewer.js; only the bounded slice is read into memory.
const TEXT_BYTES = 3 * 1024 * 1024;
const CSV_BYTES = 20 * 1024 * 1024;
const BODY_BYTES = 128 * 1024; // enough for 20,000 JSON-escaped UTF-16 code units
const TEXT_KINDS = new Set(['markdown', 'csv', 'text']);
const ITEM_PAGE = /^\/i\/[^/]+$/;
// Keep the whole relative path, including folders called "r1", under either prefix.
export const ARTIFACT = /^\/(?:a|r\/([1-9]\d*))\/([^/]+)\/(.*)$/s;
export const artifactBase = (id, rev) => `/${rev ? `r/${rev}` : 'a'}/${id}/`;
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

const serveConfig = (bin, secret) => tailscaleJSON(bin, ['serve', 'status', '--json'], secret);

// Only a loopback proxy to this installation's exact secret path proves ownership.
function ownTarget(conf, host, port, mount, secret) {
  const key = `${host.toLowerCase()}:${port}`;
  const web = Object.entries(conf?.Web ?? {}).find(([k]) => k.toLowerCase() === key)?.[1];
  const handler = web?.Handlers?.[mount];
  if (typeof handler?.Proxy !== 'string' || Object.keys(handler).length !== 1) return null;
  const match = new RegExp(`^http://127\\.0\\.0\\.1:([1-9]\\d{0,4})/${secret}/?$`).exec(handler.Proxy);
  return match && Number(match[1]) <= 65535 ? handler.Proxy.replace(/\/$/, '') : null;
}

function checkPort(conf, host, port, secret) {
  // Another path on the same origin could read the UI's token and state, even if '/' is free.
  const onPort = (key) => key.endsWith(`:${port}`);
  const hint = 'peek을 종료한 뒤 state.json의 settings.mobilePort를 비어 있는 HTTPS 포트 번호로 바꾸세요.';
  const foreground = Object.values(conf?.Foreground ?? {});
  const funnel = (c) => Object.entries(c?.AllowFunnel ?? {}).some(([key, enabled]) => onPort(key) && enabled);
  if (funnel(conf) || foreground.some(funnel)) {
    throw unavailable(`Tailscale Funnel이 ${port} 포트를 인터넷에 공개하고 있어 켜지 않습니다. ${hint}`);
  }
  const tcp = conf?.TCP?.[port];
  const target = ownTarget(conf, host, port, '/', secret);
  const web = Object.keys(conf?.Web ?? {}).filter(onPort);
  const occupied = web.length > 0 && (!target || web.length !== 1 || Object.keys(conf.Web[web[0]].Handlers).length !== 1);
  if (occupied || (tcp && (!target || tcp.HTTPS !== true || tcp.TCPForward || tcp.HTTP)) ||
      foreground.some((c) => c?.TCP?.[port] || Object.keys(c?.Web ?? {}).some(onPort))) {
    throw unavailable(`Tailscale Serve의 ${port} 포트를 다른 서비스가 사용하고 있습니다. ${hint}`);
  }
  return target;
}

async function removeMount(bin, host, port, mount, secret, expected) {
  const conf = await serveConfig(bin, secret);
  const target = ownTarget(conf, host, port, mount, secret);
  if (!target || (expected && target !== expected)) return conf;
  // A timeout may mean the command was applied. Inspect the actual configuration before deciding.
  let error;
  try {
    await tailscale(bin, ['serve', ...serveFlags(port, mount), 'off'], secret);
  } catch (e) {
    error = e;
  }
  const after = await serveConfig(bin, secret);
  if (ownTarget(after, host, port, mount, secret) === target) {
    throw error ?? unavailable(`Tailscale Serve의 ${port} 포트에서 ${mount} 경로를 해제하지 못했습니다.`);
  }
  return after;
}

async function fileInfo(file) {
  const st = await fs.stat(file);
  if (!st.isFile()) throw new HttpError(404, 'not found');
  return { file, size: st.size };
}

async function writeFile(req, res, found, type) {
  const { status, headers, body } = await fileReply(found, req.headers.range, req.method === 'HEAD');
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
  const fd = await openChecked(found);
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
    this.ready = Promise.resolve(); // main assigns the queued restore here before accepting IPC requests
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
      const servePort = this.store.settings.mobilePort ?? DEFAULT_PORT;
      if (!Number.isInteger(servePort) || servePort < 1 || servePort > 65535) {
        throw unavailable('state.json의 settings.mobilePort는 1~65535 사이의 정수여야 합니다.');
      }
      const secret = await mobileSecret(this.store.home);
      const bin = this.testOwner ? null : await this.findTailscale();
      const { owner, host } = bin ? await identity(bin, secret) : { owner: this.testOwner, host: LOOPBACK };
      const prefix = `/${secret}`;
      const browserPrefix = bin ? '' : prefix;
      const authority = servePort === 443 ? host : `${host}:${servePort}`;
      const context = { owner, host, prefix, browserPrefix, hostHeader: bin ? authority.toLowerCase() : null, csp: null };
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
      const origin = bin ? `https://${authority}` : `http://${LOOPBACK}:${port}`;
      context.csp = artifactCsp(origin);
      if (bin) {
        const conf = await removeMount(bin, host, 443, '/peek', secret); // migrate the 0.4.0 shared origin
        checkPort(conf, host, servePort, secret);
        const target = `http://${LOOPBACK}:${port}${prefix}`;
        this.tunnel = { bin, host, port: servePort, secret, target };
        let error;
        try {
          await tailscale(bin, ['serve', '--bg', ...serveFlags(servePort, '/'), target], secret);
        } catch (e) {
          error = e;
        }
        const actual = await serveConfig(bin, secret);
        if (checkPort(actual, host, servePort, secret) !== target) {
          this.tunnel = null;
          throw error ?? unavailable(`Tailscale Serve의 ${servePort} 포트 연결을 확인할 수 없습니다.`);
        }
      }
      this.owner = owner;
      this.url = `${origin}${browserPrefix}/`;
    } catch (e) {
      let message = e instanceof PeekError ? e.message : `모바일 서버를 열지 못했습니다${e.code ? ` (${e.code})` : ''}.`;
      // If the post-mount check failed (e.g. another handler appeared), undo only our exact target.
      try {
        await this.stop();
      } catch (cleanup) {
        message += ` ${cleanup.message}`;
      }
      this.error = message;
      throw unavailable(message);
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
    const { bin, host, port, secret, target } = this.tunnel;
    try {
      await removeMount(bin, host, port, '/', secret, target);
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

  async api(req, res, route, { owner, host }, queryAt) {
    if (req.method === 'GET') {
      if (route === '/api/session') return json(res, { token: this.token, owner, host, version: this.version });
      if (route === '/api/state') {
        if (queryAt >= 0) {
          const id = new URLSearchParams(req.url.slice(queryAt)).get('view');
          if (id && this.store.get(id)?.path) this.viewed.add(id);
        }
        return json(res, this.state());
      }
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
      const live = await resolveInRoot(item, rel, { allowMissing: true });
      const copy = this.store.revisionFile(item, rev);
      if (copy) return copy;
      // Large files have no snapshot, but the current version can still be viewed.
      if (rev === item.revision && live && !item.revisions.at(-1)?.file) return live;
      throw new HttpError(404, 'revision is no longer kept');
    }
    return resolveInRoot(item, rel);
  }

  async view(req, res, item, rev, prefix) {
    const headOnly = req.method === 'HEAD';
    if (!item.path) return html(res, '<!doctype html><meta charset="utf-8"><p>데스크톱에서만 볼 수 있습니다.</p>', headOnly);
    const rel = relOf(item);
    const found = await this.artifact(item, rel, rev);
    if (!headOnly) this.viewed.add(item.id);
    const src = `${prefix}${artifactBase(item.id, rev)}${encodePath(rel)}`;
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
    if (!req.url.startsWith(`${context.prefix}/`)) throw new HttpError(404, 'not found');
    if (req.headers['tailscale-user-login'] !== context.owner) throw new HttpError(403, 'forbidden');
    if ('tailscale-funnel-request' in req.headers) throw new HttpError(403, 'forbidden'); // never from the internet
    // tailscale serve keeps the browser's Host; anything else reached the port some other way
    if (context.hostHeader && String(req.headers.host).toLowerCase() !== context.hostHeader) throw new HttpError(403, 'forbidden');
    const queryAt = req.url.indexOf('?');
    const route = req.url.slice(context.prefix.length, queryAt < 0 ? undefined : queryAt);
    if (route.startsWith('/api/')) return this.api(req, res, route, context, queryAt);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(404, 'not found');
    if (route.startsWith('/a/') || route.startsWith('/r/') || route.startsWith('/v/')) res.setHeader('content-security-policy', context.csp);
    if (route === '/' || ITEM_PAGE.test(route) || route.startsWith('/ui/')) {
      res.setHeader('content-security-policy', UI_CSP);
      res.setHeader('cross-origin-opener-policy', 'same-origin');
      res.setHeader('x-frame-options', 'DENY');
      if (!route.startsWith('/ui/')) return html(res, await uiIndex(context.browserPrefix), req.method === 'HEAD');
      const name = decodePath(route.slice(4));
      if (!name) throw new HttpError(404, 'not found');
      const found = await resolveInRoot({ root: UI_ROOT }, name);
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
      const [, rev, id, raw] = a;
      const item = this.store.get(id);
      if (!item?.path) throw new HttpError(404, 'not found');
      const rel = decodePath(raw);
      const found = await this.artifact(item, rel, rev ? revisionNumber(rev) : null);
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
