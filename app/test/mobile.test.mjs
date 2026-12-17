// Real Electron + CLI + HTTP, using the development-only owner bypass. No Tailscale mutation.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Mobile } from '../src/mobile.js';
import { Store } from '../src/store.js';

const exec = promisify(execFile);
const appDir = fileURLToPath(new URL('../', import.meta.url));
const electron = createRequire(import.meta.url)('electron');
const cli = path.join(appDir, 'resources', 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'peek.exe' : 'peek');
const CHROME = process.env.CHROME ?? {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform] ?? 'google-chrome';
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'peek-mobile-')));
const home = path.join(tmp, 'home');
const scene = path.join(tmp, 'site');
const profile = path.join(tmp, 'chrome');
const owner = 'me@example.com';
const headers = { 'Tailscale-User-Login': owner };
const env = { ...process.env, PEEK_HOME: home, PEEK_MOBILE_TEST_OWNER: owner };
for (const key of ['OMPCODE', 'PI_SESSION_ID', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'HC_TERMINAL_ID', 'PEEK_AGENT', 'PEEK_SESSION', 'PEEK_WRITE_APP_PATH']) delete env[key];

const peek = async (args) => (await exec(cli, args, { env, cwd: tmp, timeout: 15000 })).stdout.trim();
const command = async (...args) => JSON.parse(await peek([...args, '--json']));
const eventually = async (read, reason, timeout = 8000) => {
  const until = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < until);
  throw new Error(reason);
};

function rawGet(origin, pathname, extraHeaders) {
  // fetch()/WHATWG URL remove literal and percent-encoded dot segments before sending them.
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin);
    const req = http.request({ hostname, port, path: pathname, headers: { ...headers, ...extraHeaders }, signal: AbortSignal.timeout(5000) }, (res) => {
      res.on('end', () => resolve(res.statusCode));
      res.on('error', reject);
      res.resume();
    });
    req.on('error', reject);
    req.end();
  });
}

