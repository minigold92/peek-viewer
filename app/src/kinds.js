import fs from 'node:fs';
import path from 'node:path';

const KIND_BY_EXT = new Map();
const add = (kind, exts) => exts.forEach((e) => KIND_BY_EXT.set(e, kind));
add('html', ['html', 'htm', 'xhtml']);
add('markdown', ['md', 'markdown', 'mdx', 'mdown', 'mkd']);
add('image', ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'apng']);
add('video', ['mp4', 'm4v', 'mov', 'webm', 'ogv', 'mkv']);
add('audio', ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac', 'aac', 'opus']);
add('pdf', ['pdf']);
add('csv', ['csv', 'tsv']);
add('text', [
  'txt', 'log', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'xml',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h',
  'cpp', 'hpp', 'cc', 'cs', 'php', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql', 'css',
  'scss', 'less', 'vue', 'svelte', 'lua', 'r', 'dart', 'scala', 'ex', 'exs', 'erl', 'hs', 'ml',
  'diff', 'patch', 'gitignore', 'dockerfile', 'makefile', 'gradle', 'properties', 'tex', 'rst', 'adoc',
]);

const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', xhtml: 'application/xhtml+xml',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8', map: 'application/json',
  wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', apng: 'image/apng',
  // Chromium plays H.264/HEVC in a QuickTime container when it is labelled mp4.
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  flac: 'audio/flac', opus: 'audio/ogg', pdf: 'application/pdf',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8',
  tsv: 'text/plain; charset=utf-8', xml: 'application/xml',
};

export function extOf(file) {
  const base = path.basename(file).toLowerCase();
  if (base === 'dockerfile' || base === 'makefile') return base;
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1) : '';
}

export function mimeOf(file) {
  return MIME[extOf(file)] ?? 'application/octet-stream';
}

/** Kind for a local file: by extension, else a text sniff of the first 8 KiB. */
export function kindOfFile(file) {
  const known = KIND_BY_EXT.get(extOf(file));
  if (known) return known;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n === 0) return 'text';
      return buf.subarray(0, n).includes(0) ? 'other' : 'text';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'other';
  }
}

export const VIEWER_KINDS = new Set(['markdown', 'image', 'video', 'audio', 'csv', 'text', 'other']);
