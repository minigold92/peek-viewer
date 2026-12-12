import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { kindOfFile, mimeOf } from './kinds.js';

export const SCHEME = 'peek-artifact';
const here = path.dirname(fileURLToPath(import.meta.url));

// Files the viewer pages may load from /__peek__/… (vendor/ is filled by scripts/vendor.mjs)
const vendor = (name) => path.join(here, '..', 'vendor', name);
const INTERNAL = {
  'viewer.js': path.join(here, '..', 'viewer', 'viewer.js'),
  'viewer.css': path.join(here, '..', 'viewer', 'viewer.css'),
  'lib/marked.js': vendor('marked.js'),
  'lib/mermaid.js': vendor('mermaid.js'),
  'lib/hljs.js': vendor('hljs.js'),
  'lib/hljs-light.css': vendor('hljs-light.css'),
  'lib/hljs-dark.css': vendor('hljs-dark.css'),
  'lib/papaparse.js': vendor('papaparse.js'),
  'lib/diff.js': vendor('diff.js'),
};

const status = (code, text) => new Response(text, { status: code, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export function viewerAsset(name) {
  return Object.hasOwn(INTERNAL, name) ? INTERNAL[name] : null;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// peek's own folder (token, state, kept revisions). Only its stdin/ and remote/ inputs are artifacts.
let protectedHome = null;
export function protectHome(home) {
  protectedHome = home;
}
const within = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
async function inPeekHome(real) {
  if (!protectedHome) return false;
  const home = await realpath(protectedHome);
  if (!home || !within(home, real)) return false;
  return !within(path.join(home, 'stdin'), real) && !within(path.join(home, 'remote'), real);
}

const hiddenPart = (parts) => parts.some((s) => s === '..' || s.startsWith('.') || (process.platform === 'win32' && s.includes(':')));
const realpath = (p) => fsp.realpath(p).catch(() => null);

/**
 * URL path (decoded, '/'-separated) relative to the root → a real file inside the root.
 * Checks the requested path and the fully resolved one (symlinks, 8.3 names, case), so neither a
 * link nor a hidden target (.env, .git) is served. Desktop trusts an explicitly opened entry;
 * remote callers can apply the same restrictions to it and permit a missing original for revisions.
 */
export async function resolveInRoot(item, urlPath, { allowEntry = true, allowMissing = false } = {}) {
  const segments = urlPath.split(/[\\/]+/).filter(Boolean);
  if (!allowEntry && hiddenPart(segments)) throw new HttpError(403, 'hidden or parent path');
  const [realRoot, realEntry] = await Promise.all([realpath(item.root), allowEntry && item.path ? realpath(item.path) : null]);
  if (!realRoot && !allowMissing) throw new HttpError(404, 'folder is gone');
  let real = realRoot && await realpath(path.join(item.root, ...segments));
  if (!real) {
    if (!allowMissing) throw new HttpError(404, 'not found');
    if (await inPeekHome(path.join(realRoot ?? item.root, ...segments))) throw new HttpError(403, "peek's own files");
    return null;
  }
  let st = await fsp.stat(real);
  if (st.isDirectory()) {
    segments.push('index.html');
    real = await realpath(path.join(real, 'index.html'));
    st = real && (await fsp.stat(real).catch(() => null));
    if (!st) throw new HttpError(404, 'not found');
  }
  if (!st.isFile()) throw new HttpError(404, 'not found');
  if (real !== realEntry) {
    if (await inPeekHome(real)) throw new HttpError(403, "peek's own files");
    if (hiddenPart(segments)) throw new HttpError(403, 'hidden or parent path');
    const rel = path.relative(realRoot, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(403, 'outside the artifact folder');
    if (hiddenPart(rel.split(path.sep))) throw new HttpError(403, 'hidden path');
  }
  // rel is the URL path as asked for (relative to the root), not the symlink-resolved one
  return { file: real, size: st.size, rel: segments.join('/') };
}

export function fileReply({ file, size }, range, headOnly = false) {
  const headers = {
    'content-type': mimeOf(file),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2])) {
    let start;
    let end;
    if (m[1]) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    } else {
      start = Math.max(0, size - Number(m[2]));
      end = size - 1;
    }
    if (start > end || start >= size) {
      return { status: 416, headers: { 'content-range': `bytes */${size}` }, body: null };
    }
    return {
      status: 206,
      headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) },
      body: headOnly ? null : fs.createReadStream(file, { start, end }),
    };
  }
  return {
    status: 200,
    headers: { ...headers, 'content-length': String(size) },
    body: headOnly || size === 0 ? null : fs.createReadStream(file),
  };
}

function serveFile(found, request, headOnly) {
  const { status, headers, body } = fileReply(found, request.headers.get('range'), headOnly);
  return new Response(body ? Readable.toWeb(body) : null, { status, headers });
}

const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

