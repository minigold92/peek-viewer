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
  protectedHome = fs.realpathSync.native(home);
}
const within = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
function inPeekHome(real) {
  const home = protectedHome;
  if (!home || !within(home, real)) return false;
  return !within(path.join(home, 'stdin'), real) && !within(path.join(home, 'remote'), real);
}

const hiddenPart = (parts) => parts.some((s) => s === '..' || s.startsWith('.') || (process.platform === 'win32' && s.includes(':')));
const realpath = (p) => fsp.realpath(p).catch((e) => {
  if (e.code === 'ENOENT') return null;
  throw new HttpError(403, 'unreadable path');
});

// The entry the person or agent opened by name is trusted even when it is hidden or a link out of its folder,
// but only the target it had then (item.realEntry): a later swap to another target goes through the rules.
const pinnedEntry = (item, file) => Boolean(item.realEntry) && file === item.realEntry;

function checkPath(item, segments, root, file) {
  if (inPeekHome(file)) throw new HttpError(403, "peek's own files");
  if (pinnedEntry(item, file) && segments.join('/') === relOf(item)) return;
  if (hiddenPart(segments)) throw new HttpError(403, 'hidden or parent path');
  if (item.realRoot && item.realRoot !== root) throw new HttpError(403, 'artifact folder changed');
  if (!within(root, file)) throw new HttpError(403, 'outside the artifact folder');
  if (hiddenPart(path.relative(root, file).split(path.sep))) throw new HttpError(403, 'hidden path');
}

/** Called when a file is opened by name: remember what it points to now. */
export function pinEntry(item) {
  try {
    item.realEntry = fs.realpathSync.native(item.path);
  } catch {
    delete item.realEntry;
  }
}

// The store records changes synchronously. Pin the root, not the entry: editors replace files on save.
export function entryFile(item) {
  const root = fs.realpathSync.native(item.root);
  const file = fs.realpathSync.native(item.path);
  checkPath(item, relOf(item).split(/[\\/]/), root, file);
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new HttpError(404, 'not a file');
  item.realRoot = root;
  return { file, stat, size: stat.size };
}

/** Apply the same policy to entry points, their assets and the source of historical revisions. */
export async function resolveInRoot(item, urlPath, { allowMissing = false } = {}) {
  const segments = urlPath.split(/[\\/]+/).filter(Boolean);
  const requested = path.join(item.root, ...segments);
  if (hiddenPart(segments) && !(item.path && requested === item.path && item.realEntry)) throw new HttpError(403, 'hidden or parent path');
  const [root, file] = await Promise.all([realpath(item.root), realpath(requested)]);
  if (!root || !file) {
    if (!allowMissing) throw new HttpError(404, 'not found');
    // A dangling link isn't a deleted entry.
    if (await fsp.lstat(requested).catch((e) => { if (e.code !== 'ENOENT') throw e; })) throw new HttpError(403, 'invalid link');
    const base = root ?? item.realRoot ?? item.root;
    checkPath(item, segments, base, path.join(base, ...segments));
    return null;
  }
  checkPath(item, segments, root, file);
  let real = file;
  let stat = await fsp.lstat(real);
  if (stat.isDirectory() && requested !== item.path) {
    segments.push('index.html');
    real = await realpath(path.join(real, 'index.html'));
    if (!real) throw new HttpError(404, 'not found');
    checkPath(item, segments, root, real);
    stat = await fsp.lstat(real);
  }
  if (!stat.isFile()) throw new HttpError(404, 'not found');
  // UI assets can live in the app's virtual ASAR filesystem. Only user artifacts need an OS handle.
  return { file: real, size: stat.size, stat: item.path ? stat : null, rel: segments.join('/') };
}

const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
function checkOpened(expected, actual, real) {
  if (!actual.isFile() || actual.dev !== expected.stat.dev || actual.ino !== expected.stat.ino || real !== expected.file) {
    throw new HttpError(403, 'file changed while opening');
  }
}

export function openCheckedSync(found) {
  const fd = fs.openSync(found.file, READ_FLAGS);
  try {
    checkOpened(found, fs.fstatSync(fd), fs.realpathSync.native(found.file));
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

export async function openChecked(found) {
  const fd = await fsp.open(found.file, READ_FLAGS);
  try {
    checkOpened(found, await fd.stat(), await fsp.realpath(found.file));
    return fd;
  } catch (e) {
    await fd.close();
    throw e;
  }
}

export async function fileReply(found, range, headOnly = false) {
  const { file, size } = found;
  const stream = async (start, end) => found.stat
    ? (await openChecked(found)).createReadStream({ start, end })
    : fs.createReadStream(file, { start, end });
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
      body: headOnly ? null : await stream(start, end),
    };
  }
  return {
    status: 200,
    headers: { ...headers, 'content-length': String(size) },
    body: headOnly || size === 0 ? null : await stream(0, size - 1),
  };
}

async function serveFile(found, request, headOnly) {
  const { status, headers, body } = await fileReply(found, request.headers.get('range'), headOnly);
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
          const entry = relOf(item);
          const rel = url.searchParams.get('f') ?? entry;
          const rev = revOf(url);
          const old = name === 'view' && rev && rev !== item.revision && rel === entry;
          const found = await resolveInRoot(item, rel, { allowMissing: old });
          const opts = name === 'diff'
            ? { diff: { a: Number(url.searchParams.get('a')) || 1, b: Number(url.searchParams.get('b')) || null } }
            : { rev };
          const page = viewerPage(found?.rel ?? rel, rel === entry ? item.kind : kindOfFile(found.file), opts);
          return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
        }
        const file = viewerAsset(name);
        if (!file) return status(404, 'not found');
        const size = (await fsp.stat(file)).size;
        return await serveFile({ file, size }, request, headOnly);
      }
      // An older revision of the entry file comes from its kept copy, even if the file is gone now.
      const rev = revOf(url);
      if (rev && rev !== item.revision && item.path && p.replace(/^\/+/, '') === relOf(item)) {
        await resolveInRoot(item, p, { allowMissing: true });
        const old = revFile(item, rev);
        if (!old) return status(404, `revision ${rev} is no longer kept`);
        return await serveFile(old, request, headOnly);
      }
      return await serveFile(await resolveInRoot(item, p), request, headOnly);
    } catch (e) {
      if (e instanceof HttpError) return status(e.status, e.message);
      console.error('peek: serving failed', request.url, e);
      return status(500, 'error');
    }
  };
}
