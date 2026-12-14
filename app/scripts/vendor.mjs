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
const notices = [];
for (const name of ['marked', 'mermaid', '@highlightjs/cdn-assets', 'papaparse', 'diff']) {
  const dir = path.join(nm, name);
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const label = name === '@highlightjs/cdn-assets' ? `highlight.js (${name})` : name;
  notices.push(`${label} ${version}\n\n${fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8')}`);
  if (name === 'mermaid') {
    const thirdParty = path.join(dir, 'THIRD_PARTY_NOTICES');
    if (fs.existsSync(thirdParty)) notices.push(`mermaid ${version} — THIRD_PARTY_NOTICES\n\n${fs.readFileSync(thirdParty, 'utf8')}`);
  }
}
fs.writeFileSync(path.join(out, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n' + '='.repeat(72) + '\n\n'));
console.log(`vendor: ${Object.keys(files).length} bundles + licenses -> ${out}`);
