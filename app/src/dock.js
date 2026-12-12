import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// ---------- macOS: CGWindowList for frames (no permission), System Events to resize (Accessibility) ----------

const MAC_FIND = `
ObjC.import('CoreGraphics');
function run(argv) {
  const want = argv[0].toLowerCase();
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID)));
  const w = list.filter((x) => x.kCGWindowLayer === 0 && String(x.kCGWindowOwnerName || '').toLowerCase() === want)
    .sort((a, b) => b.kCGWindowBounds.Width * b.kCGWindowBounds.Height - a.kCGWindowBounds.Width * a.kCGWindowBounds.Height)[0];
  if (!w) return 'null';
  const b = w.kCGWindowBounds;
  return JSON.stringify({ pid: w.kCGWindowOwnerPID, x: b.X, y: b.Y, width: b.Width, height: b.Height });
}`;

// A full-screen window can't be resized, so it leaves full screen first (undock puts it back).
const MAC_MOVE = `
on run argv
  set {p, x, y, w, h} to argv
  tell application "System Events"
    tell (first process whose unix id is (p as integer))
      set win to window 1
      if value of attribute "AXFullScreen" of win is true then
        set value of attribute "AXFullScreen" of win to false
        delay 1
      end if
      set position of win to {x as integer, y as integer}
      set size of win to {w as integer, h as integer}
    end tell
  end tell
end run`;

// Frame through Accessibility (works without Screen Recording, which CGWindowList needs for other apps).
const MAC_FRAME = `
on run argv
  set n to item 1 of argv
  tell application "System Events"
    set p to first process whose name is n
    set {x, y} to position of window 1 of p
    set {w, h} to size of window 1 of p
    return (unix id of p as text) & " " & x & " " & y & " " & w & " " & h
  end tell
end run`;

const MAC_FULLSCREEN = `
on run argv
  set {p, v} to argv
  tell application "System Events"
    tell (first process whose unix id is (p as integer))
      if v is "get" then return (value of attribute "AXFullScreen" of window 1) as text
      set value of attribute "AXFullScreen" of window 1 to (v is "true")
      return v
    end tell
  end tell
end run`;

// ---------- Windows: user32 through PowerShell (no permission needed) ----------