/** group: the process was spawned detached (POSIX), so its helpers share its process group and die with it. */
async function stop(proc, { group = false } = {}) {
  if (!proc?.pid) return;
  const running = proc.exitCode === null && proc.signalCode === null;
  const exited = running ? once(proc, 'exit', { signal: AbortSignal.timeout(5000) }) : null;
  if (group && process.platform !== 'win32') {
    try { process.kill(-proc.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  } else if (running) proc.kill('SIGKILL');
  await exited;
}

function stream(reader) {
  const decoder = new TextDecoder();
  let pending = '';
  return async (event) => {
    for (;;) {
      const end = pending.indexOf('\n\n');
      if (end >= 0) {
        const record = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (record.startsWith(`event: ${event}\n`)) return record.slice(record.indexOf('\ndata:') + 7).trim();
        continue;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error(`SSE ended before ${event}`);
      pending += decoder.decode(value, { stream: true });
    }
  };
}

async function chromeSession(proc) {
  const port = await eventually(() => {
    assert.equal(proc.exitCode, null, 'Chrome exited before opening CDP');
    const file = path.join(profile, 'DevToolsActivePort');
    try {
      return existsSync(file) && readFileSync(file, 'utf8').split('\n')[0];
    } catch (e) {
      if (e.code === 'EBUSY' || e.code === 'EPERM') return false; // Windows: Chrome is still writing it
      throw e;
    }
  }, 'Chrome did not expose its CDP port');
  const target = await eventually(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
    return pages.find((page) => page.type === 'page');
  }, 'Chrome did not open a page target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  let id = 0;
  const waiting = new Map();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    const pending = waiting.get(msg.id);
    if (!pending) return;
    waiting.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) pending.reject(new Error(msg.error.message));
    else pending.resolve(msg.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => {
      waiting.delete(key);
      reject(new Error(`CDP ${method} timed out`));
    }, 4000);
    waiting.set(key, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
  return { ws, call };
}

async function testServeOwnership() {
  if (process.platform === 'win32') return; // POSIX executable fixture; Electron bypass runs on both platforms
  const dir = path.join(tmp, 'fake-tailscale');
  const config = path.join(dir, 'config.json');
  const mock = path.join(dir, 'cli.cjs');
  const host = 'test-device.example.ts.net';
  const addr = `${host}:8443`;
  const legacy = `${host}:443`;
  const other = { '/': { Text: 'leave alone' }, '/report': { Proxy: 'http://127.0.0.1:8766' } };
  const existing = { TCP: { 443: { HTTPS: true } }, Web: { [legacy]: { Handlers: other } } };
  const writeConfig = (value) => writeFileSync(config, JSON.stringify(value));
  const readConfig = () => JSON.parse(readFileSync(config, 'utf8'));
  mkdirSync(dir);
  writeFileSync(mock, `const assert = require('node:assert/strict'), fs = require('node:fs');
const args = process.argv.slice(2), file = ${JSON.stringify(config)}, host = ${JSON.stringify(host)};
if (args.join(' ') === 'status --json') {
  process.stdout.write(JSON.stringify({BackendState: 'Running', Self: { DNSName: ${JSON.stringify(`${host}.`)}, UserID: 7 }, User: { 7: { LoginName: 'me@example.com' } }}));
} else {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (args.join(' ') === 'serve status --json') process.stdout.write(JSON.stringify(cfg));
  else {
    assert.strictEqual(args.shift(), 'serve');
    const bg = args[0] === '--bg';
    if (bg) args.shift();
    const [flag, setPath, mount, target] = args;
    assert.strictEqual(args.length, 4);
    assert.match(flag, /^--https=\\d+$/);
    assert.strictEqual(setPath, '--set-path');
    const port = flag.split('=')[1], addr = host + ':' + port;
    if (bg) {
      assert.strictEqual(mount, '/');
      if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/[a-f0-9]{64}$/.test(target)) throw new Error('bad proxy target');
      cfg.TCP[port] = { HTTPS: true };
      cfg.Web[addr] ??= { Handlers: {} };
      cfg.Web[addr].Handlers[mount] = { Proxy: target };
    } else {
      assert.strictEqual(target, 'off');
      const handlers = cfg.Web[addr].Handlers;
      assert.ok(handlers[mount]);
      delete handlers[mount];
      if (!Object.keys(handlers).length) {
        delete cfg.Web[addr];
        delete cfg.TCP[port];
      }
    }
    fs.writeFileSync(file, JSON.stringify(cfg));
  }
}`);
  const fakeBin = path.join(dir, 'tailscale');
  writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mock)} "$@"\n`, { mode: 0o700 });
  const makeMobile = () => new Mobile({
    store: new Store(home), version: 'test', listState: () => ({ sessions: [], items: {} }), findTailscale: () => fakeBin,
  });
  const mobile = makeMobile();
  const replacement = makeMobile();
  try {
    const taken = { ...existing, TCP: { ...existing.TCP, 8443: { HTTPS: true } } };
    for (const conflict of [
      { ...existing, Foreground: { 'another-screen': { TCP: { 8443: { TCPForward: '127.0.0.1:3000' } } } } },
      { ...existing, TCP: { ...existing.TCP, 8443: { TCPForward: '127.0.0.1:3000' } } },
      taken,
      { ...taken, Web: { ...existing.Web, [addr]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9/other' } } } } },
      { ...taken, Web: { ...existing.Web, [addr]: { Handlers: { '/report': other['/report'] } } } },
      { ...taken, Web: { ...existing.Web, 'elsewhere.example.ts.net:8443': { Handlers: other } } },
    ]) {
      writeConfig(conflict);
      await assert.rejects(mobile.start(), { code: 'unavailable', message: /8443.*settings\.mobilePort/ });
      assert.deepEqual(readConfig(), conflict);
      assert.equal(mobile.status().enabled, false);
    }
    const funnel = { ...existing, AllowFunnel: { [addr]: true } };
    writeConfig(funnel);
    await assert.rejects(mobile.start(), /Funnel.*8443/);
    assert.deepEqual(readConfig(), funnel);

    const secret = readFileSync(path.join(home, 'mobile-secret'), 'utf8').trim();
    const withLegacy = (proxy) => ({ ...existing, Web: { [legacy]: { Handlers: { ...other, '/peek': { Proxy: proxy } } } } });
    writeConfig(withLegacy(`http://127.0.0.1:8765/${secret}/`));
    await mobile.start();
    assert.deepEqual(mobile.status(), { enabled: true, url: `https://${addr}/`, owner, error: null });
    assert.equal(mobile.itemUrl('abc'), `https://${addr}/i/abc`);
    assert.ok(JSON.stringify(readConfig().Web[legacy].Handlers) === JSON.stringify(other), 'only the old peek handler was removed');
    const backend = new URL(readConfig().Web[addr].Handlers['/'].Proxy);
    assert.ok(backend.pathname === `/${secret}`, 'root mount targets the installation secret');
    assert.equal(await rawGet(backend.origin, `${backend.pathname}/`, { Host: addr }), 200);
    assert.equal(await rawGet(backend.origin, `${backend.pathname}/api/session`, { Host: host }), 403);
    assert.equal(await rawGet(backend.origin, `${backend.pathname}/api/session`, { Host: `${host}:9443` }), 403);
    assert.equal(await rawGet(backend.origin, '/api/session', { Host: addr }), 404);
    const shared = readConfig();
    shared.Web[addr].Handlers['/report'] = other['/report'];
    writeConfig(shared);
    await assert.rejects(replacement.start(), /8443.*settings\.mobilePort/);
    assert.ok(JSON.stringify(readConfig()) === JSON.stringify(shared), 'even our own root cannot share an origin');
    delete shared.Web[addr].Handlers['/report'];
    writeConfig(shared);
    await replacement.start();
    await mobile.stop();
    assert.ok(readConfig().Web[addr]?.Handlers['/']?.Proxy, 'old instance does not remove its replacement');
    await replacement.stop();
    assert.deepEqual(readConfig(), existing);

    const foreign = withLegacy('http://127.0.0.1:8765/' + 'a'.repeat(64));
    writeConfig(foreign);
    mobile.store.settings.mobilePort = 9443;
    await mobile.start();
    assert.equal(mobile.status().url, `https://${host}:9443/`);
    await mobile.stop();
    assert.deepEqual(readConfig(), foreign, 'a foreign /peek on 443 was not migrated');
    mobile.store.settings.mobilePort = 443;
    await assert.rejects(mobile.start(), /443.*settings\.mobilePort/);
    assert.deepEqual(readConfig(), foreign);
    writeConfig({ TCP: {}, Web: {} });
    await mobile.start();
    assert.equal(mobile.status().url, `https://${host}/`);
    const extra = readConfig();
    extra.Web[legacy].Handlers['/report'] = other['/report'];
    writeConfig(extra);
    await mobile.stop();
    assert.deepEqual(readConfig().Web[legacy].Handlers, { '/report': other['/report'] });
    mobile.store.settings.mobilePort = 65536;
    await assert.rejects(mobile.start(), /settings\.mobilePort/);
    console.log('PASS fake Tailscale: dedicated origin, strict Host, port conflicts, Funnel, safe 443 migration, replacement and cleanup');
  } finally {
    await Promise.all([replacement.stop(), mobile.stop()]);
  }
}

