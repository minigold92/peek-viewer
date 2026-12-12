import fs from 'node:fs';
import path from 'node:path';

const IGNORED = /(^|[\\/])(\.[^\\/]*|node_modules)([\\/]|$)/;

/**
 * Watches the shown item: its folder (recursively, for linked assets) plus a stat poll of
 * the file itself, which also catches delete-and-recreate saves and network drives.
 */
export class Watcher {
  constructor(onChange, ignore = () => false) {
    this.onChange = onChange;
    this.ignore = ignore;
    this.fsw = null;
    this.poll = null;
    this.timer = null;
    this.sig = null;
  }

  watch(item) {
    this.stop();
    if (!item?.path) return;
    const fire = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.sig = this.signature(item.path);
        this.onChange(item);
      }, 250);
    };
    try {
      this.fsw = fs.watch(item.root, { recursive: true }, (_ev, name) => {
        if (name && (IGNORED.test(String(name)) || this.ignore(path.join(item.root, String(name))))) return;
        fire();
      });
      this.fsw.on('error', () => {});
    } catch {
      // folder gone or not watchable: the poll still works
    }
    this.sig = this.signature(item.path);
    this.poll = setInterval(() => {
      const sig = this.signature(item.path);
      if (sig !== this.sig) {
        this.sig = sig;
        fire();
      }
    }, 1000);
  }

  signature(file) {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'missing';
    }
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.fsw?.close();
    this.fsw = null;
    this.poll = null;
  }
}

export function isInside(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