const WIN_PRELUDE = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class PeekWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
}
'@
[void][PeekWin]::SetProcessDPIAware()
$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*$env:PEEK_APP*" -or $_.MainWindowTitle -like "*$env:PEEK_APP*") } | Select-Object -First 1
if (-not $p) { 'null'; exit }
$h = $p.MainWindowHandle
`;
const WIN_FIND = `${WIN_PRELUDE}
$r = New-Object PeekWin+RECT
[void][PeekWin]::GetWindowRect($h, [ref]$r)
@{ pid = $p.Id; x = $r.L; y = $r.T; width = $r.R - $r.L; height = $r.B - $r.T } | ConvertTo-Json -Compress`;
const WIN_MOVE = `${WIN_PRELUDE}
[void][PeekWin]::ShowWindow($h, 9)
[void][PeekWin]::MoveWindow($h, [int]$env:PEEK_X, [int]$env:PEEK_Y, [int]$env:PEEK_W, [int]$env:PEEK_H, $true)
'ok'`;

const ps = (script, env) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
  env: { ...process.env, ...env },
  timeout: 8000,
  windowsHide: true,
});

/**
 * Docks the peek window beside another app's window (Herdr by default): peek takes the right
 * (or left) part of that window's screen and the other window is narrowed to make room. If it can't
 * be resized (macOS needs Accessibility permission), peek sits on top of its edge instead.
 */
export class Docker {
  constructor(screen, systemPreferences) {
    this.screen = screen;
    this.prefs = systemPreferences;
    this.state = null; // { pid, original } of the window we narrowed
  }

  /** macOS: moving other apps' windows needs Accessibility. prompt=true opens the system dialog. */
  trusted(prompt = false) {
    if (process.platform !== 'darwin') return true;
    return this.prefs.isTrustedAccessibilityClient(prompt);
  }

  /** Frame of the app's main window in screen DIP, or null. */
  async find(appName) {
    try {
      if (process.platform === 'darwin') {
        if (this.trusted()) {
          const { stdout } = await run('osascript', ['-e', MAC_FRAME, appName], { timeout: 6000 });
          const [pid, x, y, width, height] = stdout.trim().split(/\s+/).map(Number);
          if ([pid, x, y, width, height].every(Number.isFinite)) return { pid, x, y, width, height };
        }
        const { stdout } = await run('osascript', ['-l', 'JavaScript', '-e', MAC_FIND, appName], { timeout: 5000 });
        return JSON.parse(stdout.trim());
      }
      if (process.platform === 'win32') {
        const { stdout } = await ps(WIN_FIND, { PEEK_APP: appName });
        const r = JSON.parse(stdout.trim());
        if (!r) return null;
        return { pid: r.pid, ...this.screen.screenToDipRect(null, { x: r.x, y: r.y, width: r.width, height: r.height }) };
      }
    } catch (e) {
      console.error('peek: finding the window failed', e.message);
    }
    return null;
  }

  /** macOS: whether the app's window is in full screen (null when it can't be told). */
  async fullScreen(pid, set = null) {
    if (process.platform !== 'darwin') return null;
    try {
      const { stdout } = await run('osascript', ['-e', MAC_FULLSCREEN, String(pid), set === null ? 'get' : String(set)], { timeout: 6000 });
      return stdout.trim() === 'true';
    } catch {
      return null;
    }
  }

  /** Move/resize the app's window (DIP), then check it took. Returns false when not allowed or not possible. */
  async move(appName, pid, f) {
    try {
      if (process.platform === 'darwin') {
        await run('osascript', ['-e', MAC_MOVE, String(pid), String(f.x), String(f.y), String(f.width), String(f.height)], { timeout: 8000 });
        const now = await this.find(appName);
        return Boolean(now) && Math.abs(now.width - f.width) <= 8 && Math.abs(now.x - f.x) <= 8;
      }
      if (process.platform === 'win32') {
        const p = this.screen.dipToScreenRect(null, f);
        const { stdout } = await ps(WIN_MOVE, { PEEK_APP: appName, PEEK_X: p.x, PEEK_Y: p.y, PEEK_W: p.width, PEEK_H: p.height });
        return stdout.trim() === 'ok';
      }
    } catch (e) {
      console.error('peek: moving the window failed', e.message);
    }
    return false;
  }

  /**
   * Where peek and the other window go. Returns { bounds, overlapBounds, next } — next is the
   * other window's new frame, or null when there is room already (or no window was found).
   */
  layout(target, { side = 'right', ratio = 0.4, fullScreen = false } = {}) {
    const display = target ? this.screen.getDisplayMatching(target) : this.screen.getDisplayNearestPoint(this.screen.getCursorScreenPoint());
    const wa = display.workArea;
    const width = Math.round(Math.min(Math.max(wa.width * ratio, 480), wa.width - 480));
    const peekX = side === 'left' ? wa.x : wa.x + wa.width - width;
    if (!target) return { bounds: { x: peekX, y: wa.y, width, height: wa.height }, next: null, found: false };
    const overlapBounds = { x: peekX, y: target.y, width, height: target.height };
    const tRight = target.x + target.width;
    const roomRight = wa.x + wa.width - tRight;
    const roomLeft = target.x - wa.x;
    if (!fullScreen && (side === 'left' ? roomLeft : roomRight) >= 480) {
      // already space beside it: fill that space, matching its height
      const bounds = side === 'left'
        ? { x: wa.x, y: target.y, width: roomLeft, height: target.height }
        : { x: tRight, y: target.y, width: roomRight, height: target.height };
      return { bounds, next: null, found: true, overlapBounds };
    }
    const next = side === 'left'
      ? { x: wa.x + width, y: target.y, width: Math.max(600, tRight - (wa.x + width)), height: target.height }
      : { x: target.x, y: target.y, width: Math.max(600, peekX - target.x), height: target.height };
    if (fullScreen) {
      // out of full screen it gets the work area (below the menu bar), not the whole display
      next.y = wa.y;
      next.height = wa.height;
    }
    return { bounds: { x: peekX, y: next.y, width, height: next.height }, next, found: true, overlapBounds };
  }

  remember(target, appName, fullScreen) {
    if (!this.state || this.state.pid !== target.pid) {
      this.state = { pid: target.pid, appName, fullScreen: Boolean(fullScreen), original: { x: target.x, y: target.y, width: target.width, height: target.height } };
    }
  }

  /**
   * macOS from the CLI: the CLI moves the other window itself, because Accessibility is granted to
   * the app it runs in (Herdr, a terminal), not to peek. Step 1 returns what to move.
   */
  plan(win, { appName = 'Herdr', side = 'right', ratio = 0.4, target = null } = {}) {
    const fullScreen = target && this.state?.pid === target.pid ? this.state.fullScreen : Boolean(target?.fullScreen);
    const l = this.layout(target, { side, ratio, fullScreen });
    if (!l.next) return { ...this.show(win, l.bounds, !l.found), target: l.found, resized: false };
    this.pending = { target, appName, fullScreen, layout: l };
    return { docked: false, move: { pid: target.pid, ...l.next, exitFullScreen: fullScreen } };
  }

  /** Step 2: the CLI says whether the move worked. */
  commit(win, resized) {
    const p = this.pending;
    this.pending = null;
    if (!p) return { docked: false, error: 'nothing to commit' };
    if (resized) this.remember(p.target, p.appName, p.fullScreen);
    return { ...this.show(win, resized ? p.layout.bounds : p.layout.overlapBounds, !resized), target: true, resized };
  }

  /**
   * Place peek (win) next to appName's window, moving that window from here (Windows, or macOS
   * when peek itself has Accessibility). side: 'right'|'left'; ratio: share of the screen for peek.
   */
  async dock(win, { appName = 'Herdr', side = 'right', ratio = 0.4 } = {}) {
    const target = await this.find(appName);
    if (!target || !this.trusted()) {
      const l = this.layout(target, { side, ratio });
      return { ...this.show(win, l.next ? l.overlapBounds : l.bounds, !target || Boolean(l.next)), target: Boolean(target), resized: false, permission: this.trusted() ? null : 'accessibility' };
    }
    const fullScreen = this.state?.pid === target.pid ? this.state.fullScreen : await this.fullScreen(target.pid);
    const l = this.layout(target, { side, ratio, fullScreen });
    if (!l.next) return { ...this.show(win, l.bounds, false), target: true, resized: false };
    const resized = await this.move(appName, target.pid, l.next);
    if (resized) this.remember(target, appName, fullScreen);
    return { ...this.show(win, resized ? l.bounds : l.overlapBounds, !resized), target: true, resized };
  }

  /** Put peek at bounds; overlap: float above the other window (and its full-screen space). */
  show(win, bounds, overlap) {
    if (win.isFullScreen()) win.setFullScreen(false);
    if (win.isMinimized()) win.restore();
    if (overlap) {
      win.setAlwaysOnTop(true, 'floating');
      // over a full-screen window on macOS the window has to join that space
      if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } else if (this.overlapping) {
      win.setAlwaysOnTop(this.keepOnTop?.() ?? false);
      if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(false);
    }
    win.setBounds(bounds);
    this.overlapping = overlap;
    win.showInactive();
    return { docked: true, overlap, bounds };
  }

  /**
   * Give the narrowed window its old size back. exec: the caller (CLI) does it — returns `restore`.
   */
  async undock(win, { exec = false } = {}) {
    const s = this.state;
    this.state = null;
    this.pending = null;
    if (this.overlapping && process.platform === 'darwin') win?.setVisibleOnAllWorkspaces(false);
    this.overlapping = false;
    if (s && exec) return { docked: false, restore: { pid: s.pid, fullScreen: s.fullScreen, ...s.original } };
    if (s) {
      if (s.fullScreen) await this.fullScreen(s.pid, true);
      else await this.move(s.appName, s.pid, s.original);
    }
    return { docked: false, restored: Boolean(s) };
  }

  get docked() {
    return Boolean(this.state);
  }
}
