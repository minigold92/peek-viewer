<div align="center">

<img src="docs/images/icon.png" width="96" alt="">

# peek

**A side window for everything your coding agents make.**

HTML, Markdown, images, video, PDF, CSV and dev servers show up the moment an agent finishes.<br>
The window live-reloads, keeps every version, and sends your notes straight back to the agent.

[![CI](https://github.com/minigold92/peek-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/minigold92/peek-viewer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![macOS · Windows](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Windows-informational)
![Works with omp, Claude Code, Codex](https://img.shields.io/badge/agents-omp%20%C2%B7%20Claude%20Code%20%C2%B7%20Codex-8a5cf6)

[Install](#install) · [Quick start](#quick-start) · [For agents](#for-agents) · [Security](#security-model) · [How it works](#how-it-works) · [한국어](README.ko.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img src="docs/images/hero-light.png" alt="peek showing an HTML revenue dashboard sent by Codex, with files from Claude Code and omp grouped by session in the sidebar">
</picture>

## Why

Coding agents in a terminal finish with "I wrote `report.html`, open it to check." Then you switch apps, find the
file, refresh after every change, and lose track of which agent made what. peek is the window that already has it open.

|                           |                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **One command, any file** | `peek report.html` shows HTML with its JavaScript, Markdown with Mermaid and code highlighting, images, video, audio, PDF, CSV, logs and `localhost` dev servers. |
| **Grouped by who sent it** | omp, Claude Code and Codex are detected automatically, with their project and terminal. A green dot means a session just sent something; yellow means the agent is waiting for your note. |
| **Live, with history**     | The file on screen reloads when it changes on disk. Every change is kept as r1, r2, r3… so you can step back or diff two versions. |
| **Notes go back to the agent** | Type under the preview and press Send. An agent waiting on `peek notes --wait` receives it as JSON and keeps working.          |
| **Safe without being crippled** | Pages run JavaScript and reach the internet, but not your machine, your network, `.env` files or anything outside their folder. |
| **Sits beside your terminal** | `peek dock` narrows the terminal and puts peek next to it. Narrow windows switch to an icon rail and stack split panes vertically. |
| **And on your phone**       | `peek mobile on` serves the list, previews and notes to your phone over Tailscale, for when you talk to agents from your phone. |

## Notes, round trip

<img src="docs/images/notes.webp" alt="Typing a note under the dashboard; after sending it the agent updates the file and the window reloads to r2 with green bars" width="100%">

The person types a note. The agent, blocked on `peek notes <id> --wait`, receives it, edits `dashboard.html`, and the
window reloads to r2 without anyone touching it.

## Install

| Platform | Download | Notes |
| --- | --- | --- |
| macOS (Apple Silicon) | `peek-<version>-mac-arm64.dmg` | Drag **peek** to Applications. Unsigned: the first time, right-click → Open, or System Settings → Privacy & Security → **Open Anyway**. |
| Windows x64 | `peek-setup-<version>-win-x64.exe` | Installs for the current user, no admin rights. SmartScreen: **More info → Run anyway**. |
| Windows on ARM | `peek-setup-<version>-win-arm64.exe` | Same as above. |

Downloads are on the [Releases](https://github.com/minigold92/peek-viewer/releases) page (the `.zip` next to the
`.dmg` holds the same Mac app). Intel Macs and Linux have no package yet; see [Status](#status).

On first launch peek sets itself up (menu **CLI·스킬 설치** runs it again):

| | macOS | Windows |
| --- | --- | --- |
| `peek` command | `~/.local/bin/peek` → the binary inside the app | `%LOCALAPPDATA%\peek\bin\peek.exe`, added to your user `PATH` |
| Agent skill | `~/.agents/skills/peek/SKILL.md`, linked into `~/.claude/skills/peek` if `~/.claude/skills` exists | Same places (copied instead of linked) |

- macOS: if `peek` is not found, add `~/.local/bin` to your `PATH`. Windows: open a new terminal after the first
  launch so it picks up the new `PATH`.
- Agents that are already running read the skill on their next session.

### Updates

peek checks GitHub Releases once a day and shows a notification when a new version is out (menu **업데이트 확인**
checks now; the same menu turns it off). It never downloads or installs anything by itself. To update, quit peek,
install the new version over the old one, and open it again: it refreshes the `peek` command and the skill.

- Your list, revisions, notes and phone setting are kept. The phone link stays the same.
- If you edited `SKILL.md`, peek leaves your copy alone and says so instead of overwriting it.
- macOS, because the app is unsigned: Gatekeeper asks again (**Open Anyway**), and if you use
  [docking](#beside-your-terminal), turn peek's Accessibility permission off and on again.
- If you installed the Herdr mod from `integrations/herdr`, copy it again when its file changes in a release.
- If the app and the `peek` command come from different versions (you updated while peek was running), the
  command prints a one-line warning: quit and reopen peek.

## Quick start

```sh
peek examples/acme-dashboard/dashboard.html  # show a file
peek report.md chart.png data.csv            # several; the last is shown
peek http://localhost:5173                   # a dev server or any URL
some-command | peek - --name out.md          # show generated text
peek deck.html --wait --json                 # wait for it, get console errors
```

Open and hide the window with <kbd>⌘</kbd><kbd>⌥</kbd><kbd>P</kbd> (Windows <kbd>Ctrl</kbd><kbd>Alt</kbd><kbd>P</kbd>),
or drop files onto it. The [`examples/`](examples) folder has a dashboard, a design doc with a Mermaid diagram, a
CSV, release notes and an image to try.

## For agents

The skill installed on first launch teaches agents when and how to call `peek`. Agents that read Agent Skills from
`~/.agents/skills` or `~/.claude/skills` pick it up on their next session. For anything else, add this to your
`AGENTS.md`:

```md
When you finish something the person should look at (HTML, Markdown,
images, PDF, CSV, a dev server), run `peek <file> --wait --json`, fix
anything listed in `items[].errors`, then tell them it is open.
To ask for feedback, run `peek notes <id> --after <cursor> --wait --json`
and treat the notes as review comments.
```

### Commands

| Command | What it does |
| --- | --- |
| `peek PATH\|URL… [--wait] [--json]` | Show files or URLs. `--wait` returns after loading, with console errors and failed requests. |
| `peek - --name FILE` | Show standard input as `FILE` (the extension picks the viewer). |
| `peek notes [ID] [--after N] [--wait] [--timeout S]` | Read notes the person sent. Pass the returned `cursor` as `--after` so nothing is read twice. |
| `peek shot [ID] -o out.png` | Save what the preview shows as a PNG, even if the window is hidden or covered. |
| `peek list [--all]` | Items in this session (or all), with id, kind, revision and unread state. |
| `peek dock [--side left] [--ratio 0.3] [--toggle\|--off]` | Put peek beside another app's window (Herdr by default) and narrow that window to make room. |
| `peek pull HOST:PATH` | Copy a file from an SSH host and show it. |
| `peek mobile [on\|off\|status]` | Serve the list to your phone over Tailscale ([On your phone](#on-your-phone)). |
| `peek open` · `ping` · `version` | Show the window · check the app is up · print the version. |

Options for `show`: `--focus` (bring the window forward and switch to the item), `--session NAME` (group items under
a name), `--root DIR` (let an HTML page load assets from a parent folder), `--title TITLE`.

Exit codes: `0` ok · `2` usage · `3` app not reachable (it starts itself; run again) · `4` file not found or
unsupported · `5` timeout · `6` auth failed (reopen the app).

<details>
<summary>Who sent it: session detection</summary>

| Agent | Detected from |
| --- | --- |
| omp | `OMPCODE`, `PI_SESSION_ID` |
| Claude Code | `CLAUDECODE` |
| Codex | `CODEX_THREAD_ID`, `CODEX_SESSION_ID` |
| Herdr terminal | `HC_TERMINAL_ID` (plus the pane's place, e.g. `website / 2`) |
| Anything else | `PEEK_AGENT=<name>`; `PEEK_SESSION` or `--session` to set the group |

Each group is headed by what the session is doing, not just which agent it is: omp's session title (from `PI_SESSION_FILE`),
Codex's thread name (from `~/.codex/session_index.jsonl`), else a Herdr tab you named, else the project folder.
`--session "name"` overrides all of them.

</details>

## The window

| | |
| --- | --- |
| <img src="docs/images/split.png" alt="Split view: an HTML dashboard on the left and a Markdown design doc with a Mermaid diagram on the right"> | <img src="docs/images/revisions.png" alt="Diff between r1 and r2 of release-notes.md, three lines added and two removed"> |
| **Split view.** <kbd>⌘</kbd><kbd>\\</kbd> opens a second pane; the pane you click receives the next file. Tall windows split top and bottom. | **Revisions.** Each change is kept (last 10 per file). Open an older one, or compare side by side or as a line diff. |

| Keys (macOS / Windows) | |
| --- | --- |
| <kbd>⌘K</kbd> / <kbd>Ctrl K</kbd> | Quick switch: search files and agents |
| <kbd>⌃Tab</kbd> | Most recently viewed, like an app switcher |
| <kbd>⌘[</kbd> <kbd>⌘]</kbd> / <kbd>Alt ←</kbd> <kbd>Alt →</kbd> | Back and forward |
| <kbd>⌘\\</kbd> / <kbd>Ctrl \\</kbd> | Split view |
| <kbd>↑</kbd> <kbd>↓</kbd> · <kbd>j</kbd> <kbd>k</kbd> · <kbd>Enter</kbd> | Move in the list, open |
| <kbd>⌘⇧L</kbd> / <kbd>Ctrl Shift L</kbd> | Auto-follow on or off: a new result from the session you are watching replaces the pane |
| <kbd>⌘⇧T</kbd> / <kbd>Ctrl Shift T</kbd> | Keep the window on top |

Right-click anything (a list item, a pane header, the address bar, the preview) for open with default app, reveal in
Finder or Explorer, copy path, relative path, file name, contents or image, versions, pin and remove.

### Beside your terminal

<img src="docs/images/docked.png" alt="A Codex terminal on the left and peek docked on the right in its narrow layout, showing the updated dashboard" width="100%">

`peek dock --toggle` narrows the terminal window and docks peek on the right 40% of the screen; run it again to put
everything back, including full screen. Under 1000 px wide the sidebar becomes an icon rail: one avatar per session
with its status dots, and clicking it opens that session's files.

On macOS the `peek` command moves the other window itself, so it uses the Accessibility permission of the app you run
it from (your terminal), not peek's. Without it, peek floats over the terminal's edge instead.

**[Herdr](https://herdr.dev) users:** copy [`integrations/herdr/dock-peek`](integrations/herdr/dock-peek) to
`~/.config/herdr-app/mods/` and bind a key in `~/.config/herdr-app/keys.json`:

```json
"cmd-shift-v": "mod.open:dock-peek"
```

## On your phone

<img src="docs/images/phone.png" alt="peek on a phone: the list grouped by agent, an HTML dashboard with a note sent from the phone, and a Markdown design doc">

When you are away from the desk and talking to your agents from a phone (for example in the
[Herdr](https://herdr.dev/mobile/) app), peek serves the same list, previews and notes to your phone over
[Tailscale](https://tailscale.com), and only inside your tailnet.

1. Install Tailscale on the computer and the phone and sign in to the same account.
2. In peek, turn on **폰에서 보기 (Tailscale)** in the menu, or run `peek mobile on`.
3. Open `https://<your-computer>.<tailnet>.ts.net:8443/` on the phone (`peek mobile status` prints it).
   Add it to the home screen if you like.

While it is on, `peek` prints a phone link for every file (`· phone: https://…:8443/i/<id>`), and agents pass
it on in their replies, so you can tap it right in the terminal. Notes you send from the phone reach
`peek notes --wait` like the ones from the desktop.

- Only your own Tailscale login gets in; tagged devices and other people's shared devices are refused.
- peek publishes its own HTTPS port, 8443, with `tailscale serve`, so no other site on your computer shares its
  browser origin. It never touches other ports and refuses to start if 8443 is already used by something else
  or is published to the internet with Funnel.
- If your tailnet policy restricts ports, allow TCP 8443 from your phone to the computer.
- On the phone, HTML still runs its JavaScript and CDN scripts but cannot make network requests
  (`fetch`, XHR, WebSocket), because a phone browser cannot keep it away from your LAN and tailnet. Images and
  media can still load from the internet, so a page can tell that it was opened. Popups don't open.
- The phone setting survives restarts: `tailscale serve` keeps the mapping while peek is closed, and peek checks it
  is still its own when it starts. On a computer shared by several users, other local users may be able to read
  the `tailscale serve` configuration.

## Security model

Agents write HTML that runs code, and the preview is a real browser. peek keeps the features and closes the holes.

| Allowed | Blocked |
| --- | --- |
| JavaScript, CDN scripts and fonts, `fetch` to the internet | `localhost`, `127.0.0.0/8`, `::1`, private and link-local ranges, cloud metadata (`169.254.169.254`), and DNS names that resolve to them |
| Files inside the artifact's own folder | `file:` URLs, `..` traversal (encoded too), symlinks that lead outside, hidden paths such as `.env` and `.git` |
| A `localhost` URL you opened yourself (that origin only) | Other artifacts' files, peek's own data, camera, microphone, geolocation |
| Downloads, after asking where to save | Pop-up windows (links open in your browser after a click, otherwise peek asks first) |

- Each artifact gets its own origin (`peek-artifact://<id>/`) in a sandboxed, in-memory session with no Node.js.
- Older revisions are copied only after the same checks, so a file later swapped for a symlink to somewhere else is
  not archived.
- The CLI talks to the app over a per-user channel (a `0600` Unix socket, or a named pipe whose owner is checked on
  Windows) with a random token.
- Console errors and notes come from a page or a person; the skill tells agents to treat them as data, not
  instructions.
- Found a vulnerability? See [SECURITY.md](SECURITY.md).
- The end-to-end test runs these probes from inside a real preview on every CI run:
  [`app/test/e2e.mjs`](app/test/e2e.mjs).

## How it works

```mermaid
flowchart LR
  A["agent or person<br/><code>peek report.html</code>"] --> B["peek CLI (Go)<br/>who sent it"]
  B -- "per-user socket / pipe<br/>+ token" --> C["peek app (Electron)"]
  C --> D["sidebar<br/>sessions, revisions"]
  C --> E["preview pane<br/>sandboxed browser"]
  E -- "peek-artifact://" --> F["the file's folder"]
  E -. "note" .-> G["<code>peek notes --wait</code><br/>back to the agent"]
```

A small Go CLI finds the app through a file in peek's home folder, starts it if needed, and exchanges one JSON line
per request. The Electron app keeps the list, watches the files on screen, stores revisions and renders each artifact
in a sandboxed view. More detail, in Korean: [DESIGN.md](DESIGN.md) (protocol and security contract) and
[docs/how-it-works.md](docs/how-it-works.md).

## Status

peek is young and used daily on macOS.

- The interface is in Korean for now. The CLI, the skill and this README are in English.
- Builds are unsigned (see [Install](#install)).
- Windows is covered by CI (unit tests, the end-to-end test and installer builds) but has had little hands-on use.
  Reports are welcome.
- Intel Macs: no package; `npm start` runs it from source.
- Linux: no app. Inside WSL the CLI forwards to the Windows app.

## Build from source

Needs Node 22+ and Go 1.27+.

```sh
cd app
npm install
npm run cli        # build the peek CLI for every platform into resources/bin
npm start          # run from source (PEEK_HOME=/tmp/x keeps your data apart)
npm run dist:mac   # ../dist/peek-<version>-mac-arm64.dmg and .zip
npm run dist:win   # ../dist/peek-setup-<version>-win-{x64,arm64}.exe
```

`PEEK_THEME=light` or `dark` pins the appearance (used for the screenshots).

### Tests

```sh
(cd cli && go test ./...)  # CLI: argument parsing, session detection, transport
(cd app && npm test)       # syntax check, UI tests, end-to-end test of the real app, phone server test
```

## Uninstall

- **macOS:** delete the app, then `rm ~/.local/bin/peek` and
  `rm -r ~/.agents/skills/peek ~/.claude/skills/peek "$HOME/Library/Application Support/peek"`.
- **Windows:** remove peek in Settings → Apps, then delete `%LOCALAPPDATA%\peek`, `%APPDATA%\peek` and
  `%USERPROFILE%\.agents\skills\peek`, and remove `peek\bin` from your user `PATH`.

## License

[MIT](LICENSE)
