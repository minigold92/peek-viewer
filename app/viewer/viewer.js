/* Runs in the desktop artifact origin or the mobile opaque sandbox. No app access. */
(() => {
  'use strict';

  const P = window.__PEEK__;
  const SRC = `/${P.url}`;
  const MAX_TEXT = 3 * 1024 * 1024;
  const MAX_CSV = 20 * 1024 * 1024;
  const MAX_ROWS = 5000;
  const dark = () => matchMedia('(prefers-color-scheme: dark)').matches;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const ext = (P.name.includes('.') ? P.name.split('.').pop() : P.name).toLowerCase();
  const bust = () => `${SRC}${SRC.includes('?') ? '&' : '?'}t=${Date.now()}`;

  /**
   * Read at most `max` bytes: the start of the file, or its end for logs. Returns the text and
   * whether it was cut, dropping a partial first/last line when cut.
   */
  async function fetchText(max = MAX_TEXT, fromEnd = false, src = SRC) {
    if (P.content) return P.content;
    const range = fromEnd ? `bytes=-${max}` : `bytes=0-${max - 1}`;
    const r = await fetch(src, { cache: 'no-store', headers: { Range: range } });
    if (r.status === 416) return { text: '', cut: false, size: 0 };
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    const size = Number(/\/(\d+)$/.exec(r.headers.get('content-range') ?? '')?.[1] ?? 0);
    let text = new TextDecoder().decode(await r.arrayBuffer());
    const cut = size > max;
    if (cut) {
      const i = fromEnd ? text.indexOf('\n') : text.lastIndexOf('\n');
      if (i > 0) text = fromEnd ? text.slice(i + 1) : text.slice(0, i);
    }
    return { text, cut, size };
  }

  const mb = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)}MB`;

  function note(msg) {
    return `<div class="peek-note">${esc(msg)}</div>`;
  }

  // ---------- markdown ----------

  let mermaidReady = null;
  function loadMermaid() {
    mermaidReady ??= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `${P.assets ?? '/__peek__/'}lib/mermaid.js`;
      s.onload = () => {
        window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark() ? 'dark' : 'default', maxTextSize: 200000 });
        resolve(window.mermaid);
      };
      s.onerror = () => reject(new Error('mermaid failed to load'));
      document.head.append(s);
    });
    return mermaidReady;
  }

  const slug = (t) => t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

  async function markdown() {
    let { text, cut, size } = await fetchText();
    let front = cut ? note(`${mb(size)} 중 앞 ${mb(MAX_TEXT)}만 보여 줍니다`) : '';
    const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
    if (fm) {
      front += `<details class="front"><summary>front matter</summary><pre>${esc(fm[1])}</pre></details>`;
      text = text.slice(fm[0].length);
    }
    const html = window.marked.parse(text, { gfm: true, breaks: false });
    document.body.innerHTML = `<article class="md">${front}${html}</article>`;
    // The mobile CSP forbids a <base>; resolve local markdown links against the artifact folder.
    if (P.directory) {
      const base = new URL(P.directory, location.href);
      for (const el of document.querySelectorAll('.md [src], .md a[href]')) {
        const attr = el.hasAttribute('src') ? 'src' : 'href';
        const value = el.getAttribute(attr);
        if (!value || /^(?:[a-z][\w+.-]*:|[\/#])/i.test(value)) continue;
        try { el.setAttribute(attr, new URL(value, base).href); } catch { /* unreadable URL */ }
      }
    }
    const seen = new Map();
    for (const h of document.querySelectorAll('.md h1, .md h2, .md h3, .md h4, .md h5, .md h6')) {
      let id = slug(h.textContent);
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      if (n) id += `-${n}`;
      if (!h.id) h.id = id;
    }
    const diagrams = [];
    for (const code of document.querySelectorAll('pre > code')) {
      const lang = [...code.classList].find((c) => c.startsWith('language-'))?.slice(9);
      if (lang === 'mermaid') {
        const div = document.createElement('div');
        div.className = 'mermaid';
        div.textContent = code.textContent;
        code.parentElement.replaceWith(div);
        diagrams.push(div);
      } else if (lang && window.hljs?.getLanguage(lang)) {
        window.hljs.highlightElement(code);
      }
    }
    if (diagrams.length) {
      try {
        const m = await loadMermaid();
        await m.run({ nodes: diagrams, suppressErrors: true });
      } catch (e) {
        console.error('mermaid', e);
      }
    }
  }

  // ---------- text / code ----------

  let wrap = false;
  let textShown = false;
  async function text() {
    // Follow the end like `tail -f`: logs start at the bottom, any file stays there if you were there.
    const atBottom = textShown ? innerHeight + scrollY >= document.documentElement.scrollHeight - 40 : ext === 'log';
    textShown = true;
    const tail = ext === 'log';
    const got = await fetchText(MAX_TEXT, tail);
    let body = got.text;
    const cut = got.cut ? note(`${mb(got.size)} 중 ${tail ? '끝' : '앞'} ${mb(MAX_TEXT)}만 보여 줍니다`) : '';
    let lang = ext;
    if (ext === 'json' && body.length < 5e6) {
      try {
        body = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        // show as is
      }
    }
    if (ext === 'jsonl' || ext === 'ndjson') lang = 'json';
    if (ext === 'log' || ext === 'txt') lang = 'plaintext';
    const hl = window.hljs && body.length < 600000 && lang !== 'plaintext' && window.hljs.getLanguage(lang);
    const code = hl ? window.hljs.highlight(body, { language: lang, ignoreIllegals: true }).value : esc(body);
    const lines = body.split('\n').length;
    const gutter = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
    document.body.innerHTML = `${cut}<div class="code-bar"><button id="wrap">${wrap ? '줄바꿈 끄기' : '줄바꿈'}</button><span>${lines.toLocaleString()}줄</span></div>
      <div class="code${wrap ? ' wrap' : ''}"><pre class="gutter">${gutter}</pre><pre class="src hljs"><code>${code}</code></pre></div>`;
    document.getElementById('wrap').onclick = () => {
      wrap = !wrap;
      render();
    };
    if (atBottom) scrollTo(0, document.documentElement.scrollHeight);
    return atBottom;
  }

  // ---------- csv ----------

  async function csv() {
    const { text: body, cut, size } = await fetchText(MAX_CSV);
    const res = window.Papa.parse(body, { delimiter: ext === 'tsv' ? '\t' : '', skipEmptyLines: 'greedy' });
    const rows = res.data;
    if (!rows.length) {
      document.body.innerHTML = note('빈 파일입니다');
      return;
    }
    const [head, ...rest] = rows;
    const shown = rest.slice(0, MAX_ROWS);
    const th = `<tr><th class="n"></th>${head.map((c) => `<th title="${esc(c)}">${esc(c)}</th>`).join('')}</tr>`;
    const tr = shown.map((r, i) => `<tr><td class="n">${i + 1}</td>${r.map((c) => `<td title="${esc(c)}">${esc(c)}</td>`).join('')}</tr>`).join('');
    const more = rest.length > MAX_ROWS || cut
      ? note(`${cut ? `${mb(size)} 중 앞 ${mb(MAX_CSV)}, ` : ''}${rest.length.toLocaleString()}행 중 앞 ${Math.min(rest.length, MAX_ROWS).toLocaleString()}행만 보여 줍니다`)
      : '';
    document.body.innerHTML = `${more}<div class="table-wrap"><table class="grid"><thead>${th}</thead><tbody>${tr}</tbody></table></div>
      <div class="peek-foot">${rest.length.toLocaleString()}행 × ${head.length}열</div>`;
  }

  // ---------- media ----------

  let fit = true;
  function image() {
    document.body.innerHTML = `<div class="media ${fit ? 'fit' : 'actual'}"><img id="img" src="${bust()}" alt=""></div><div class="peek-foot" id="dims"></div>`;
    const img = document.getElementById('img');
    img.onload = () => {
      document.getElementById('dims').textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${fit ? '맞춤' : '실제 크기'} (클릭해서 전환)`;
    };
    img.onerror = () => {
      console.error(`peek: image failed to load: ${P.file}`);
      document.body.innerHTML = note('이미지를 읽지 못했습니다');
    };
    img.onclick = () => {
      fit = !fit;
      image();
    };
  }

  function media(tag) {
    const old = document.querySelector(tag);
    const t = old?.currentTime ?? 0;
    const playing = old && !old.paused;
    document.body.innerHTML = `<div class="media fit"><${tag} id="m" controls preload="metadata" playsinline src="${bust()}"></${tag}></div>`;
    const el = document.getElementById('m');
    el.addEventListener('loadedmetadata', () => {
      if (t) el.currentTime = t;
      if (playing) el.play().catch(() => {});
    }, { once: true });
    el.addEventListener('error', () => {
      console.error(`peek: ${tag} cannot play: ${P.file} (${el.error?.message || `code ${el.error?.code}`})`);
      document.body.insertAdjacentHTML('afterbegin', note('이 파일은 여기서 재생할 수 없습니다(코덱 미지원일 수 있음). 위쪽 "기본 앱으로 열기"를 쓰세요.'));
    }, { once: true });
  }

  async function other() {
    let size = '';
    try {
      const r = await fetch(SRC, { method: 'HEAD', cache: 'no-store' });
      const n = Number(r.headers.get('content-length'));
      if (n) size = n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
    } catch {
      // size stays unknown
    }
    document.body.innerHTML = `<div class="unsupported"><div class="u-name">${esc(P.name)}</div><div>${esc(size)}</div>
      <div>이 형식은 미리보기를 지원하지 않습니다. 위쪽 "기본 앱으로 열기"를 쓰세요.</div></div>`;
  }

  // ---------- diff of two revisions ----------

  async function diff() {
    const [a, b] = await Promise.all([fetchText(MAX_TEXT, false, `/${P.diff.a}`), fetchText(MAX_TEXT, false, `/${P.diff.b}`)]);
    const parts = window.Diff.diffLines(a.text, b.text);
    let la = 0;
    let lb = 0;
    let added = 0;
    let removed = 0;
    const rows = [];
    const CONTEXT = 3;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const lines = p.value.replace(/\n$/, '').split('\n');
      if (p.added || p.removed) {
        for (const l of lines) {
          if (p.added) rows.push(`<tr class="add"><td class="n"></td><td class="n">${++lb}</td><td class="s">+</td><td>${esc(l)}</td></tr>`);
          else rows.push(`<tr class="del"><td class="n">${++la}</td><td class="n"></td><td class="s">-</td><td>${esc(l)}</td></tr>`);
        }
        if (p.added) added += lines.length;
        else removed += lines.length;
        continue;
      }
      // unchanged: keep a little context around changes, fold the rest
      const first = i === 0;
      const last = i === parts.length - 1;
      const head = first ? [] : lines.slice(0, CONTEXT);
      const tail = last ? [] : lines.slice(Math.max(head.length, lines.length - CONTEXT));
      const hidden = lines.length - head.length - tail.length;
      for (const l of head) rows.push(`<tr><td class="n">${++la}</td><td class="n">${++lb}</td><td class="s"></td><td>${esc(l)}</td></tr>`);
      if (hidden > 0) {
        la += hidden;
        lb += hidden;
        rows.push(`<tr class="fold"><td colspan="4">… 같은 줄 ${hidden.toLocaleString()}개 …</td></tr>`);
      }
      for (const l of tail) rows.push(`<tr><td class="n">${++la}</td><td class="n">${++lb}</td><td class="s"></td><td>${esc(l)}</td></tr>`);
    }
    const label = (r) => (r ? `r${r}` : '지금');
    const partial = a.cut || b.cut;
    const cut = partial ? note(`파일이 커서 앞 ${mb(MAX_TEXT)}만 비교합니다`) : '';
    const same = partial ? `앞 ${mb(MAX_TEXT)}는 두 버전이 같습니다` : '두 버전의 내용이 같습니다';
    document.body.innerHTML = `${cut}<div class="code-bar"><span><b>${label(P.diff.ra)}</b> → <b>${label(P.diff.rb)}</b></span>
      <span class="plus">+${added.toLocaleString()}</span><span class="minus">−${removed.toLocaleString()}</span></div>
      ${added || removed ? `<table class="diff"><tbody>${rows.join('')}</tbody></table>` : note(same)}`;
  }

  const RENDER = {
    diff,
    markdown,
    text,
    csv,
    image,
    video: () => media('video'),
    audio: () => media('audio'),
    other,
  };

  async function render() {
    const x = scrollX;
    const y = scrollY;
    try {
      const keptBottom = await (RENDER[P.kind] ?? other)();
      if (!keptBottom) scrollTo(x, y);
    } catch (e) {
      console.error(`peek: cannot render ${P.file}: ${e.message}`);
      document.body.innerHTML = note(`읽지 못했습니다: ${e.message}`);
    }
  }

  // Links inside markdown: local files open in the viewer, others behave normally.
  document.addEventListener('click', (e) => {
    if (P.content) return;
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented) return;
    const url = new URL(a.getAttribute('href'), document.baseURI);
    if (url.origin !== location.origin || url.pathname.startsWith('/__peek__/')) return;
    if (url.pathname === location.pathname && url.hash) return;
    const rel = decodeURIComponent(url.pathname.slice(1));
    if (/\.(html?|xhtml|pdf)$/i.test(rel)) return;
    e.preventDefault();
    location.href = `/__peek__/view?f=${encodeURIComponent(rel)}${url.hash}`;
  });

  window.__peekRefresh = render;
  document.addEventListener('DOMContentLoaded', render);
})();