/** Path of item.path relative to its root, '/'-separated. */
export function relOf(item, file = item.path) {
  return path.relative(item.root, file).split(path.sep).join('/');
}

export const DIFF_KINDS = new Set(['markdown', 'text', 'csv', 'html']);

/**
 * URL that shows an item: rev (an older revision of the entry file) or diff ({a, b}: line diff of two
 * revisions, b null = the file now). Older revisions keep loading assets from the current folder.
 */
export function entryUrl(item, { rev = null, diff = null } = {}) {
  if (item.url) return item.url;
  const rel = relOf(item);
  const base = `${SCHEME}://${item.id}`;
  if (diff) {
    const q = new URLSearchParams({ f: rel, a: String(diff.a) });
    if (diff.b) q.set('b', String(diff.b));
    return `${base}/__peek__/diff?${q}`;
  }
  const revQ = rev ? `rev=${rev}` : '';
  if (item.kind === 'html' || item.kind === 'pdf') return `${base}/${encodePath(rel)}${revQ ? `?${revQ}` : ''}`;
  return `${base}/__peek__/view?f=${encodeURIComponent(rel)}${revQ ? `&${revQ}` : ''}`;
}

export function viewerPage(rel, kind, { rev = null, diff = null, mobile = null } = {}) {
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
  const libs = diff
    ? ['lib/diff.js']
    : ({
      markdown: ['lib/marked.js', 'lib/hljs.js'],
      text: ['lib/hljs.js'],
      csv: ['lib/papaparse.js'],
    }[kind] ?? []);
  const src = (r) => `${encodePath(rel)}${r ? `?rev=${r}` : ''}`;
  const info = JSON.stringify({
    file: rel,
    url: src(rev),
    name: rel.split('/').pop(),
    kind: diff ? 'diff' : kind,
    diff: diff ? { a: src(diff.a), b: src(diff.b), ra: diff.a, rb: diff.b } : null,
    ...(mobile ?? {}),
  }).replace(/</g, '\\u003c');
  const assets = mobile?.assets ?? '/__peek__/';
  return `<!doctype html>
<html><head><meta charset="utf-8">
${mobile ? '<meta name="viewport" content="width=device-width, initial-scale=1">' : `<base href="/${escAttr(encodePath(dir))}">`}
<meta name="color-scheme" content="light dark">
<title>${escAttr(rel)}</title>
<link rel="stylesheet" href="${assets}lib/hljs-light.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="${assets}lib/hljs-dark.css" media="(prefers-color-scheme: dark)">
<link rel="stylesheet" href="${assets}viewer.css">
<script>window.__PEEK__ = ${info};</script>
${libs.map((l) => `<script src="${assets}${l}"></script>`).join('\n')}
<script src="${assets}viewer.js"></script>
</head><body class="kind-${diff ? 'diff' : kind}"></body></html>`;
}

const revOf = (url) => {
  const n = Number(url.searchParams.get('rev'));
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Protocol handler for the preview session. itemFor(id) returns the item being served, if any;
 * revFile(item, rev) the kept copy of an older revision.
 */
export function makeArtifactHandler(itemFor, revFile) {
  return async (request) => {
    const url = new URL(request.url);
    const item = itemFor(url.hostname);
    if (!item || item.url) return status(404, 'not found');
    const headOnly = request.method === 'HEAD';
    let p;
    try {
      p = decodeURIComponent(url.pathname);
    } catch {
      return status(400, 'bad path');
    }
    try {
      if (p.startsWith('/__peek__/')) {
        const name = p.slice('/__peek__/'.length);
        if (name === 'view' || name === 'diff') {
          const found = await resolveInRoot(item, url.searchParams.get('f') ?? relOf(item));
          const opts = name === 'diff'
            ? { diff: { a: Number(url.searchParams.get('a')) || 1, b: Number(url.searchParams.get('b')) || null } }
            : { rev: revOf(url) };
          const page = viewerPage(found.rel, kindOfFile(found.file), opts);
          return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
        }
        const file = viewerAsset(name);
        if (!file) return status(404, 'not found');
        const size = (await fsp.stat(file)).size;
        return serveFile({ file, size }, request, headOnly);
      }
      // An older revision of the entry file comes from its kept copy, even if the file is gone now.
      const rev = revOf(url);
      if (rev && rev !== item.revision && item.path && p.replace(/^\/+/, '') === relOf(item)) {
        const old = revFile(item, rev);
        if (!old) return status(404, `revision ${rev} is no longer kept`);
        return serveFile({ file: old, size: (await fsp.stat(old)).size }, request, headOnly);
      }
      return serveFile(await resolveInRoot(item, p), request, headOnly);
    } catch (e) {
      if (e instanceof HttpError) return status(e.status, e.message);
      console.error('peek: serving failed', request.url, e);
      return status(500, 'error');
    }
  };
}
