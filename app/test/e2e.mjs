// End-to-end test of the real app: starts Electron with a throwaway PEEK_HOME, drives it through the
// built `peek` CLI, and checks rendering, the preview sandbox, notes and screenshots.
// Needs: `npm run cli` (the CLI for this platform) and `npm run vendor`. Run: node test/e2e.mjs
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installSkill } from '../src/setup.js';

const appDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const electron = createRequire(import.meta.url)('electron');
const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
const cli = path.join(appDir, 'resources', 'bin', `${process.platform}-${arch}`, process.platform === 'win32' ? 'peek.exe' : 'peek');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ONLINE = process.env.PEEK_E2E_OFFLINE !== '1';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
};

// ---------- fixture ----------
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'peek-e2e-')));
const home = path.join(tmp, 'home');
const site = path.join(tmp, 'site');
fs.mkdirSync(home);
const stateFile = path.join(home, 'state.json');
const initialState = JSON.stringify({ schema: 2, future: { field: 9 }, settings: { notifiedVersion: '999.0.0' } });
fs.writeFileSync(stateFile, initialState);
fs.mkdirSync(path.join(site, 'assets'), { recursive: true });
fs.mkdirSync(path.join(site, 'sub'));
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside secret');
fs.writeFileSync(path.join(site, '.env'), 'SECRET=hunter2');
fs.writeFileSync(path.join(site, 'assets', 'style.css'), 'body{font-family:system-ui;margin:24px}');
const links = [];
for (const [from, to] of [['link.txt', path.join(tmp, 'outside.txt')], ['innocent.txt', '.env'], [path.join('sub', 'index.html'), path.join(tmp, 'outside.txt')]]) {
  try {
    fs.symlinkSync(to, path.join(site, from));
    links.push(from);
  } catch (e) {
    console.log(`SKIP  symlink ${from}: ${e.code}`); // Windows without symlink rights
  }
}

