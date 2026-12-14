import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const MAX_REQUEST = 1 << 20;

export function peekHome(app) {
  return process.env.PEEK_HOME ? path.resolve(process.env.PEEK_HOME) : path.join(app.getPath('appData'), 'peek');
}

/**
 * Where the CLI connects. Windows pipe names are global, so each start picks an unguessable
 * name (published only in the user's own <home>/endpoint); the CLI also checks the pipe's owner.
 */
export function endpointFor(home) {
  const hash = crypto.createHash('sha1').update(home.toLowerCase()).digest('hex').slice(0, 8);
  if (process.platform === 'win32') {
    const user = (os.userInfo().username || 'user').replace(/[^A-Za-z0-9_.-]/g, '_');
    return `\\\\.\\pipe\\peek-${user}-${crypto.randomBytes(12).toString('hex')}`;
  }
  const sock = path.join(home, 'peek.sock');
  // sun_path is 104 bytes on macOS
  return Buffer.byteLength(sock) < 100 ? sock : path.join(os.tmpdir(), `peek-${hash}.sock`);
}

/** Read <home>/token, creating it (0600) on first run. */
export function ensureToken(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch {
    // create below
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

/**
 * One JSON request line per connection, one JSON response line, then close.
 * handlers[cmd](args, { signal }) returns the result or throws an Error with .code.
 */
export function startIpcServer({ endpoint, token, handlers, version }) {
  const expected = Buffer.from(token);
  const tokenOk = (t) => {
    if (typeof t !== 'string') return false;
    const got = Buffer.from(t);
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };

  if (process.platform !== 'win32') {
    try {
      fs.unlinkSync(endpoint);
    } catch {
      // no stale socket
    }
  }

  const server = net.createServer((sock) => {
    const abort = new AbortController();
    const chunks = [];
    let size = 0;
    let started = false;
    sock.on('error', () => {});
    sock.setTimeout(15000, () => {
      if (!started) sock.destroy(); // a client that never finishes its request line
    });
    sock.on('close', () => abort.abort());
    const send = (obj) => {
      if (!sock.destroyed) sock.end(`${JSON.stringify({ ...obj, app_version: version })}\n`);
    };
    sock.on('data', async (chunk) => {
      if (started) return;
      const nl = chunk.indexOf(0x0a);
      chunks.push(nl < 0 ? chunk : chunk.subarray(0, nl));
      size += nl < 0 ? chunk.length : nl;
      if (size > MAX_REQUEST) {
        started = true;
        return send({ id: null, ok: false, error: { code: 'bad_request', message: 'request too large' } });
      }
      if (nl < 0) return;
      started = true;
      sock.setTimeout(0);
      let req;
      try {
        req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send({ id: null, ok: false, error: { code: 'bad_request', message: 'invalid JSON' } });
      }
      const id = req?.id ?? null;
      if (!tokenOk(req?.token)) return send({ id, ok: false, error: { code: 'unauthorized', message: 'bad token' } });
      const handler = Object.hasOwn(handlers, req.cmd) ? handlers[req.cmd] : null;
      if (!handler) return send({ id, ok: false, error: { code: 'bad_request', message: `unknown command ${req.cmd}` } });
      try {
        const result = await handler(req.args && typeof req.args === 'object' ? req.args : {}, { signal: abort.signal });
        send({ id, ok: true, result: result ?? {} });
      } catch (e) {
        const code = typeof e?.code === 'string' && /^[a-z_]+$/.test(e.code) ? e.code : 'internal';
        if (code === 'internal') console.error('peek: command failed', req.cmd, e);
        send({ id, ok: false, error: { code, message: String(e?.message ?? e) } });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      if (process.platform !== 'win32') fs.chmodSync(endpoint, 0o600);
      resolve(server);
    });
  });
}
