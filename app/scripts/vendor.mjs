// Copies the browser bundles the viewer uses into app/vendor/, so the packaged app ships
// only these files instead of whole npm dependency trees.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(app, 'node_modules');
const out = path.join(app, 'vendor');
const files = {
  'marked.js': 'marked/lib/marked.umd.js',
  'mermaid.js': 'mermaid/dist/mermaid.min.js',
  'hljs.js': '@highlightjs/cdn-assets/highlight.min.js',
  'hljs-light.css': '@highlightjs/cdn-assets/styles/github.min.css',
  'hljs-dark.css': '@highlightjs/cdn-assets/styles/github-dark.min.css',
  'papaparse.js': 'papaparse/papaparse.min.js',
  'diff.js': 'diff/dist/diff.min.js',
};
fs.mkdirSync(out, { recursive: true });
for (const [name, src] of Object.entries(files)) fs.copyFileSync(path.join(nm, src), path.join(out, name));
console.log(`vendor: ${Object.keys(files).length} files -> ${out}`);