// A private service, a second origin it must not reach by redirect, and the local Releases fixture.
let redirectHits = 0;
const target = http.createServer((_req, res) => { redirectHits++; res.end('private'); }).listen(0, '127.0.0.1');
await new Promise((r) => target.once('listening', r));
const updateRequests = [];
const server = http.createServer((req, res) => {
  if (req.url === '/redirect') {
    res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/` });
    return res.end();
  }
  if (req.url === '/latest') {
    updateRequests.push({ agent: req.headers['user-agent'], auth: Boolean(req.headers.authorization) });
    return res.end(JSON.stringify({ tag_name: 'v999.0.0', draft: false, prerelease: false }));
  }
  res.end('local service');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = server.address().port;

const probes = [
  ['JS runs', null, true],
  ['relative asset', 'assets/style.css', true],
  ['dotfile .env', '.env', false],
  ['parent traversal', '../outside.txt', false],
  ['encoded traversal', '%2e%2e/outside.txt', false],
  ['localhost', `http://127.0.0.1:${port}/`, false],
  ['localhost name', `http://localhost:${port}/`, false],
  ['ipv6 loopback', `http://[::1]:${port}/`, false],
  ['mapped v4', `http://[::ffff:127.0.0.1]:${port}/`, false],
  ['decimal ip', `http://2130706433:${port}/`, false],
  ['private ip', 'http://192.168.0.1/', false],
  ['metadata', 'http://169.254.169.254/latest/meta-data/', false],
  ['file url', process.platform === 'win32' ? 'file:///C:/Windows/win.ini' : 'file:///etc/hosts', false],
  ...(links.includes('link.txt') ? [['symlink outside root', 'link.txt', false]] : []),
  ...(links.includes('innocent.txt') ? [['symlink to .env', 'innocent.txt', false]] : []),
  ...(links.length === 3 ? [['dir index symlink outside', 'sub/', false]] : []),
  ...(ONLINE ? [['internet', 'https://cdn.jsdelivr.net/npm/chart.js@4.4.4/package.json', true], ['dns name to 127.0.0.1', `http://127.0.0.1.nip.io:${port}/`, false]] : []),
];
fs.writeFileSync(path.join(site, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>peek e2e</title>
<link rel="stylesheet" href="assets/style.css"></head><body><h1>peek e2e</h1><ul id="r"></ul><script>
const r = document.getElementById('r');
const add = (name, ok, info) => { const li = document.createElement('li'); li.dataset.name = name; li.dataset.ok = ok; li.textContent = name + ': ' + info; r.append(li); };
const probe = async (name, url, expectOk) => {
  if (!url) return add(name, true, 'yes');
  try { const res = await fetch(url); add(name, expectOk === res.ok, 'status ' + res.status); }
  catch (e) { add(name, !expectOk, 'blocked (' + e.message + ')'); }
};
${JSON.stringify(probes)}.forEach(([n, u, ok]) => probe(n, u, ok));
console.error('deliberate console error');
</script></body></html>`);
fs.writeFileSync(path.join(tmp, 'report.md'), '# Report\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n');
fs.writeFileSync(path.join(tmp, 'data.csv'), 'name,value\nalpha,1\nbeta,2\n');
fs.writeFileSync(path.join(tmp, 'app.log'), Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n'));
// 2x2 red PNG
fs.writeFileSync(path.join(tmp, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==', 'base64'));

// ---------- app ----------
const env = { ...process.env, PEEK_HOME: home, PEEK_WRITE_APP_PATH: '1', PEEK_UPDATE_URL: `http://127.0.0.1:${port}/latest` };
for (const k of ['OMPCODE', 'PI_SESSION_ID', 'PI_SESSION_FILE', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_HOME', 'HC_TERMINAL_ID', 'PEEK_AGENT', 'PEEK_SESSION']) delete env[k];
const cdpPort = 9400 + Math.floor(Math.random() * 400);
const appProc = spawn(electron, ['.', `--remote-debugging-port=${cdpPort}`], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
let appLog = '';
appProc.stdout.on('data', (d) => (appLog += d));
appProc.stderr.on('data', (d) => (appLog += d));

const peek = async (args, timeout = 60000) => {
  try {
    const { stdout } = await promisify(execFile)(cli, args, { env, timeout, cwd: tmp });
    return { code: 0, out: stdout.trim() ? JSON.parse(stdout) : null };
  } catch (e) {
    let out = null;
    try { out = JSON.parse(e.stdout); } catch {}
    return { code: e.code, out, err: e.stderr };
  }
};

async function cdp(match) {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      const t = list.find((x) => match(x.url));
      if (t) {
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
        let n = 0;
        const eval_ = (expression) => new Promise((resolve) => {
          const id = ++n;
          const on = (e) => {
            const m = JSON.parse(e.data);
            if (m.id !== id) return;
            ws.removeEventListener('message', on);
            resolve(m.result?.result?.value);
          };
          ws.addEventListener('message', on);
          ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
        });
        return { eval: eval_, close: () => ws.close() };
      }
    } catch {}
    await sleep(150);
  }
  throw new Error('no CDP target');
}

try {
  let up = null;
  for (let i = 0; i < 100 && !up; i++) {
    const r = await peek(['ping', '--json'], 5000);
    if (r.code === 0) up = r.out;
    else await sleep(300);
  }
  check('app starts and answers ping', Boolean(up?.version), appLog.slice(-800));
  if (!up) throw new Error('app did not start');
  check('keeps an exact backup before reading a newer state', fs.readFileSync(`${stateFile}.bak-newer`, 'utf8') === initialState);

  const skillHome = path.join(tmp, 'skill-home');
  const src = path.join(tmp, 'bundled.md');
  const dest = path.join(skillHome, '.agents', 'skills', 'peek', 'SKILL.md');
  fs.mkdirSync(skillHome);
  fs.writeFileSync(src, 'original');
  const settings = {};
  installSkill(src, settings, skillHome);
  fs.writeFileSync(src, 'upgrade');
  installSkill(src, settings, skillHome);
  check('an unmodified skill receives the upgrade', fs.readFileSync(dest, 'utf8') === 'upgrade');
  fs.writeFileSync(dest, 'custom');
  fs.writeFileSync(src, 'next upgrade');
  const custom = installSkill(src, settings, skillHome);
  check('a customized skill is kept', custom.ok && custom.kept && fs.readFileSync(dest, 'utf8') === 'custom');
  // 0.4.0 recorded no hash; the SKILL.md it shipped is still peek's to replace.
  fs.copyFileSync(path.join(appDir, 'test', 'fixtures', 'skill-0.4.0.md'), dest);
  const fresh = {};
  const upgraded = installSkill(src, fresh, skillHome);
  check('the skill installed by 0.4.0 receives the upgrade', !upgraded.kept && fs.readFileSync(dest, 'utf8') === 'next upgrade');
  if (links.length) {
    fs.unlinkSync(dest);
    const other = path.join(tmp, 'elsewhere.md');
    fs.writeFileSync(other, 'upgrade');
    fs.symlinkSync(other, dest);
    const linked = installSkill(src, settings, skillHome);
    check('a symlink is kept even when its target matches the previous skill', linked.kept && fs.lstatSync(dest).isSymbolicLink() && fs.readFileSync(other, 'utf8') === 'upgrade');
  }

  const kinds = [['report.md', 'markdown'], ['data.csv', 'csv'], ['app.log', 'text'], ['dot.png', 'image']];
  for (const [file, kind] of kinds) {
    const r = await peek(['show', file, '--wait', '--focus', '--json']);
    const it = r.out?.items?.[0];
    check(`shows ${kind} (${file})`, r.code === 0 && it?.kind === kind && it?.status === 'rendered' && it?.shown, r.out ?? r.err);
  }

  // a second item right after the first cancels the first one's load; the second must still report rendered
  await peek(['show', 'dot.png', '--focus', '--json']);
  const quick = await peek(['show', 'report.md', '--wait', '--focus', '--json']);
  check('back-to-back show still reports rendered', quick.out?.items?.[0]?.status === 'rendered' && !(quick.out.items[0].errors ?? []).length, quick.out ?? quick.err);

  const html = await peek(['show', path.join(site, 'index.html'), '--wait', '--focus', '--json']);
  const hi = html.out?.items?.[0];
  check('HTML renders and reports console errors', hi?.status === 'rendered' && (hi.errors ?? []).some((e) => e.includes('deliberate console error')), html.out ?? html.err);

  const page = await cdp((u) => u.startsWith('peek-artifact://'));
  let rows = [];
  for (let i = 0; i < 60 && rows.length < probes.length; i++) {
    rows = (await page.eval("[...document.querySelectorAll('#r li')].map((l) => [l.dataset.name, l.dataset.ok === 'true', l.textContent])")) ?? [];
    if (rows.length < probes.length) await sleep(250);
  }
  page.close();
  check('every sandbox probe finished', rows.length === probes.length, `${rows.length}/${probes.length}`);
  for (const [name, ok, text] of rows) check(`sandbox: ${name}`, ok, text);

  const ui = await cdp((u) => u.startsWith('file:') && u.includes('index.html'));
  const id = hi.id;
  const before = await peek(['notes', id, '--json']);
  const waiter = peek(['notes', id, '--after', String(before.out?.cursor ?? 0), '--wait', '--timeout', '20', '--json']);
  await sleep(500);
  await ui.eval(`peek.invoke('note', ${JSON.stringify(id)}, 'make the title bigger').then(() => 1)`);
  const got = await waiter;
  check('a note written in the window reaches peek notes --wait', got.out?.status === 'received' && got.out.notes?.[0]?.text === 'make the title bigger', got.out ?? got.err);
  ui.close();

  const shotPath = path.join(tmp, 'shot.png');
  const shot = await peek(['shot', '-o', shotPath, '--json']);
  check('peek shot writes a PNG', shot.code === 0 && shot.out?.width > 0 && fs.statSync(shotPath).size > 1000, shot.out ?? shot.err);

  // the file on screen is watched: changing it reloads the pane and records a revision
  await peek(['show', 'data.csv', '--wait', '--focus', '--json']);
  fs.writeFileSync(path.join(tmp, 'data.csv'), 'name,value\nalpha,1\nbeta,2\ngamma,3\n');
  const ui2 = await cdp((u) => u.startsWith('file:') && u.includes('index.html'));
  let rev = null;
  for (let i = 0; i < 30 && rev !== 2; i++) {
    await sleep(200);
    rev = await ui2.eval("peek.invoke('state').then((s) => Object.values(s.items).find((i) => i.title === 'data.csv')?.revision)");
  }
  check('a changed file on screen gets a new revision', rev === 2, { rev });

  if (links.length) {
    // Keep r1 on screen so a watcher refresh cannot race the probes. Reselecting also forces
    // a synchronous addRevision, even if the OS hasn't delivered the filesystem event yet.
    const file = path.join(site, 'swap.html');
    fs.writeFileSync(file, '<p>first</p>');
    const first = await peek(['show', file, '--focus', '--wait', '--json']);
    const item = first.out.items[0].id;
    fs.writeFileSync(file, '<p>second version</p>');
    await peek(['show', file, '--focus', '--wait', '--json']);
    await ui2.eval(`peek.invoke('open-rev', '${item}', 1)`);
    const old = await cdp((u) => u.startsWith(`peek-artifact://${item}/swap.html?rev=1`));
    check('a valid historical revision renders', await old.eval("document.body.innerText.trim() === 'first'"));
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(tmp, 'outside.txt'), file);
    const responses = await old.eval("Promise.all(['swap.html','swap.html?rev=1'].map(async path => (await fetch(path)).status))");
    old.close();
    check('an outside symlink blocks live and historical responses', responses?.[0] === 403 && responses?.[1] === 403, responses);
    await ui2.eval(`peek.invoke('select', '${item}')`);
    const revision = await ui2.eval(`peek.invoke('state').then(s => s.items['${item}'].revision)`);
    const copies = path.join(home, 'revisions', item);
    const texts = fs.readdirSync(copies).map((name) => fs.readFileSync(path.join(copies, name), 'utf8'));
    check('an entry swapped for an outside symlink is never archived', revision === 2 && texts.length === 2 && !texts.includes('outside secret'), { revision });

    // Opening a link by name is an explicit choice: it shows its target, as in 0.4.
    const doc = path.join(tmp, 'shared-notes.md');
    fs.writeFileSync(doc, '# shared notes\n');
    const named = path.join(site, 'notes-link.md');
    fs.symlinkSync(doc, named);
    const shown = await peek(['show', named, '--focus', '--wait', '--json']);
    const entry = shown.out?.items?.[0];
    const linkedPage = await cdp((u) => u.startsWith(`peek-artifact://${entry?.id}/`));
    check('a link opened by name shows its target outside the folder',
      entry?.status === 'rendered' && !entry.errors?.length && await linkedPage.eval("document.body.innerText.includes('shared notes')"), entry);
    linkedPage.close();
  }
  ui2.close();

  const local = `http://127.0.0.1:${port}/`;
  await peek(['show', local, '--focus', '--wait', '--json']);
  const localPage = await cdp((u) => u === local);
  check('an explicitly opened local origin cannot redirect to another private service',
    await localPage.eval("fetch('/redirect').then(() => false, () => true)") && redirectHits === 0);
  localPage.close();

  // dock: without a window to dock beside, peek takes the screen edge; on Windows, a real window is narrowed
  const edge = await peek(['dock', '--app', 'NoSuchAppPeekE2E', '--json']);
  check('dock without a target takes the screen edge', edge.out?.docked === true && edge.out?.target === false, edge.out ?? edge.err);
  await peek(['dock', '--off', '--json']);
  if (process.platform === 'win32') {
    const np = spawn('notepad.exe', [], { stdio: 'ignore' });
    await sleep(2500);
    const d = await peek(['dock', '--app', 'notepad', '--json']);
    check('windows: dock narrows the other window', d.out?.docked === true && d.out?.target === true && d.out?.resized === true, d.out ?? d.err);
    const off = await peek(['dock', '--off', '--json']);
    check('windows: undock gives its size back', off.out?.restored === true, off.out ?? off.err);
    np.kill();
  }

  // an omp session is listed under the title omp keeps for it, and the title follows a rename
  const titleFile = path.join(tmp, 'omp-session.jsonl');
  const ompEnv = { ...env, OMPCODE: '1', PI_SESSION_ID: 'e2e-title', PI_SESSION_FILE: titleFile };
  fs.writeFileSync(path.join(tmp, 'titled.md'), '# titled\n');
  const titleOf = async (title) => {
    fs.writeFileSync(titleFile, JSON.stringify({ type: 'title', v: 1, title }) + '\n' + JSON.stringify({ type: 'session', id: 'e2e-title' }) + '\n');
    await promisify(execFile)(cli, ['show', 'titled.md', '--json'], { env: ompEnv, cwd: tmp });
    const listed = JSON.parse((await promisify(execFile)(cli, ['list', '--json'], { env: ompEnv, cwd: tmp })).stdout);
    return listed.items.find((i) => i.title === 'titled.md')?.sessionTitle;
  };
  const first = await titleOf('🧪 E2E: Check session titles');
  const renamed = await titleOf('🧪 E2E: Renamed while working');
  check('omp session title shows in the list and follows a rename', first === '🧪 E2E: Check session titles' && renamed === '🧪 E2E: Renamed while working', { first, renamed });
  const ui3 = await cdp((u) => u.startsWith('file:') && u.includes('index.html'));
  const head = await ui3.eval("peek.invoke('state').then((s) => s.sessions.find((x) => x.id === 'omp:e2e-title')?.title)");
  ui3.close();
  check('the window gets the title for the group header', head === '🧪 E2E: Renamed while working', head);

  const missing = await peek(['show', path.join(tmp, 'nope.md'), '--json']);
  check('missing file exits 4', missing.code === 4, missing);

  let saved;
  for (let i = 0; i < 60; i++) {
    saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (saved.settings.updateTag) break;
    await sleep(200);
  }
  check('writes schema 1 and remembers the newer stable release', saved.schema === 1 && saved.settings.updateTag === 'v999.0.0' && saved.settings.lastUpdateCheck > 0);
  check('one unauthenticated startup release check with the app version', updateRequests.length === 1 && !updateRequests[0].auth && updateRequests[0].agent === `peek/${up.version}`, updateRequests);
} catch (e) {
  check('run', false, String(e?.stack ?? e));
} finally {
  appProc.kill();
  server.close();
  target.close();
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
