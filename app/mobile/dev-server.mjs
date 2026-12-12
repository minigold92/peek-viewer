#!/usr/bin/env node
// A pretend peek mobile server for working on this UI without the Mac app or Tailscale.
//
//   node app/mobile/dev-server.mjs [--port 7460] [--host 127.0.0.1] [--secret <64 hex>] [--no-prefix]
//
// It answers the routes of DESIGN.md 8.3 with the response shapes and security headers of app/src/mobile.js, over made-up
// sessions and files. By default everything lives under /<secret>/ like the real server (and like its test mode); with
// --no-prefix it is served at the root, which is what a phone sees through `tailscale serve` (Tailscale adds the secret
// itself). Only node: modules are used, plus the desktop's viewer page template so Markdown/CSV look as on the phone.
// Not shipped: electron-builder leaves this file out and the real server answers 404 for it.
//
// Dev-only controls (GET or POST, under the same prefix; the real server has none of them):
//   /__dev/log                          what the phone sent (notes, reads) and what was changed from here, as JSON
//   /__dev/bump?id=<id>                 the agent rewrote the file: new revision, unread, SSE "state"
//   /__dev/new?kind=md|html|csv|png|pdf|url&session=omp|claude|codex     a new item arrives
//   /__dev/pin?id=<id>                  toggle the pin
//   /__dev/offline?mode=drop|502        API and artifact requests fail (the UI files still load); /__dev/online undoes it
//   /__dev/rotate-token                 the app "restarted": POSTs with the old token get 403 until the UI asks again
//   /__dev/reset                        fresh data, times counted from now

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { viewerAsset, viewerPage } from '../src/artifact.js';
import { mimeOf } from '../src/kinds.js';

// ---------- options ----------

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const PORT = Number(opt('port', process.env.PORT ?? 7460));
const HOST = opt('host', '127.0.0.1');
const SECRET = opt('secret', crypto.createHash('sha256').update('peek-mobile-dev').digest('hex'));
const PREFIX = argv.includes('--no-prefix') ? '' : `/${SECRET}`;
const UI_ROOT = path.dirname(fileURLToPath(import.meta.url));
const LIVE_MS = 2 * 60 * 1000;

// Keep in sync with app/src/mobile.js (UI_CSP, artifactCsp, CDNS).
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const CDNS = 'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://cdn.skypack.dev https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com https://d3js.org https://cdn.plot.ly';
const artifactCsp = (self) => `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${self} ${CDNS} blob:; style-src 'unsafe-inline' ${self} ${CDNS}; img-src ${self} https: data: blob:; font-src ${self} ${CDNS} data:; media-src ${self} https: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'`;

