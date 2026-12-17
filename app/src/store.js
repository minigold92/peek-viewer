import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { entryFile, openCheckedSync, pinEntry } from './artifact.js';
import { extOf, kindOfFile } from './kinds.js';

const SCHEMA = 1;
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

// Copy from the descriptor we validated. Bound both memory and bytes even if a writer appends.
function snapshot(found, destination) {
  const input = openCheckedSync(found);
  try {
    const output = fs.openSync(destination, 'wx', 0o600);
    let complete = false;
    try {
      const buf = Buffer.allocUnsafe(Math.min(found.size, 128 * 1024));
      let remaining = found.size;
      while (remaining > 0) {
        const read = fs.readSync(input, buf, 0, Math.min(remaining, buf.length));
        if (!read) throw new Error('file truncated during snapshot');
        for (let offset = 0; offset < read;) offset += fs.writeSync(output, buf, offset, read - offset);
        remaining -= read;
      }
      complete = true;
    } finally {
      fs.closeSync(output);
      if (!complete) fs.unlinkSync(destination);
    }
  } finally {
    fs.closeSync(input);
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
    title: str(o.title, 160),
    kind,
    label: str(a.label, 80) ?? kind,
    project,
    place: str(a.place, 120) ?? str(a.terminal, 80),
    terminal: str(a.terminal, 80),
    agentSession: str(a.session_id, 200),
    cwd,
  };
}

/**
 * The line that tells sessions apart in the list: a name the person chose (`--session`), else the title the
 * agent keeps for its session (omp, Codex), else a Herdr tab the person named, else the project folder.
 */
export function sessionTitle(s) {
  const own = s.name && s.name !== 'unknown' && !s.name.startsWith(`${s.label} · `) && s.name !== s.project ? s.name : null;
  const tab = s.place?.includes(' / ') ? s.place.split(' / ').pop().trim() : null;
  const namedTab = tab && !/^\d+$/.test(tab) && tab !== s.project ? tab : null;
  return own ?? s.title ?? namedTab ?? s.project ?? s.label ?? '?';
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
    this.settings = { bounds: null, alwaysOnTop: false, lockView: false, setupVersion: null, sidebar: true, updateCheck: true };
    this.view = null;
    this.saveTimer = null;
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (data.schema > SCHEMA) {
        const backup = `${this.stateFile}.bak-newer`;
        console.warn(`peek: state schema ${data.schema} is newer than ${SCHEMA}; keeping ${backup}`);
        try {
          fs.copyFileSync(this.stateFile, backup, fs.constants.COPYFILE_EXCL);
        } catch (e) {
          if (e.code !== 'EEXIST') {
            console.warn('peek: cannot back up newer state; leaving it untouched', e);
            this.readOnly = true;
          }
        }
      }
      if (Array.isArray(data.items)) {
        this.items = data.items.filter((i) => i && typeof i.id === 'string' && (i.path || i.url));
        for (const i of this.items) {
          if (typeof i.session === 'object' && i.session) i.session = i.session.id ?? 'unknown'; // v0.1 state
          if (!Array.isArray(i.revisions)) i.revisions = [{ rev: i.revision ?? 1, at: i.updated ?? i.added, file: null }];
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
    if (this.readOnly) return;
    const used = new Set(this.items.map((i) => i.session));
    const data = {
      schema: SCHEMA,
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
      if (file) {
        pinEntry(item);
        this.addRevision(item);
      } else {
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
      if (root !== item.root) delete item.realRoot;
      item.root = root;
      item.kind = kindOfFile(file);
      pinEntry(item);
      changed = this.addRevision(item);
    }
    this.items.splice(this.items.indexOf(item), 1);
    this.items.unshift(item);
    return { item, isNew: false, changed };
  }

  /** Record a new revision if the file changed; keeps a copy so older revisions stay viewable. */
  addRevision(item) {
    let found;
    try {
      found = entryFile(item);
    } catch {
      return false; // missing, replaced by a disallowed link, or no longer a regular file
    }
    const sig = `${found.stat.mtimeMs}:${found.size}`;
    if (sig === item.sig) return false;
    item.sig = sig;
    item.revision += 1;
    item.updated = new Date().toISOString();
    let copy = null;
    try {
      if (found.size <= MAX_SNAPSHOT) {
        copy = this.snapshotPath(item, item.revision);
        fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
        if (fs.realpathSync.native(path.dirname(copy)) !== path.dirname(copy)) throw new Error('invalid revision folder');
        snapshot(found, copy);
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

  snapshotPath(item, rev) {
    if (!/^[a-f0-9]+$/.test(item.id) || !Number.isSafeInteger(rev) || rev < 1) throw new Error('invalid revision');
    const ext = extOf(item.path);
    return path.join(fs.realpathSync.native(this.home), 'revisions', item.id, `${rev}${ext ? `.${ext}` : ''}`);
  }

  revisionFile(item, rev) {
    const r = item.revisions.find((x) => x.rev === rev);
    if (!r?.file) return null;
    try {
      const file = this.snapshotPath(item, rev);
      if (fs.realpathSync.native(file) !== file || (r.file !== file && fs.realpathSync.native(r.file) !== file)) return null;
      const stat = fs.lstatSync(file);
      return stat.isFile() ? { file, stat, size: stat.size } : null;
    } catch {
      return null;
    }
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
