import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extOf, kindOfFile } from './kinds.js';

const MAX_ITEMS = 300;
const KEEP_REVISIONS = 10;
const MAX_SNAPSHOT = 25 * 1024 * 1024;
const KINDS = new Set(['omp', 'claude', 'codex', 'terminal', 'cli', 'custom', 'manual']);

export class PeekError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const str = (v, max = 300) => (typeof v === 'string' && v ? v.slice(0, max) : null);

/** Content signature of a file: changes when the agent rewrites it. */
export function signature(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/** Normalise the session object the CLI sends (DESIGN.md 7.1). */
export function normaliseSession(s) {
  const o = s && typeof s === 'object' ? s : {};
  const a = o.agent && typeof o.agent === 'object' ? o.agent : {};
  const kind = KINDS.has(a.kind) ? a.kind : 'cli';
  const cwd = str(o.cwd, 4096);
  const project = str(o.project) ?? (cwd ? path.basename(cwd) : null);
  return {
    id: str(o.id, 512) ?? 'unknown',
    name: str(o.name) ?? project ?? 'unknown',
    kind,
    label: str(a.label, 80) ?? kind,
    project,
    place: str(a.place, 120) ?? str(a.terminal, 80),
    terminal: str(a.terminal, 80),
    agentSession: str(a.session_id, 200),
    cwd,
  };
}

/** Items, sessions, revisions, notes and settings. Persists to <home>/state.json and notes.jsonl. */
export class Store extends EventEmitter {
  constructor(home) {
    super();
    this.home = home;
    this.stateFile = path.join(home, 'state.json');
    this.notesFile = path.join(home, 'notes.jsonl');
    this.revDir = path.join(home, 'revisions');
    this.items = [];
    this.sessions = new Map();
    this.notes = [];
    this.settings = { bounds: null, alwaysOnTop: false, lockView: false, setupVersion: null, sidebar: true };
    this.view = null;
    this.saveTimer = null;
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (Array.isArray(data.items)) {
        this.items = data.items.filter((i) => i && typeof i.id === 'string' && (i.path || i.url));
        for (const i of this.items) {
          if (typeof i.session === 'object' && i.session) i.session = i.session.id ?? 'unknown'; // v0.1 state
          i.revisions ??= [{ rev: i.revision ?? 1, at: i.updated ?? i.added, file: null }];
        }
      }
      for (const s of Array.isArray(data.sessions) ? data.sessions : []) if (s?.id) this.sessions.set(s.id, s);
      if (data.settings) Object.assign(this.settings, data.settings);
      if (data.view && typeof data.view === 'object') this.view = data.view;
    } catch {
      // first run or unreadable state: start empty
    }
    for (const i of this.items) {
      if (!this.sessions.has(i.session)) this.sessions.set(i.session, { ...normaliseSession({ id: i.session }), lastActive: i.updated });
    }
    try {
      for (const line of fs.readFileSync(this.notesFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          this.notes.push(JSON.parse(line));
        } catch {
          // skip a torn line
        }
      }
    } catch {
      // no notes yet
    }
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 300);
  }

  flush() {
    clearTimeout(this.saveTimer);
    const used = new Set(this.items.map((i) => i.session));
    const data = {
      items: this.items,
      sessions: [...this.sessions.values()].filter((s) => used.has(s.id)),
      settings: this.settings,
      view: this.view,
    };
    const tmp = `${this.stateFile}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, this.stateFile);
    } catch (e) {
      console.error('peek: saving state failed', e);
    }
  }

  changed() {
    this.save();
    this.emit('change');
  }

  get(id) {
    return (id && this.items.find((i) => i.id === id)) ?? null;
  }

  /** Exact id, or a unique prefix of at least 4 characters. */
  find(id) {
    if (!id) return null;
    const exact = this.get(id);
    if (exact) return exact;
    if (id.length < 4) return null;
    const hits = this.items.filter((i) => i.id.startsWith(id));
    if (hits.length > 1) throw new PeekError('bad_request', `ambiguous id ${id}`);
    return hits[0] ?? null;
  }

  touchSession(session) {
    const now = new Date().toISOString();
    this.sessions.set(session.id, { ...(this.sessions.get(session.id) ?? {}), ...session, lastActive: now });
  }

  /**
   * Add or refresh an item for a path or URL. A file gets a new revision only when its content
   * changed since the last one. Returns { item, isNew, changed }.
   */
  upsert({ path: file, url, title, session, root }) {
    this.touchSession(session);
    const key = file ?? url;
    let item = this.items.find((i) => (i.path ?? i.url) === key);
    const now = new Date().toISOString();
    if (!item) {
      item = {
        id: crypto.randomBytes(8).toString('hex'),
        path: file ?? null,
        url: url ?? null,
        kind: file ? kindOfFile(file) : 'url',
        title: title || (file ? path.basename(file) : url),
        session: session.id,
        root: file ? root : null,
        added: now,
        updated: now,
        revision: 0,
        revisions: [],
        sig: null,
        pinned: false,
        unread: false,
      };
      this.items.unshift(item);
      if (file) this.addRevision(item);
      else {
        item.revision = 1;
        item.revisions.push({ rev: 1, at: now, file: null });
      }
      this.prune();
      return { item, isNew: true, changed: true };
    }
    item.updated = now;
    item.session = session.id;
    if (title) item.title = title;
    let changed = false;
    if (file) {
      item.root = root;
      item.kind = kindOfFile(file);
      changed = this.addRevision(item);
    }
    this.items.splice(this.items.indexOf(item), 1);
    this.items.unshift(item);
    return { item, isNew: false, changed };
  }

  /** Record a new revision if the file changed; keeps a copy so older revisions stay viewable. */
  addRevision(item) {
    const sig = signature(item.path);
    if (!sig || sig === item.sig) return false;
    item.sig = sig;
    item.revision += 1;
    item.updated = new Date().toISOString();
    let copy = null;
    try {
      if (fs.statSync(item.path).size <= MAX_SNAPSHOT) {
        const dir = path.join(this.revDir, item.id);
        fs.mkdirSync(dir, { recursive: true });
        const ext = extOf(item.path);
        copy = path.join(dir, `${item.revision}${ext ? `.${ext}` : ''}`);
        fs.copyFileSync(item.path, copy);
      }
    } catch (e) {
      console.error('peek: keeping a revision failed', e);
      copy = null;
    }
    item.revisions.push({ rev: item.revision, at: item.updated, file: copy });
    const kept = item.revisions.filter((r) => r.file);
    for (const r of kept.slice(0, Math.max(0, kept.length - KEEP_REVISIONS))) {
      try {
        fs.unlinkSync(r.file);
      } catch {
        // already gone
      }
      r.file = null;
    }
    if (item.revisions.length > 50) {
      for (const r of item.revisions.splice(0, item.revisions.length - 50)) {
        if (r.file) fs.rmSync(r.file, { force: true });
      }
    }
    return true;
  }

  revisionFile(item, rev) {
    const r = item.revisions.find((x) => x.rev === rev);
    return r?.file && fs.existsSync(r.file) ? r.file : null;
  }

  prune() {
    if (this.items.length <= MAX_ITEMS) return;
    const shown = new Set([this.view?.left?.id, this.view?.right?.id]);
    let unpinned = 0;
    const keep = [];
    for (const i of this.items) {
      if (i.pinned || shown.has(i.id) || unpinned++ < MAX_ITEMS) keep.push(i);
      else this.dropRevisions(i);
    }
    this.items = keep;
  }

  dropRevisions(item) {
    fs.rmSync(path.join(this.revDir, item.id), { recursive: true, force: true });
  }

  remove(id) {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return;
    this.dropRevisions(this.items[i]);
    this.items.splice(i, 1);
  }

  addNote(item, text, revision = item.revision) {
    const last = this.notes.at(-1);
    const note = {
      note_id: crypto.randomBytes(6).toString('hex'),
      artifact_id: item.id,
      path: item.path ?? item.url,
      revision,
      session: item.session ?? null,
      text,
      created: new Date().toISOString(),
      cursor: (last?.cursor ?? 0) + 1,
    };
    try {
      fs.appendFileSync(this.notesFile, `${JSON.stringify(note)}\n`);
    } catch (e) {
      throw new PeekError('internal', `메모를 저장하지 못했습니다: ${e.message}`);
    }
    this.notes.push(note);
    this.emit('note', note);
    return note;
  }

  notesFor({ id, session, after = 0 }) {
    return this.notes.filter(
      (n) => n.cursor > after && (!id || n.artifact_id === id) && (!session || n.session === session),
    );
  }

  lastCursor() {
    return this.notes.at(-1)?.cursor ?? 0;
  }
}
