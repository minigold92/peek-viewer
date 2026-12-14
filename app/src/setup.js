import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = process.platform === 'win32' ? 'peek.exe' : 'peek';

export function bundledCli(app) {
  if (app.isPackaged) return path.join(process.resourcesPath, 'bin', exe);
  return path.join(appDir, 'resources', 'bin', `${process.platform}-${process.arch}`, exe);
}

function bundledSkill(app) {
  return app.isPackaged ? path.join(process.resourcesPath, 'skill', 'SKILL.md') : path.join(appDir, '..', 'skill', 'peek', 'SKILL.md');
}

/** Where the launcher (CLI) should start the app from. */
export function appLaunchPath() {
  if (process.platform === 'darwin') {
    const bundle = path.resolve(process.execPath, '..', '..', '..');
    return bundle.endsWith('.app') ? bundle : process.execPath;
  }
  return process.execPath;
}

async function installCliMac(src) {
  const dir = path.join(os.homedir(), '.local', 'bin');
  const dest = path.join(dir, 'peek');
  fs.mkdirSync(dir, { recursive: true });
  const st = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (st && !st.isSymbolicLink()) return { ok: false, path: dest, message: `${dest} 에 다른 파일이 있어 건드리지 않았습니다` };
  if (st) fs.unlinkSync(dest);
  fs.symlinkSync(src, dest);
  let onPath = true;
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const { stdout } = await run(shell, ['-ilc', 'command -v peek'], { timeout: 5000 });
    onPath = stdout.trim() === dest;
  } catch {
    onPath = false;
  }
  return { ok: true, path: dest, message: onPath ? null : `PATH에 ${dir} 를 추가해야 터미널에서 peek 를 쓸 수 있습니다` };
}

async function installCliWindows(src) {
  const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'peek', 'bin');
  const dest = path.join(dir, exe);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(src, dest);
  const ps = (cmd) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { env: { ...process.env, PEEK_BIN: dir }, timeout: 15000, windowsHide: true });
  const { stdout } = await ps("[Environment]::GetEnvironmentVariable('Path','User')");
  const parts = stdout.trim().split(';').filter(Boolean);
  if (!parts.some((p) => p.replace(/\\+$/, '').toLowerCase() === dir.toLowerCase())) {
    await ps("$p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { $p = $p.TrimEnd(';') + ';' } [Environment]::SetEnvironmentVariable('Path', $p + $env:PEEK_BIN, 'User')");
    return { ok: true, path: dest, message: '새로 연 터미널부터 peek 를 쓸 수 있습니다' };
  }
  return { ok: true, path: dest, message: null };
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
// SKILL.md as shipped by releases that did not record what they installed (0.3.0, 0.4.0): still ours to replace.
const SHIPPED = new Set([
  'c5a44c3cd6c9c16e0f684bd3051557ae5e3d40bf8f6c7e3e16b7fe29052ce600',
  '900f38fb2905345e39b89c1253ebf1cd84dd26e387734c53e9c6a5317ab5bf92',
]);
const kept = { ok: true, kept: true, message: '수정된 SKILL.md는 덮어쓰지 않았습니다' };
const inspect = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

// Never follow an agent's symlink (including a link in one of the parent directories).
function skillFolder(home, agent, create) {
  let dir = home;
  for (const part of [agent, 'skills']) {
    dir = path.join(dir, part);
    const st = inspect(dir);
    if (st && !st.isDirectory()) return null;
    if (!st) {
      if (!create) return undefined;
      fs.mkdirSync(dir);
    }
  }
  return dir;
}

export function installSkill(src, settings, home) {
  home = fs.realpathSync.native(home);
  const shared = skillFolder(home, '.agents', true);
  if (!shared) return kept;
  const content = fs.readFileSync(src);
  const bundled = hash(content);
  const paths = [];
  const install = (dir, key) => {
    const folder = inspect(dir);
    if (folder && !folder.isDirectory()) return false;
    if (!folder) fs.mkdirSync(dir);
    const dest = path.join(dir, 'SKILL.md');
    const st = inspect(dest);
    if (st && !st.isFile()) return false;
    const current = st && hash(fs.readFileSync(dest));
    if (current !== bundled) {
      if (st && current !== settings[key] && !SHIPPED.has(current)) return false;
      const tmp = path.join(dir, `.peek-${randomUUID()}.tmp`);
      fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
      try {
        // Do not replace a file created or edited while the temporary copy was being written.
        const now = inspect(dest);
        if (now?.dev !== st?.dev || now?.ino !== st?.ino || now?.ctimeMs !== st?.ctimeMs) return false;
        fs.renameSync(tmp, dest);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    settings[key] = bundled;
    paths.push(dir);
    return true;
  };

  const primary = path.join(shared, 'peek');
  if (!install(primary, 'skillHash')) return kept;
  const claude = skillFolder(home, '.claude', false);
  if (claude === null) return kept;
  if (claude) {
    const link = path.join(claude, 'peek');
    if (process.platform === 'win32') {
      if (!install(link, 'claudeSkillHash')) return kept;
    } else {
      const st = inspect(link);
      if (!st) fs.symlinkSync(path.relative(claude, primary), link);
      else if (!st.isSymbolicLink() || path.resolve(claude, fs.readlinkSync(link)) !== primary) return kept;
      paths.push(link);
    }
  }
  return { ok: true, paths };
}

/** Put the CLI on PATH and the agent skill in the shared skill folders. */
export async function runSetup(app, settings) {
  const report = { cli: null, skill: null };
  const cli = bundledCli(app);
  if (process.platform === 'darwin' && /^\/Volumes\/|\/AppTranslocation\//.test(process.execPath)) {
    report.cli = { ok: false, message: 'peek 앱을 응용 프로그램(Applications) 폴더로 옮긴 뒤 다시 실행하세요' };
    return report;
  }
  try {
    if (!fs.existsSync(cli)) throw new Error(`CLI가 앱에 없습니다: ${cli}`);
    if (process.platform === 'darwin') report.cli = await installCliMac(cli);
    else if (process.platform === 'win32') report.cli = await installCliWindows(cli);
    else report.cli = { ok: false, message: '이 OS에서는 CLI 자동 설치를 지원하지 않습니다' };
  } catch (e) {
    report.cli = { ok: false, message: String(e.message ?? e) };
  }
  try {
    report.skill = installSkill(bundledSkill(app), settings, os.homedir());
  } catch (e) {
    report.skill = { ok: false, message: String(e.message ?? e) };
  }
  return report;
}
