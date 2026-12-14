// UI behaviour tests for the narrow rail, flyout and stacked split, run against ui/dev-harness.html in headless Chrome with real CDP input events.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME ?? {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform] ?? 'google-chrome';
const H = new URL('../ui/dev-harness.html', import.meta.url).href;
const port = 9800 + Math.floor(Math.random() * 150);
const prof = mkdtempSync(join(tmpdir(), 'peek-chrome-'));
const proc = spawn(CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--headless=new', '--hide-scrollbars', '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let t;
for (let i = 0; i < 100 && !t; i++) {
  try { t = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page'); } catch {}
  if (!t) await sleep(100);
}
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let n = 0;
const waiters = new Map();
const problems = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') problems.push('exception: ' + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) problems.push('console.' + m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
  if (m.id && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); m.error ? w.reject(new Error(JSON.stringify(m.error))) : w.resolve(m.result); }
});
const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++n; waiters.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expr) => {
  const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + expr + '\n' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails));
  return r.result.value;
};
await call('Page.enable');
await call('Runtime.enable');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + JSON.stringify(detail)}`); };

async function load(hash, { w = 720, h = 1063, scheme = 'light', dsf = 1 } = {}) {
  await call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
  await call('Page.navigate', { url: 'about:blank' });
  await sleep(40);
  await call('Page.navigate', { url: `${H}${hash.startsWith('?') ? hash : '?still=1' + hash}` });
  for (let i = 0; i < 80; i++) { await sleep(60); if (await ev("document.documentElement.dataset.ready === '1'").catch(() => false)) break; }
  await ev('localStorage.clear()');
  await sleep(150);
}
async function reload(hash, opts) { await load(hash, opts); }
const resize = async (w, h) => { await call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(250); };
const center = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
async function mouse(x, y, { button = 'left', modifiers = 0 } = {}) {
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'left' ? 1 : 2, clickCount: 1, modifiers });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1, modifiers });
  await sleep(120);
}
async function click(sel, o) { const c = await center(sel); if (!c) throw new Error('no element ' + sel); await mouse(c[0], c[1], o); }
const KEYS = { ArrowDown: [40, 'ArrowDown'], ArrowUp: [38, 'ArrowUp'], Enter: [13, 'Enter'], Escape: [27, 'Escape'], j: [74, 'KeyJ'], k: [75, 'KeyK'], Tab: [9, 'Tab'] };
async function key(k, { shift = false, meta = false, ctrl = false } = {}) {
  const [vk, code] = KEYS[k];
  const modifiers = (shift ? 8 : 0) | (meta ? 4 : 0) | (ctrl ? 2 : 0);
  const text = k.length === 1 ? k : k === 'Enter' ? '\r' : undefined;
  await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, text, modifiers });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  await sleep(120);
}
const calls = (name) => ev(`window.__calls.filter((c) => c[0] === ${JSON.stringify(name)})`);
const lastCall = async (name) => (await calls(name)).at(-1);
const state = () => ev(`({ kind: ov.kind, fly: fly.key, cur: cursorId, narrow, nCalls: window.__calls.length, overlays: window.__calls.filter(c => c[0]==='overlay').map(c => c[1]) })`);

// ------------------------------------------------------------------ narrow rail
await load('#single&mix');
let s = await state();
check('narrow class at 720', s.narrow && (await ev("document.body.classList.contains('narrow')")));
check('rail has 6 avatars (pinned + 5 sessions)', (await ev("document.querySelectorAll('#rail-groups .rail-av').length")) === 6);
check('side is 44px wide', (await ev("document.getElementById('side').getBoundingClientRect().width")) === 44);
check('old list hidden in narrow', (await ev("getComputedStyle(document.getElementById('list')).display")) === 'none');
let b = (await lastCall('bounds'))[1];
check('preview bounds start after the rail', b.left.x === 44 && b.left.width === 676, b.left);
check('rail-lock is pressed (auto switch on)', (await ev("document.getElementById('rail-lock').getAttribute('aria-pressed')")) === 'true');
check('claude tip has the three lines', (await ev("document.querySelector('.rail-av[data-key=\"claude:c21\"]').title")).split('\n').length === 3, await ev("document.querySelector('.rail-av[data-key=\"claude:c21\"]').title"));
console.log('   tips:', JSON.stringify(await ev("[...document.querySelectorAll('.rail-av')].map(b => b.title)")));
check('ring on the omp avatar (open item i1 belongs to omp)', (await ev("document.querySelector('.rail-av.cur')?.dataset.key")) === 'omp:7f3a');
check('claude: unread + live dots', (await ev("[...document.querySelectorAll('.rail-av[data-key=\"claude:c21\"] .rd')].map(d => d.className).join(',')")) === 'rd rd-new,rd rd-live');
check('omp: waiting dot wins over live', (await ev("[...document.querySelectorAll('.rail-av[data-key=\"omp:7f3a\"] .rd')].map(d => d.className).join(',')")) === 'rd rd-wait');
check('hermes: waiting only', (await ev("[...document.querySelectorAll('.rail-av[data-key=\"custom:hermes\"] .rd')].map(d => d.className).join(',')")) === 'rd rd-wait');
check('codex: unread only', (await ev("[...document.querySelectorAll('.rail-av[data-key=\"codex:b9\"] .rd')].map(d => d.className).join(',')")) === 'rd rd-new');

// open / close / switch with the mouse
const before = (await calls('overlay')).length;
await click('.rail-av[data-key="claude:c21"]');
await sleep(150);
s = await state();
check('click avatar opens flyout', s.kind === 'flyout' && s.fly === 'claude:c21', s);
check('overlay(true) sent once', (await calls('overlay')).length === before + 1 && (await lastCall('overlay'))[1] === true);
check('flyout rows = claude items', (await ev("[...document.querySelectorAll('#fly .row')].map(r => r.dataset.id).join(',')")) === 'i4,i5,i15');
check('avatar marked open', (await ev("document.querySelector('.rail-av[data-key=\"claude:c21\"]').getAttribute('aria-expanded')")) === 'true');
check('flyout has focus', await ev("document.activeElement === document.getElementById('fly')"));
let r = await ev("(() => { const f = document.getElementById('fly').getBoundingClientRect(); return [f.x, f.y, f.width, f.height, innerHeight]; })()");
check('flyout geometry: right of rail, 280 wide, tall', r[0] === 50 && r[2] === 280 && r[3] > r[4] - 60, r);
check('rail still clickable (pointer-events)', (await ev("(() => { const b = document.querySelector('.rail-av[data-key=\"codex:b9\"]').getBoundingClientRect(); return document.elementFromPoint(b.x + 10, b.y + 10).closest('.rail-av')?.dataset.key; })()")) === 'codex:b9');
await click('.rail-av[data-key="codex:b9"]');
s = await state();
check('click another avatar switches in place (no new overlay call)', s.kind === 'flyout' && s.fly === 'codex:b9' && (await calls('overlay')).length === before + 1, s);
check('rail marks the new one open only', (await ev("[...document.querySelectorAll('.rail-av.open')].map(b => b.dataset.key).join()")) === 'codex:b9');
check('codex flyout shows ALL 7 rows (no 5-row fold)', (await ev("document.querySelectorAll('#fly .row').length")) === 7);
await click('.rail-av[data-key="codex:b9"]');
s = await state();
check('click the open avatar closes', s.kind === null && s.fly === null, s);
check('overlay(false) sent', (await lastCall('overlay'))[1] === false);
check('no avatar marked open after close', (await ev("document.querySelectorAll('.rail-av.open').length")) === 0);

// keyboard: j with nothing open opens the current session's list
await ev('window.__calls.length = 0');
await key('j');
s = await state();
check('j opens flyout of the session on screen (omp)', s.kind === 'flyout' && s.fly === 'omp:7f3a', s);
check('cursor stepped from open item i1 to i2', s.cur === 'i2', s);
await key('j');
check('j again -> i3', (await state()).cur === 'i3');
await key('j');
check('j at the end stays on the last row', (await state()).cur === 'i3');
await key('k');
check('k -> i2', (await state()).cur === 'i2');
await key('ArrowUp');
check('ArrowUp -> i1', (await state()).cur === 'i1');
await key('ArrowDown');
await key('Enter');
s = await state();
let sel = await lastCall('select');
check('Enter opens cursor row i2 and closes', s.kind === null && sel && sel[1] === 'i2', { s, sel });
check('overlay closed after Enter', (await lastCall('overlay'))[1] === false);
await key('j');
s = await state();
check('after i2 is open, j opens omp list again with cursor i3', s.kind === 'flyout' && s.cur === 'i3', s);
await key('Escape');
s = await state();
check('Esc closes', s.kind === null && s.cur === null, s);
await key('k');
s = await state();
check('k opens with cursor one up from the open item (i2 -> i1)', s.kind === 'flyout' && s.cur === 'i1', s);
await key('Escape');

// mouse on rows
await click('.rail-av[data-key="claude:c21"]');
await ev('window.__calls.length = 0');
await click('#fly .row[data-id="i5"]');
s = await state();
sel = await lastCall('select');
check('row click opens item and closes', s.kind === null && sel && sel[1] === 'i5', { s, sel });
await click('.rail-av[data-key="claude:c21"]');
await ev('window.__calls.length = 0');
await click('#fly .row[data-id="i4"]', { modifiers: 8 });
let sp = await lastCall('split');
check('shift+click row -> other pane (split on with that id)', sp && sp[1] === true && sp[2] === 'i4', sp);
check('flyout closed after shift+click', (await state()).kind === null);
// the harness turned split on; turn it off again for the rest
await ev("window.__S.view.split = false; window.__S.view.right = null; window.__push()");
await sleep(100);
await click('.rail-av[data-key="claude:c21"]');
await ev('window.__calls.length = 0');
await click('#fly .row[data-id="i4"]', { button: 'right' });
let cm = await lastCall('context-menu');
check('right-click row -> context-menu item', cm && cm[1].kind === 'item' && cm[1].id === 'i4', cm);
check('flyout stays open after right-click', (await state()).kind === 'flyout');
await click('#fly .fly-head', { button: 'right' });
cm = await lastCall('context-menu');
check('right-click head -> context-menu session', cm && cm[1].kind === 'session' && cm[1].id === 'claude:c21', cm);
await click('.rail-av[data-key="codex:b9"]', { button: 'right' });
cm = await lastCall('context-menu');
check('right-click rail avatar -> context-menu session (codex)', cm && cm[1].kind === 'session' && cm[1].id === 'codex:b9', cm);
await ev('window.__calls.length = 0');
{ const c = await center('#fly .row[data-id="i4"]'); await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c[0], y: c[1] }); await sleep(80); }
await click('#fly .row[data-id="i4"] [data-act="pin"]');
check('pin tool button on a row works and keeps flyout open', (await lastCall('pin'))?.[1] === 'i4' && (await state()).kind === 'flyout', await state());
// Shift+Enter opens in the other pane; keys keep working after a rail click moved the focus
await ev('window.__calls.length = 0');
await ev("window.__S.view.split = false; window.__S.view.right = null; window.__push()");
await sleep(100);
await click('.rail-av[data-key="codex:b9"]');
console.log('   active element after in-place switch:', await ev("document.activeElement?.tagName + '.' + document.activeElement?.className"));
await key('j');
check('j works with focus on the rail button', (await state()).cur !== null, await state());
await key('Enter', { shift: true });
sp = await lastCall('split');
check('Shift+Enter -> other pane', sp && sp[1] === true && (await state()).kind === null, sp);
await ev("window.__S.view.split = false; window.__S.view.right = null; window.__push()");
await sleep(100);
await click('.rail-av[data-key="claude:c21"]');
// outside click
await mouse(600, 600);
check('click outside (scrim) closes', (await state()).kind === null);
await click('.rail-av[data-key="claude:c21"]');
await ev('window.__calls.length = 0');
await click('#btn-split');
check('top-bar click while open only closes (does not toggle split)', (await state()).kind === null && (await calls('split')).length === 0, await state());

// palette from flyout
await click('.rail-av[data-key="claude:c21"]');
await click('#rail-search');
s = await state();
check('rail search button while flyout open -> palette', s.kind === 'palette', s);
await key('Escape');
await click('.rail-av[data-key="claude:c21"]');
await ev("window.__emit('command', { name: 'palette' })");
await sleep(150);
check('⌘K command while flyout open -> palette', (await state()).kind === 'palette');
await key('Escape');
await ev("window.__emit('command', { name: 'find' })");
await sleep(150);
check('⌘F (find) in narrow -> palette', (await state()).kind === 'palette');
await key('Escape');

// pinned group
await click('.rail-av[data-key="__pinned"]');
check('pinned avatar opens pinned list', (await ev("document.querySelector('#fly .g-name')?.textContent")) === '고정' && (await ev("document.querySelectorAll('#fly .row').length")) === 2);
check('pinned rows carry the session avatar', (await ev("document.querySelectorAll('#fly .row .av').length")) === 2);
await click('.rail-av[data-key="__pinned"]', { button: 'right' });
await key('Escape');
await ev('window.__calls.length = 0');
await click('.rail-av[data-key="__pinned"]', { button: 'right' });
check('right-click pinned avatar does nothing', (await calls('context-menu')).length === 0);

// rail foot buttons
await ev('window.__calls.length = 0');
await click('#rail-open');
check('rail-open -> open-dialog', (await calls('open-dialog')).length === 1);
await click('#rail-lock');
check('rail-lock -> toggle-lock', (await calls('toggle-lock')).length === 1);
await sleep(100);
check('rail-lock aria-pressed false after toggle (auto switch off)', (await ev("document.getElementById('rail-lock').getAttribute('aria-pressed')")) === 'false' && (await ev("document.getElementById('rail-lock').title")).includes('꺼짐'), await ev("document.getElementById('rail-lock').title"));
await click('#rail-top');
await sleep(100);
check('rail-top toggles and shows pressed', (await ev("document.getElementById('rail-top').getAttribute('aria-pressed')")) === 'true');
await ev("window.__S.setup = { cli: { ok: false, message: 'PATH에 추가해야 합니다' }, skill: { ok: true } }; window.__push()");
await sleep(100);
check('setup message surfaces as a rail button', (await ev("!document.getElementById('rail-setup').hidden && document.getElementById('rail-setup').title.includes('PATH')")));
await ev('window.__calls.length = 0');
await click('#rail-setup');
check('rail-setup -> setup', (await calls('setup')).length === 1);
await ev("window.__S.setup = { skill: { ok: true, kept: true, message: '수정된 SKILL.md는 덮어쓰지 않았습니다' } }; window.__push()");
await sleep(100);
check('kept skill is explained, not reported as an install failure', await ev("!document.getElementById('rail-setup').hidden && document.getElementById('rail-setup').title.startsWith('수정된 SKILL.md는 덮어쓰지 않았습니다')"));

// sidebar toggle in narrow remembers separately from wide
await click('#btn-side');
check('btn-side hides the rail in narrow', await ev("document.body.classList.contains('side-off')"));
let saved = await ev("JSON.parse(localStorage.getItem('peek.ui.v1'))");
check('saved rail=false, side untouched', saved.rail === false && saved.side === true, saved);
b = (await lastCall('bounds'))[1];
check('bounds widen to the full window with the rail hidden', b.left.x === 0 && b.left.width === 720, b.left);
await key('j');
s = await state();
check('j with the rail hidden still opens the flyout', s.kind === 'flyout', s);
r = await ev("(() => { const f = document.getElementById('fly').getBoundingClientRect(); const sc = document.getElementById('ov-scrim').getBoundingClientRect(); return [f.x, sc.x]; })()");
check('rail hidden: flyout at 6px, scrim from 0', r[0] === 6 && r[1] === 0, r);
await key('Escape');
await resize(1200, 900);
check('wide: sidebar open (ui.side still true)', !(await ev("document.body.classList.contains('side-off')")) && !(await ev("document.body.classList.contains('narrow')")));
check('wide: list rendered', (await ev("document.querySelectorAll('#list .row').length")) > 5);
b = (await lastCall('bounds'))[1];
check('wide bounds start at 260', b.left.x === 260, b.left);
await resize(720, 1063);
check('back to narrow: rail still hidden (remembered)', await ev("document.body.classList.contains('side-off') && document.body.classList.contains('narrow')"));
await click('#btn-side');
check('rail shown again', !(await ev("document.body.classList.contains('side-off')")));

// resize across the threshold closes the flyout
await click('.rail-av[data-key="claude:c21"]');
await resize(1100, 900);
s = await state();
check('resize to wide closes flyout', s.kind === null && s.fly === null && !s.narrow, s);
await resize(999, 900);
check('999 is narrow', (await state()).narrow);
await resize(1000, 900);
check('1000 is wide', !(await state()).narrow);

// ------------------------------------------------------------------ stacked split + bounds follow layout
await load('#split&mix', { w: 720, h: 1063 });
check('split in portrait: panes stacked', (await ev("getComputedStyle(document.getElementById('panes')).flexDirection")) === 'column');
check('swap button says 위아래 바꾸기', (await ev("document.getElementById('btn-swap').title")) === '위아래 바꾸기' && (await ev("document.getElementById('btn-swap').getAttribute('aria-label')")) === '위아래 바꾸기');
check('split button uses the stacked icon', (await ev("document.getElementById('btn-split').innerHTML")).includes('M2 8h12'));
b = (await lastCall('bounds'))[1];
check('bounds: right pane is below the left', b.right && b.right.y >= b.left.y + b.left.height, b);
let dom = await ev("(() => { const q = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; }; return [q('body-left'), q('body-right')]; })()");
check('bounds match the DOM rects', JSON.stringify([b.left.x, b.left.y, b.left.width, b.left.height]) === JSON.stringify(dom[0]) && JSON.stringify([b.right.x, b.right.y, b.right.width, b.right.height]) === JSON.stringify(dom[1]), { b, dom });
// flip to landscape at the same width: height < width
await resize(720, 600);
check('landscape: panes side by side again', (await ev("getComputedStyle(document.getElementById('panes')).flexDirection")) === 'row');
check('landscape: swap says 좌우 바꾸기', (await ev("document.getElementById('btn-swap').title")) === '좌우 바꾸기');
b = (await lastCall('bounds'))[1];
check('landscape: right pane right of the left', b.right && b.right.x >= b.left.x + b.left.width, b);
dom = await ev("(() => { const q = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; }; return [q('body-left'), q('body-right')]; })()");
check('landscape: bounds match the DOM rects', JSON.stringify([b.right.x, b.right.y, b.right.width, b.right.height]) === JSON.stringify(dom[1]), { b, dom });
await resize(720, 1063);
b = (await lastCall('bounds'))[1];
check('portrait again: bounds restacked', b.right.y >= b.left.y + b.left.height, b);
check('pane head words are 위/아래', (await ev("[...document.querySelectorAll('.ph-empty')].map(e => e.textContent).join()")) === '' );
await ev("window.__S.view.right = null; window.__push()");
await sleep(100);
check('empty right pane says 아래 칸', (await ev("document.querySelector('#pane-right .ph-empty')?.textContent")) === '아래 칸 · 비어 있음', await ev("document.querySelector('#pane-right .pane-head')?.textContent"));
await resize(720, 600);
check('landscape empty pane says 오른쪽 칸', (await ev("document.querySelector('#pane-right .ph-empty')?.textContent")) === '오른쪽 칸 · 비어 있음');
// wide window, portrait shape
await resize(1100, 1300);
check('wide + portrait: stacked, sidebar 260', (await ev("getComputedStyle(document.getElementById('panes')).flexDirection")) === 'column' && (await ev("document.getElementById('side').getBoundingClientRect().width")) === 260);

// group disappearing while the flyout is open closes it; state pushes keep cursor and scroll
await load('#single&mix');
await click('.rail-av[data-key="codex:b9"]');
await key('j'); await key('j');
let before2 = await state();
await ev("window.__S.items.i12.unread = true; window.__push()");
await sleep(150);
let after2 = await state();
check('state push keeps the flyout and its cursor', after2.kind === 'flyout' && after2.cur === before2.cur, { before2, after2 });
await ev("(() => { const S = window.__S; for (const id of [...S.sessions[2].itemIds]) delete S.items[id]; S.sessions[2].itemIds = []; window.__push(); })()");
await sleep(200);
s = await state();
check('flyout closes when its session has no items left', s.kind === null && s.fly === null && (await ev("document.querySelector('.rail-av[data-key=\"codex:b9\"]')")) === null, s);
check('overlay(false) sent when it closed itself', (await lastCall('overlay'))[1] === false);
await ev("window.__S.items.i4.unread = true; document.getElementById('btn-side').click()");
await sleep(150);
check('btn-side carries the unread dot when the rail is hidden', await ev("document.getElementById('btn-side').classList.contains('has-dot')"));

check('no console errors or exceptions during the run', problems.length === 0, problems);
console.log(`\n${pass} passed, ${fail} failed`);
ws.close();
proc.kill();
process.exit(fail ? 1 : 0);