async function testPhoneScreen(cdp) {
  // A real listener in this process lets us drop SSE and discard server-side watches while
  // keeping the phone on the same URL, as Tailscale would across an app restart.
  const dir = path.join(tmp, 'screen-home');
  mkdirSync(dir);
  const store = new Store(dir);
  const file = path.join(scene, 'phone.html');
  writeFileSync(file, '<p>first</p>');
  const session = { id: 'phone', name: 'Phone', label: 'CLI', kind: 'cli' };
  const { item } = store.upsert({ path: file, root: scene, session });
  const mobile = new Mobile({
    store, version: 'test', testOwner: owner,
    listState: () => ({ sessions: [{ ...session, itemIds: [item.id] }], items: { [item.id]: item } }),
  });
  store.on('change', () => mobile.stateChanged());
  store.on('note', (note) => mobile.noteAdded(note));
  const evaluate = async (expression) => {
    const result = await cdp.call('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const loaded = (rev) => evaluate(`document.querySelector('#progress')?.hidden &&
    document.querySelector('#stage iframe:not(.pending)')?.src.endsWith('?rev=${rev}')`);
  try {
    await mobile.start();
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.call('Page.navigate', { url: mobile.itemUrl(item.id) });
    await eventually(() => loaded(1), 'initial phone preview did not load');

    const [stream] = mobile.clients;
    const closed = once(stream, 'close', { signal: AbortSignal.timeout(5000) });
    stream.destroy();
    await closed;
    mobile.viewed.clear();
    await eventually(() => mobile.clients.size, 'phone did not reconnect to SSE');
    writeFileSync(file, '<p>second revision after reconnect</p>');
    await eventually(() => loaded(2), 'editing after SSE reconnect did not refresh the phone');

    // Keep r2 visible while r3 is on the server and its frame is still loading.
    await cdp.call('Fetch.enable', { patterns: [{ urlPattern: `*/v/${item.id}*` }] });
    writeFileSync(file, '<p>third</p>');
    await eventually(() => evaluate(`document.querySelector('#rev-txt').textContent === 'r3' &&
      !!document.querySelector('#stage iframe.pending')`), 'new preview did not start loading');
    await evaluate(`{
      const field = document.querySelector('#note');
      field.value = '  first note  ';
      field.dispatchEvent(new Event('input'));
      document.querySelector('#send').click();
      field.value = 'next draft';
      field.dispatchEvent(new Event('input'));
    }`);
    await eventually(() => store.notes.length && evaluate(`!document.querySelector('#send').disabled`), 'note did not finish sending or erased the new draft');
    assert.equal(store.notes[0].revision, 2, 'a note follows the frame still visible, not the newest state');
    assert.equal(store.notes[0].text, 'first note');
    assert.equal(await evaluate(`document.querySelector('#note').value`), 'next draft');
    await cdp.call('Fetch.disable');
    await eventually(() => loaded(3), 'third phone preview did not load');
    assert.equal(await evaluate(`document.querySelector('#note').value`), 'next draft');
    console.log('PASS Chrome phone: visible revision attribution, in-flight draft preservation and file refresh after SSE reconnect');
  } finally {
    await mobile.stop();
    store.flush();
  }
}

let appProc;
let chrome;
let ws;
let sseAbort;
let appLog = '';
async function launchElectron() {
  appProc = spawn(electron, ['.'], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  appProc.stdout.on('data', (d) => (appLog += d));
  appProc.stderr.on('data', (d) => (appLog += d));
  await once(appProc, 'spawn');
  await eventually(() => existsSync(path.join(home, 'endpoint')), 'Electron did not publish its IPC endpoint');
}

try {
  mkdirSync(home);
  mkdirSync(scene);
  writeFileSync(path.join(tmp, 'outside.txt'), 'outside the artifact directory');
  writeFileSync(path.join(scene, '.env'), 'private fixture');
  let symlink = false;
  try {
    symlinkSync(path.join(tmp, 'outside.txt'), path.join(scene, 'outside-link.txt'));
    symlink = true;
  } catch (e) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(e.code)) throw e;
    console.log('SKIP symlink fixture: Windows lacks symlink permission');
  }
  writeFileSync(path.join(scene, 'index.html'), `<!doctype html><meta charset="utf-8"><title>starting</title>
<script>
let blocked = 0;
addEventListener('securitypolicyviolation', e => {
  if (e.effectiveDirective === 'connect-src') document.documentElement.dataset.violations = String(++blocked);
});
const xhr = new Promise(resolve => {
  const request = new XMLHttpRequest();
  request.open('GET', '/api/session');
  request.onload = () => resolve('allowed');
  request.onerror = () => resolve('blocked');
  request.send();
});
const socket = new Promise(resolve => {
  const ws = new WebSocket('ws://' + location.host + '/socket');
  ws.onopen = () => resolve('allowed');
  ws.onerror = () => resolve('blocked');
});
const requests = ['/api/state', 'https://example.com'].map(url => fetch(url).then(() => 'allowed', () => 'blocked'));
Promise.all([...requests, xhr, socket]).then(result => { document.title = result.join(','); });
</script>`);
  const md = '# Report\n\nLiteral </script> stays text.\n';
  const csv = 'name,amount\nalpha,10\n';
  writeFileSync(path.join(scene, 'report.md'), md);
  writeFileSync(path.join(scene, 'table.csv'), csv);

  await launchElectron();
  assert.deepEqual(await command('mobile'), { enabled: false, url: null, owner: null, error: null });
  const status = await command('mobile', 'on');
  assert.equal(status.enabled, true);
  assert.equal(status.owner, owner);
  assert.equal(status.error, null);
  const base = new URL(status.url);
  assert.equal(base.hostname, '127.0.0.1');
  assert.equal(base.protocol, 'http:');
  assert.ok(/^\/[0-9a-f]{64}\/$/.test(base.pathname), 'bypass base has a secret path');
  if (process.platform !== 'win32') assert.equal(statSync(path.join(home, 'mobile-secret')).mode & 0o777, 0o600);
  console.log('PASS real CLI toggles isolated mobile listener, with owner and secret');

  const request = (route, options = {}) => fetch(new URL(route, base), { signal: AbortSignal.timeout(5000), ...options, headers: { ...headers, ...options.headers } });
  const get = async (route, options) => {
    const response = await request(route, options);
    assert.equal(response.status, 200, route);
    return response;
  };
  const state = async () => (await get('api/state')).json();
  assert.equal(await rawGet(base.origin, '/api/session'), 404);
  assert.equal(await rawGet(base.origin, '/wrong-secret/api/session'), 404);
  assert.equal((await fetch(new URL('api/session', base))).status, 403);
  assert.equal((await request('api/session', { headers: { 'Tailscale-User-Login': 'someone@example.com' } })).status, 403);
  assert.equal((await request('api/note', { method: 'POST' })).status, 403);
  assert.equal((await request('api/read', { method: 'POST' })).status, 403);
  assert.equal((await request('api/session', { headers: { 'Tailscale-Funnel-Request': '?1' } })).status, 403, 'funnel requests are refused');
  const sessionResponse = await get('api/session');
  assert.equal(sessionResponse.headers.get('content-type'), 'application/json');
  assert.equal(sessionResponse.headers.get('cache-control'), 'no-store');
  assert.equal(sessionResponse.headers.get('x-content-type-options'), 'nosniff');
  const session = await sessionResponse.json();
  assert.deepEqual(Object.keys(session).sort(), ['host', 'owner', 'token', 'version']);
  assert.equal(session.owner, owner);
  assert.ok(/^[0-9a-f]{64}$/.test(session.token), 'session has a write token');
  console.log('PASS secret, login and write token gate HTTP requests');

  sseAbort = new AbortController();
  const sse = await get('api/events', { signal: AbortSignal.any([sseAbort.signal, AbortSignal.timeout(20000)]) });
  assert.equal(sse.headers.get('content-type'), 'text/event-stream');
  const reader = sse.body.getReader();
  const next = stream(reader);
  const show = async (name, ...extra) => {
    const result = await command('show', path.join(scene, name), ...extra);
    const item = result.items[0];
    assert.ok(item.mobile_url === new URL(`i/${item.id}`, base).href, 'show returns the item deep link');
    return { ...item, cursor: result.cursor };
  };
  const html = await show('index.html');
  assert.equal(await next('state'), '');
  const initial = await state();
  assert.deepEqual(initial.order, [html.id]);
  assert.equal(initial.sessions[0].itemIds[0], html.id);
  assert.equal(initial.items[html.id].kind, 'html');
  assert.equal(initial.items[html.id].session, initial.sessions[0].id);
  assert.deepEqual(Object.keys(initial.items[html.id]).sort(), ['added', 'id', 'kind', 'path', 'pinned', 'revision', 'revisions', 'session', 'title', 'unread', 'updated', 'url', 'waiting']);
  assert.deepEqual(Object.keys(initial.items[html.id].revisions[0]).sort(), ['at', 'available', 'rev']);
  assert.deepEqual(initial.notes[html.id], []);
  const uiStatus = existsSync(path.join(appDir, 'mobile', 'index.html')) ? 200 : 404;
  assert.equal((await request('')).status, uiStatus);
  assert.equal((await request(`i/${html.id}`)).status, uiStatus);
  assert.equal((await request('ui/dev-server.mjs')).status, 404);
  if (uiStatus === 200) {
    const ui = await request('');
    assert.match(ui.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(ui.headers.get('cross-origin-opener-policy'), 'same-origin');
    await ui.arrayBuffer();
  }
  console.log('PASS SSE announces shown items and API state matches the desktop item shape');

  const post = (route, body, token = session.token) => request(route, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'X-Peek-Token': token },
  });
  assert.equal((await post('api/note', { id: html.id, text: 'ignored' }, 'invalid')).status, 403);
  assert.equal((await post('api/note', { id: html.id, text: 'X'.repeat(20001) })).status, 400);
  const waiter = command('notes', html.id, '--after', String(html.cursor), '--wait', '--timeout', '10');
  await eventually(async () => (await state()).items[html.id].waiting, 'peek notes never began waiting');
  const sent = await post('api/note', { id: html.id, text: '폰에서 남긴 메모', revision: 1 });
  assert.equal(sent.status, 200);
  const note = await sent.json();
  assert.deepEqual(JSON.parse(await next('note')), note);
  const received = await waiter;
  assert.equal(received.status, 'received');
  assert.deepEqual(received.notes, [note]);
  assert.deepEqual((await state()).notes[html.id], [note]);
  console.log('PASS a phone note reaches both the CLI waiter and the SSE subscriber');

  const itemView = await get(`v/${html.id}`);
  const policy = itemView.headers.get('content-security-policy');
  assert.match(policy, /(?:^|;)\s*sandbox\s/);
  assert.match(policy, /connect-src 'none'/);
  assert.doesNotMatch(policy, /allow-same-origin|allow-popups/);
  assert.doesNotMatch(policy, /script-src[^;]* https:(?:\s|;)/, 'scripts only from this server and listed CDNs');
  assert.ok(policy.includes(`worker-src ${base.origin} blob:;`), 'workers only from this server and blobs');
  assert.match(policy, /script-src [^;]*https:\/\/cdn\.jsdelivr\.net/);
  await itemView.arrayBuffer();
  const asset = `a/${html.id}/`;
  writeFileSync(path.join(scene, 'worker.js'), 'self.onmessage = () => self.postMessage(1);');
  const worker = await get(`${asset}worker.js`);
  assert.equal(worker.headers.get('content-security-policy'), policy, 'worker files carry the same network restrictions');
  assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8');
  await worker.arrayBuffer();
  for (const candidate of [`${asset}../outside.txt`, `${asset}%2e%2e/outside.txt`, `${asset}.env`, ...(symlink ? [`${asset}outside-link.txt`] : [])]) {
    assert.equal(await rawGet(base.origin, `${base.pathname}${candidate}`), 403, candidate);
  }
  assert.equal((await request('a/ffffffffffffffff/index.html')).status, 404);
  const range = await request(`${asset}index.html`, { headers: { Range: 'bytes=0-8' } });
  assert.equal(range.status, 206);
  assert.match(range.headers.get('content-range'), /^bytes 0-8\/\d+$/);
  assert.equal(range.headers.get('content-security-policy'), policy);
  assert.equal(await range.text(), '<!doctype');
  const privateFile = path.join(home, 'private-fixture.txt');
  writeFileSync(privateFile, 'peek state fixture');
  const privateItem = (await command('show', privateFile, '--session', 'fixture')).items[0];
  assert.equal((await request(`a/${privateItem.id}/private-fixture.txt`)).status, 403);
  assert.equal((await request(`v/${privateItem.id}?rev=1`)).status, 403);
  console.log('PASS traversal, hidden, protected and unlisted assets are blocked; sandbox and byte ranges are present');

  mkdirSync(path.join(scene, 'r1'));
  const nestedPath = path.join(scene, 'r1', 'index.html');
  writeFileSync(nestedPath, '<p>old</p>');
  const nested = await show('r1/index.html', '--root', scene);
  writeFileSync(nestedPath, '<p>new entry</p>');
  await show('r1/index.html', '--root', scene);
  const current = await get(`v/${nested.id}`);
  assert.ok(current.url.endsWith(`/a/${nested.id}/r1/index.html`));
  assert.equal(await current.text(), '<p>new entry</p>');
  const archived = await get(`v/${nested.id}?rev=1`);
  assert.ok(archived.url.endsWith(`/r/1/${nested.id}/r1/index.html`));
  assert.equal(archived.headers.get('content-security-policy'), policy);
  assert.equal(await archived.text(), '<p>old</p>');
  const relativeWorker = await get(new URL('../worker.js', archived.url));
  assert.equal(relativeWorker.headers.get('content-security-policy'), policy);
  assert.equal(await relativeWorker.text(), 'self.onmessage = () => self.postMessage(1);');
  assert.equal(await rawGet(base.origin, `${base.pathname}r/1/${nested.id}/%2e%2e/outside.txt`), 403);
  const onOld = await post('api/note', { id: nested.id, text: 'first version', revision: 1 });
  assert.equal(onOld.status, 200);
  assert.equal((await onOld.json()).revision, 1);
  assert.equal((await command('notes', nested.id)).notes[0].revision, 1);
  assert.equal((await post('api/note', { id: nested.id, text: 'not a revision', revision: 3 })).status, 400);
  console.log('PASS real r1 folder and old revisions have distinct paths; notes keep their explicit revision');

  const m = await show('report.md', '--focus');
  const c = await show('table.csv', '--focus');
  const getContent = async (id, rev) => {
    const response = await get(`v/${id}${rev ? `?rev=${rev}` : ''}`);
    const document = await response.text();
    assert.equal(response.headers.get('content-security-policy'), policy);
    assert.ok(document.includes('/v/_/viewer.js'), 'embedded page reuses viewer.js');
    return JSON.parse(/window\.__PEEK__ = (.+);<\/script>/.exec(document)[1]).content;
  };
  assert.deepEqual(await getContent(m.id), { text: md, cut: false, size: Buffer.byteLength(md) });
  assert.deepEqual(await getContent(c.id), { text: csv, cut: false, size: Buffer.byteLength(csv) });
  assert.equal((await get('v/_/viewer.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');

  // The markdown is not on the desktop any more, but the phone loaded its viewer above.
  // Drain prior state events with a new connection so the next one must be from this edit.
  await reader.cancel();
  const changedResponse = await get('api/events', { signal: AbortSignal.timeout(12000) });
  const changedReader = changedResponse.body.getReader();
  const changedEvent = stream(changedReader);
  const updated = '# Updated on phone\n';
  writeFileSync(path.join(scene, 'report.md'), updated);
  let changed;
  do {
    await changedEvent('state');
    changed = (await state()).items[m.id];
  } while (changed.revision === 1);
  assert.equal(changed.revision, 2);
  assert.equal((await getContent(m.id)).text, updated);
  assert.equal((await getContent(m.id, 1)).text, md);
  assert.equal(await (await get(`r/1/${m.id}/report.md`)).text(), md);
  assert.equal((await request(`v/${m.id}?rev=99`)).status, 404);
  await changedReader.cancel();
  console.log('PASS Markdown/CSV inline content and mobile-only file edits with kept revisions');

  const other = (await command('show', 'http://127.0.0.1:1', '--session', 'another session')).items[0];
  assert.equal((await state()).items[other.id].unread, true);
  assert.match(await (await get(`v/${other.id}`)).text(), /데스크톱에서만/);
  assert.equal((await post('api/read', { id: other.id })).status, 200);
  assert.equal((await state()).items[other.id].unread, false);
  console.log('PASS URL items stay desktop-only and authenticated reads clear unread');

  chrome = spawn(CHROME, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--headless=new', '--hide-scrollbars', '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore', detached: process.platform !== 'win32' });
  await once(chrome, 'spawn');
  const cdp = await chromeSession(chrome);
  ws = cdp.ws;
  await cdp.call('Network.enable');
  await cdp.call('Network.setExtraHTTPHeaders', { headers });
  const navigation = await cdp.call('Page.navigate', { url: new URL(`v/${html.id}`, base).href });
  assert.equal(navigation.errorText, undefined);
  const blocked = await eventually(async () => {
    const result = await cdp.call('Runtime.evaluate', {
      expression: '[document.title, document.documentElement.dataset.violations, self.origin]', returnByValue: true,
    });
    const actual = result.result?.value;
    return actual?.[1] === '4' && actual[0] !== 'starting' && actual;
  }, 'Chrome did not report all four CSP connect-src violations');
  assert.deepEqual(blocked, ['blocked,blocked,blocked,blocked', '4', 'null']);
  console.log('PASS Chrome runs artifact JS but blocks local and external fetch, XHR and WebSocket via CSP');

  assert.deepEqual(await command('mobile', 'off'), { enabled: false, url: null, owner: null, error: null });
  await assert.rejects(() => request('api/state'), /fetch failed/);
  const again = await command('mobile', 'on');
  assert.ok(new URL(again.url).pathname === base.pathname, 'the secret survives off/on');
  await stop(appProc);
  rmSync(path.join(home, 'endpoint'), { force: true });
  await launchElectron();
  const first = (await command('show', path.join(scene, 'table.csv'))).items[0];
  const restart = await command('mobile');
  assert.equal(restart.enabled, true);
  assert.ok(first.mobile_url === new URL(`i/${first.id}`, restart.url).href, 'first show waits for startup restore');
  assert.ok(new URL(restart.url).pathname === base.pathname, 'the secret survives app restart');
  const restartedSession = await (await fetch(new URL('api/session', restart.url), { headers, signal: AbortSignal.timeout(5000) })).json();
  assert.ok(restartedSession.token && restartedSession.token !== session.token, 'app restart rotates the write token');
  await command('mobile', 'off');
  console.log('PASS off closes HTTP; restart restores mobile, retains the secret and rotates the write token');
  await testPhoneScreen(cdp);
  await testServeOwnership();
} catch (e) {
  if (appLog) console.error(appLog.slice(-2000));
  throw e;
} finally {
  sseAbort?.abort();
  ws?.close();
  // Chrome's helpers outlive a killed browser and keep writing into the profile, so the whole group goes
  await Promise.all([stop(chrome, { group: true }), stop(appProc)]);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