// ---------- made-up artifacts ----------

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), row + 1 + x * 4);
  }
  const chunk = (type, body) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), body])));
    return Buffer.concat([head, Buffer.from(type), body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function coverPng() {
  const W = 960;
  const H = 540;
  return png(W, H, (x, y) => {
    const u = x / W;
    const v = y / H;
    let r = 43 + 40 * u;
    let g = 58 + 70 * u * (1 - v * 0.4);
    let b = 103 + 150 * u;
    const dx = x - W * 0.68;
    const dy = y - H * 0.48;
    const d = Math.hypot(dx, dy);
    if (d < H * 0.3) [r, g, b] = d < H * 0.12 ? [15, 22, 48] : [255, 255, 255];
    else if (Math.abs(x - y * 1.4 - 120) < 26) [r, g, b] = [r + 24, g + 24, b + 18];
    return [Math.min(255, r), Math.min(255, g), Math.min(255, b), 255];
  });
}

function pdf(title, lines) {
  const text = lines.map((l, i) => `${i ? '0 -20 Td ' : ''}(${l}) Tj`).join(' ');
  const content = `BT /F1 26 Tf 72 720 Td (${title}) Tj /F1 12 Tf 0 -40 Td ${text} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = Buffer.byteLength(out);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const REGIONS = ['North America', 'Europe', 'APAC', 'LATAM'];
// What a phone-side artifact can prove about its sandbox: its script ran, and fetch() is refused by the CSP.
const STATUS = 'var net=document.getElementById("net");net.textContent="JS 실행됨 · 네트워크 확인 중";' +
  'fetch(location.href).then(function(){net.textContent="JS 실행됨 · 네트워크 허용됨"},function(){net.textContent="JS 실행됨 · 네트워크 차단됨"});';

function dashboardHtml(rev) {
  const months = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov'];
  const base = [880, 930, 990, 1050, 1140].map((v, i) => Math.round(v * (1 + rev * 0.015) * (i === 4 ? 1 + rev * 0.01 : 1)));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Q4 revenue</title>
<style>
body{margin:0;padding:18px 16px 40px;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#f6f7f9;color:#14161a}
h1{margin:0 0 4px;font-size:24px;letter-spacing:-.3px}.sub{color:#5b616b;font-size:13px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:16px 0}
.card{background:#fff;border:1px solid #e3e5ea;border-radius:12px;padding:12px 14px}
.card small{color:#5b616b}.card b{display:block;font-size:22px;margin-top:2px}.up{color:#14803c;font-size:12px;font-weight:600}
.chart{background:#fff;border:1px solid #e3e5ea;border-radius:12px;padding:14px}
.bars{display:flex;align-items:flex-end;gap:10px;height:170px;margin-top:10px}
.bar{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:stretch;gap:2px;text-align:center;font-size:11px;color:#5b616b}
.bar i{display:block;border-radius:6px 6px 3px 3px;background:#4c6ef0}.bar i.b{background:#a9b8f7}
table{width:100%;border-collapse:collapse;margin-top:14px;background:#fff;border:1px solid #e3e5ea;border-radius:12px;font-size:13px}
td,th{padding:8px 10px;text-align:left;border-bottom:1px solid #eceef2}th{color:#5b616b;font-weight:600}
.tag{float:right;font:600 11px ui-monospace,Menlo,monospace;background:#e8ecff;color:#2f45c0;border-radius:6px;padding:2px 7px}
.foot{margin-top:14px;font-size:12px;color:#5b616b}
</style></head><body>
<span class="tag">rev ${rev}</span><h1>Q4 revenue</h1><div class="sub">Jul – Nov 2026 · all regions</div>
<div class="grid">
<div class="card"><small>Revenue (Nov)</small><b>$${(base[4] / 1000).toFixed(2)}M</b><span class="up">▲ ${(8 + rev * 0.1).toFixed(1)}% MoM</span></div>
<div class="card"><small>Orders (Nov)</small><b>${(5000 + rev * 31).toLocaleString('en-US')}</b><span class="up">▲ 7.6% MoM</span></div>
<div class="card"><small>Avg. order</small><b>$${220 + rev}</b><span class="up">▲ 0.7%</span></div>
<div class="card"><small>Churn</small><b>2.${10 - rev}%</b><span class="up">▼ 0.2 pt</span></div>
</div>
<div class="chart"><strong>Monthly revenue by region</strong><div class="bars" id="bars"></div></div>
<table><tr><th>Region</th><th>Revenue</th><th>Orders</th></tr>${REGIONS.map((r, i) => `<tr><td>${r}</td><td>$${(515 - i * 130 + rev * 4).toFixed(1)}k</td><td>${(2264 - i * 560).toLocaleString('en-US')}</td></tr>`).join('')}</table>
<p class="foot" id="net">…</p>
<script>
var months=${JSON.stringify(months)},vals=${JSON.stringify(base)};
document.getElementById('bars').innerHTML=vals.map(function(v,i){var h=Math.round(v/1200*150);return '<div class="bar"><i class="b" style="height:'+Math.round(h*0.45)+'px"></i><i style="height:'+Math.round(h*0.55)+'px"></i>'+months[i]+'</div>'}).join('');
${STATUS}
</script></body></html>`;
}

function latencyHtml(rev) {
  const rows = [['GET /v1/items', 42, 118, 260], ['POST /v1/items', 96, 240, 610], ['GET /v1/search', 130, 410, 980], ['GET /v1/export', 380, 1200, 2900]];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>API latency</title>
<style>
body{margin:0;padding:18px 16px 40px;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#fff;color:#1b1d21}
h1{margin:0 0 6px;font-size:22px}p{color:#4a5059}table{width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px}
th,td{padding:9px 8px;border-bottom:1px solid #e8eaee;text-align:right}th:first-child,td:first-child{text-align:left}th{color:#5b616b}
.warn{background:#fff4d6;border:1px solid #f0d58a;border-radius:10px;padding:10px 12px;font-size:13.5px}.tag{float:right;font:600 11px ui-monospace,Menlo,monospace;background:#eef0f3;border-radius:6px;padding:2px 7px}
.foot{font-size:12px;color:#6a707a}
</style></head><body><span class="tag">rev ${rev}</span><h1>API latency report</h1>
<p>Last 24 hours, milliseconds, ${rev > 1 ? 'after enabling the query cache' : 'before the cache'}.</p>
<table><tr><th>Endpoint</th><th>p50</th><th>p95</th><th>p99</th></tr>${rows.map(([n, a, b, c]) => {
    const k = rev > 1 && n.includes('search') ? 0.45 : 1;
    return `<tr><td>${n}</td><td>${Math.round(a * k)}</td><td>${Math.round(b * k)}</td><td>${Math.round(c * k)}</td></tr>`;
  }).join('')}</table>
<div class="warn"><b>/v1/export</b> is still above the 2 s budget at p99. Waiting for your call on pagination vs. async export.</div>
<p class="foot" id="net">…</p><script>${STATUS}</script></body></html>`;
}

function releaseNotesMd(rev) {
  return `# Release notes v0.4

Phone view for peek: open what your agents made, from the couch.${rev > 1 ? '\n\n> r' + rev + ': wording revised after the first review.' : ''}

## What's new

- **Mobile web** over Tailscale — list, preview and notes
- Per-session groups with live / waiting / unread dots
- Version menu: look at any kept revision
${rev > 2 ? '- Notes you type on the phone reach the agent that is waiting\n' : ''}
## Try it

\`\`\`sh
peek mobile on
peek show ./report.html
\`\`\`

## Compatibility

| Platform | Viewer | Notes |
|---|---|---|
| iOS Safari | yes | add to home screen |
| Android Chrome | yes | install as app |
| Desktop browsers | yes | same page |

## Known limits

1. Artifacts cannot call the network from the phone (CSP \`connect-src 'none'\`).
2. Popups from inside an artifact are blocked.
3. URL items open on the desktop only.

---

*Questions? Leave a note on this page.*
`;
}

const csvText = () => {
  const rows = ['date,region,product,units,revenue,margin'];
  for (let i = 0; i < 40; i++) {
    const region = REGIONS[i % 4];
    const units = 120 + ((i * 37) % 90);
    rows.push(`2026-11-${String(1 + (i % 28)).padStart(2, '0')},${region},Plan ${['Basic', 'Plus', 'Pro'][i % 3]},${units},${(units * (19 + (i % 3) * 20)).toFixed(2)},${(0.31 + (i % 5) * 0.02).toFixed(2)}`);
  }
  return rows.join('\n');
};

const genericMd = (title) => (rev) => `# ${title}\n\nNotes for r${rev}.\n\n- first point\n- second point\n\nSome longer paragraph so the page has body text to wrap on a narrow screen: the quick brown fox jumps over the lazy dog, twice.\n`;

const COVER = coverPng();
const SPEC = pdf('peek mobile spec', ['Phone view for the files your coding agents make.', 'Served over Tailscale, notes go back to the agent.', 'Revision 1.']);

/** kind -> bytes and type for one revision of an item */
function contentOf(item, rev) {
  switch (item.kind) {
    case 'html': return { type: 'text/html; charset=utf-8', body: Buffer.from(item.rel.startsWith('api') ? latencyHtml(rev) : dashboardHtml(rev)) };
    case 'markdown': return { type: 'text/plain; charset=utf-8', body: Buffer.from(item.rel === 'release-notes.md' ? releaseNotesMd(rev) : genericMd(item.title)(rev)) };
    case 'csv': return { type: 'text/plain; charset=utf-8', body: Buffer.from(csvText()) };
    case 'image': return { type: 'image/png', body: COVER };
    case 'pdf': return { type: 'application/pdf', body: SPEC };
    default: return { type: 'text/plain; charset=utf-8', body: Buffer.from('') };
  }
}

// ---------- made-up state ----------

const MIN = 60e3;
const HOUR = 3600e3;
const DAY = 86400e3;
let data;

function build() {
  const t = Date.now();
  const iso = (ago) => new Date(t - ago).toISOString();
  const sessions = new Map([
    ['omp', { id: 'omp:3f9c1e0a', name: 'omp · launch-notes · website / 2', kind: 'omp', label: 'omp', project: 'launch-notes', place: 'website / 2', cwd: '/Users/dev/work/launch-notes', lastActive: iso(40e3) }],
    ['claude', { id: 'claude:9a2b7c41', name: 'Claude Code · api-design', kind: 'claude', label: 'Claude Code', project: 'api-design', place: null, cwd: '/Users/dev/work/api-design', lastActive: iso(6 * MIN) }],
    ['codex', { id: 'codex:c71d5e92', name: 'Codex · acme-dashboard · dev / 1', kind: 'codex', label: 'Codex', project: 'acme-dashboard', place: 'dev / 1', cwd: '/Users/dev/work/acme-dashboard', lastActive: iso(3 * HOUR) }],
  ]);
  // newest first, like the app's list; revs are ages of each revision, oldest first
  const spec = [
    ['omp', 'markdown', 'release-notes.md', 'Release notes v0.4', [2 * HOUR, 50 * MIN, 40e3], { unread: true }],
    ['omp', 'image', 'cover.png', 'cover.png', [12 * MIN], {}],
    ['claude', 'html', 'api-latency.html', 'API latency report', [30 * MIN, 6 * MIN], { waiting: true }],
    ['claude', 'pdf', 'spec.pdf', 'spec.pdf', [38 * MIN], {}],
    ['claude', 'url', null, 'localhost:5173/preview', [HOUR], { url: 'http://localhost:5173/preview' }],
    ['codex', 'html', 'dashboard.html', 'Q4 revenue dashboard', [26 * HOUR, 5 * HOUR, 4 * HOUR, 3 * HOUR], { unread: true, gone: [1] }],
    ['codex', 'csv', 'sales.csv', 'sales.csv', [5 * HOUR], {}],
    ['codex', 'markdown', 'churn-analysis.md', 'churn-analysis.md', [27 * HOUR], {}],
    ['codex', 'csv', 'retention.csv', 'retention.csv', [28 * HOUR], {}],
    ['codex', 'html', 'q3-dashboard.html', 'Q3 revenue dashboard', [2 * DAY], {}],
    ['codex', 'markdown', 'onboarding-notes.md', 'onboarding-notes.md', [2 * DAY + 3 * HOUR], {}],
    ['codex', 'markdown', 'kpi-glossary.md', 'kpi-glossary.md', [3 * DAY], {}],
  ];
  const items = spec.map(([sess, kind, rel, title, revs, flags], n) => {
    const s = sessions.get(sess);
    const last = revs.length;
    return {
      id: `5e1f0c2a9b7d${String(n + 1).padStart(4, '0')}`,
      sess,
      session: s.id,
      kind,
      rel,
      title,
      path: rel ? `${s.cwd}/${rel}` : null,
      url: flags.url ?? null,
      added: iso(revs[0]),
      updated: iso(revs[last - 1]),
      revision: last,
      revisions: revs.map((ago, i) => ({ rev: i + 1, at: iso(ago), available: !(flags.gone ?? []).includes(i + 1) })),
      pinned: false,
      unread: Boolean(flags.unread),
      waiting: Boolean(flags.waiting),
    };
  });
  const byRel = (rel) => items.find((i) => i.rel === rel);
  const note = (item, revision, text, ago) => ({
    note_id: crypto.randomBytes(6).toString('hex'), artifact_id: item.id, path: item.path ?? item.url, revision, session: item.session, text, created: iso(ago), cursor: 0,
  });
  const notes = [
    note(byRel('dashboard.html'), 3, '차트 색을 조금 더 진하게 해 줘', 2 * HOUR),
    note(byRel('dashboard.html'), 4, 'Nov 막대 위에 값 라벨도 붙여 줘.\n폰에서 보니 숫자가 작아.', 40 * MIN),
    note(byRel('release-notes.md'), 2, '“Known limits”에 팝업 막힘 추가', 45 * MIN),
  ];
  notes.forEach((n, i) => { n.cursor = i + 1; });
  data = { sessions, items, notes, cursor: notes.length };
}

const itemById = (id) => data.items.find((i) => i.id === id);

function publicItem(i) {
  return {
    id: i.id, path: i.path, url: i.url, kind: i.kind, title: i.title, session: i.session, added: i.added, updated: i.updated,
    revision: i.revision, revisions: i.revisions, pinned: i.pinned, unread: i.unread, waiting: i.waiting,
  };
}

function stateJSON() {
  const t = Date.now();
  const items = {};
  const bySession = new Map();
  for (const i of data.items) {
    items[i.id] = publicItem(i);
    if (!bySession.has(i.session)) bySession.set(i.session, []);
    bySession.get(i.session).push(i.id);
  }
  const sessions = [...bySession.entries()].map(([id, itemIds]) => {
    const s = [...data.sessions.values()].find((x) => x.id === id);
    return {
      id, name: s.name, kind: s.kind, label: s.label, project: s.project, place: s.place, cwd: s.cwd, lastActive: s.lastActive,
      live: t - Date.parse(s.lastActive) < LIVE_MS, waiting: itemIds.some((x) => items[x].waiting), itemIds,
    };
  });
  sessions.sort((a, b) => b.lastActive.localeCompare(a.lastActive));
  const order = data.items.map((i) => i.id);
  const notes = Object.fromEntries(order.map((id) => [id, []]));
  for (const n of data.notes) if (notes[n.artifact_id]) notes[n.artifact_id].push(n);
  for (const id of order) notes[id] = notes[id].slice(-20);
  return { sessions, items, order, notes };
}

// ---------- plumbing ----------

let token = crypto.randomBytes(32).toString('hex');
let offline = null; // null | 'drop' | '502'
const clients = new Set();
const log = [];
const say = (type, detail) => {
  log.push({ at: new Date().toISOString(), type, ...detail });
  console.log(`[peek-dev] ${type.padEnd(6)} ${Object.entries(detail).map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : v}`).join(' ')}`);
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
const htmlOut = (res, body, head) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(head ? undefined : body);
};
const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');
const escapeAttr = (s) => s.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
const decodePath = (raw) => {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'bad path');
  }
};

function broadcast(message) {
  for (const c of clients) c.write(message);
}
const pushState = () => broadcast('event: state\ndata:\n\n');

async function readJSON(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) throw new HttpError(413, 'request too large');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* same error for malformed and non-object JSON */ }
  throw new HttpError(400, 'invalid JSON');
}

function sendBuffer(req, res, body, type) {
  const size = body.length;
  const headers = { 'content-type': type, 'accept-ranges': 'bytes' };
  const m = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range.trim());
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
    return res.end(req.method === 'HEAD' ? undefined : body.subarray(start, end + 1));
  }
  res.writeHead(200, { ...headers, 'content-length': String(size) });
  return res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------- the UI files ----------

function serveUi(req, res, name) {
  res.setHeader('content-security-policy', UI_CSP);
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  res.setHeader('x-frame-options', 'DENY');
  const segments = name.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) throw new HttpError(404, 'not found');
  if (segments.some((s) => s.startsWith('.'))) throw new HttpError(403, 'hidden or parent path');
  let file = path.join(UI_ROOT, ...segments);
  if (!fs.existsSync(file)) throw new HttpError(404, 'not found');
  if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file) || path.basename(file).toLowerCase() === 'dev-server.mjs') throw new HttpError(404, 'not found');
  const type = file.endsWith('.webmanifest') ? 'application/manifest+json' : mimeOf(file);
  return sendBuffer(req, res, fs.readFileSync(file), type);
}

// ---------- artifacts ----------

function viewItem(req, res, item, rev) {
  const head = req.method === 'HEAD';
  if (!item.path) return htmlOut(res, '<!doctype html><meta charset="utf-8"><p>데스크톱에서만 볼 수 있습니다.</p>', head);
  if (rev && !item.revisions.some((r) => r.rev === rev && r.available)) throw new HttpError(404, 'revision is no longer kept');
  const base = `${PREFIX}/a/${item.id}/${rev ? `r${rev}/` : ''}`;
  const src = `${base}${encodePath(item.rel)}`;
  if (item.kind === 'html' || item.kind === 'pdf') {
    res.writeHead(302, { location: src });
    return res.end();
  }
  if (['markdown', 'csv', 'text'].includes(item.kind)) {
    const text = contentOf(item, rev ?? item.revision).body.toString('utf8');
    const content = { text, cut: false, size: Buffer.byteLength(text) };
    const directory = src.slice(0, src.lastIndexOf('/') + 1);
    return htmlOut(res, viewerPage(item.rel, item.kind, { mobile: { assets: `${PREFIX}/v/_/`, directory, content } }), head);
  }
  const url = escapeAttr(src);
  const media = item.kind === 'image' ? `<img src="${url}" alt="">` : '<p>이 형식은 데스크톱에서 열어 주세요.</p>';
  return htmlOut(res, `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><style>body{margin:0;min-height:100dvh;display:grid;place-items:center}img,video,audio{max-width:100%;max-height:100dvh}</style>${media}</html>`, head);
}

// ---------- API ----------

function sse(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(': connected\n\n');
  clients.add(res);
  say('sse', { clients: clients.size });
  res.once('close', () => {
    clients.delete(res);
    say('sse', { clients: clients.size });
  });
}

async function api(req, res, route) {
  if (req.method === 'GET') {
    if (route === '/api/session') return json(res, { token, owner: 'dev@example.com', host: 'dev-mac.tailnet.ts.net', version: '0.4.0-dev' });
    if (route === '/api/state') return json(res, stateJSON());
    if (route === '/api/events') return sse(req, res);
  } else if (req.method === 'POST' && (route === '/api/note' || route === '/api/read')) {
    if (req.headers['x-peek-token'] !== token) throw new HttpError(403, 'invalid token');
    const args = await readJSON(req);
    const item = itemById(args.id);
    if (!item) throw new HttpError(404, 'not found');
    if (route === '/api/read') {
      say('read', { id: item.id });
      if (item.unread) {
        item.unread = false;
        pushState();
      }
      return json(res, {});
    }
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text || text.length > 20000) throw new HttpError(400, 'note must contain 1–20000 characters');
    const rev = args.revision === undefined ? item.revision : args.revision;
    if (!Number.isSafeInteger(rev) || !item.revisions.some((r) => r.rev === rev)) throw new HttpError(400, 'invalid revision');
    const note = {
      note_id: crypto.randomBytes(6).toString('hex'), artifact_id: item.id, path: item.path ?? item.url, revision: rev, session: item.session,
      text, created: new Date().toISOString(), cursor: ++data.cursor,
    };
    data.notes.push(note);
    item.waiting = false; // the agent that was waiting got its note
    say('note', { id: item.id, rev, text });
    broadcast(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
    pushState();
    return json(res, note);
  }
  throw new HttpError(404, 'not found');
}

// ---------- dev controls ----------

function control(res, route, query) {
  const item = query.get('id') ? itemById(query.get('id')) : null;
  switch (route) {
    case '/__dev/log': return json(res, log);
    case '/__dev/reset': build(); log.length = 0; say('reset', {}); pushState(); return json(res, { ok: true });
    case '/__dev/offline':
      offline = query.get('mode') === '502' ? '502' : 'drop';
      for (const c of clients) c.destroy();
      clients.clear();
      say('dev', { offline });
      return json(res, { offline });
    case '/__dev/online': offline = null; say('dev', { offline: 'off' }); return json(res, { offline });
    case '/__dev/rotate-token': token = crypto.randomBytes(32).toString('hex'); say('dev', { token: 'rotated' }); return json(res, { ok: true });
    case '/__dev/pin':
      if (!item) throw new HttpError(404, 'not found');
      item.pinned = !item.pinned;
      pushState();
      return json(res, { pinned: item.pinned });
    case '/__dev/bump': {
      if (!item) throw new HttpError(404, 'not found');
      const at = new Date().toISOString();
      item.revision += 1;
      item.revisions.push({ rev: item.revision, at, available: true });
      item.updated = at;
      item.unread = true;
      data.sessions.get(item.sess).lastActive = at;
      data.items.splice(data.items.indexOf(item), 1);
      data.items.unshift(item);
      say('bump', { id: item.id, rev: item.revision });
      pushState();
      return json(res, { id: item.id, revision: item.revision });
    }
    case '/__dev/new': {
      const kind = { md: 'markdown', html: 'html', csv: 'csv', png: 'image', pdf: 'pdf', url: 'url' }[query.get('kind') ?? 'md'] ?? 'markdown';
      const sess = data.sessions.has(query.get('session')) ? query.get('session') : 'omp';
      const s = data.sessions.get(sess);
      const n = data.items.length + 1;
      const ext = { markdown: 'md', html: 'html', csv: 'csv', image: 'png', pdf: 'pdf' }[kind];
      const rel = kind === 'url' ? null : `new-${n}.${ext}`;
      const at = new Date().toISOString();
      const fresh = {
        id: `5e1f0c2a9b7d${String(n + 100).padStart(4, '0')}`, sess, session: s.id, kind, rel, title: rel ?? 'localhost:4000/new', path: rel ? `${s.cwd}/${rel}` : null,
        url: kind === 'url' ? 'http://localhost:4000/new' : null, added: at, updated: at, revision: 1, revisions: [{ rev: 1, at, available: true }], pinned: false, unread: true, waiting: false,
      };
      s.lastActive = at;
      data.items.unshift(fresh);
      say('new', { id: fresh.id, title: fresh.title });
      pushState();
      return json(res, { id: fresh.id });
    }
    default: throw new HttpError(404, 'not found');
  }
}

// ---------- server ----------

async function handle(req, res) {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  if (!req.url.startsWith(`${PREFIX}/`)) throw new HttpError(404, 'not found');
  const queryAt = req.url.indexOf('?');
  const route = req.url.slice(PREFIX.length, queryAt < 0 ? undefined : queryAt);
  const query = new URLSearchParams(queryAt < 0 ? '' : req.url.slice(queryAt));
  if (route.startsWith('/__dev/')) return control(res, route, query);
  const ui = route === '/' || /^\/i\/[^/]+$/.test(route) || route.startsWith('/ui/');
  if (offline && !ui) {
    if (offline === 'drop') return req.socket.destroy();
    res.writeHead(502, { 'content-type': 'text/plain' });
    return res.end('Bad Gateway');
  }
  if (route.startsWith('/api/')) return api(req, res, route);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(404, 'not found');
  const origin = `http://${req.headers.host}`;
  if (route.startsWith('/a/') || route.startsWith('/v/')) res.setHeader('content-security-policy', artifactCsp(origin));
  if (ui && !route.startsWith('/ui/')) {
    // Like the real server: one page for / and /i/<id>, with its "ui/…" links made absolute.
    res.setHeader('content-security-policy', UI_CSP);
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    res.setHeader('x-frame-options', 'DENY');
    const page = fs.readFileSync(path.join(UI_ROOT, 'index.html'), 'utf8').replace(/(href|src)="ui\//g, `$1="${PREFIX}/ui/`);
    return sendBuffer(req, res, Buffer.from(page), 'text/html; charset=utf-8');
  }
  if (ui) return serveUi(req, res, decodePath(route.slice(4)));
  if (route.startsWith('/v/_/')) {
    const file = viewerAsset(route.slice(5));
    if (!file) throw new HttpError(404, 'not found');
    return sendBuffer(req, res, fs.readFileSync(file), mimeOf(file));
  }
  const a = /^\/a\/([^/]+)\/(.*)$/s.exec(route);
  if (a) {
    const item = itemById(a[1]);
    if (!item?.path) throw new HttpError(404, 'not found');
    let rel = decodePath(a[2]);
    const old = /^r([1-9]\d*)\/(.*)$/s.exec(rel);
    if (old) rel = old[2];
    if (rel !== item.rel) throw new HttpError(404, 'not found');
    const rev = old ? Number(old[1]) : item.revision;
    if (!item.revisions.some((r) => r.rev === rev && r.available)) throw new HttpError(404, 'revision is no longer kept');
    const { type, body } = contentOf(item, rev);
    return sendBuffer(req, res, body, type);
  }
  const v = /^\/v\/([^/]+)$/.exec(route);
  if (v) {
    const item = itemById(v[1]);
    if (!item) throw new HttpError(404, 'not found');
    const rev = query.get('rev');
    if (rev !== null && !/^[1-9]\d*$/.test(rev)) throw new HttpError(400, 'invalid revision');
    return viewItem(req, res, item, rev === null ? null : Number(rev));
  }
  throw new HttpError(404, 'not found');
}

build();
setInterval(pushState, 10000); // the real server only pushes on change; this keeps the refetch path busy
setInterval(() => broadcast(': ping\n\n'), 25000);

const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
  handle(req, res).catch((e) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    const status = e.status ?? (['ENOENT', 'ENOTDIR'].includes(e.code) ? 404 : 500);
    if (status === 500) console.error(e);
    json(res, { error: status === 500 ? 'internal error' : status === 404 ? 'not found' : e.message }, status);
  });
});
server.on('error', (e) => {
  console.error(`peek-dev: cannot listen on ${HOST}:${PORT} (${e.code ?? e.message})`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  const where = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}${PREFIX}/`;
  console.log(`peek-dev: ${where}`);
  console.log(`peek-dev: deep link  ${where}i/${data.items[0].id}`);
  console.log('peek-dev: notes and reads the UI sends are logged here and at /__dev/log');
});
