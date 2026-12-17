# Changelog

## 0.5.1

### Changed

- **Groups in the list are headed by what the session is doing, not just "omp".** peek reads the title the agent
  keeps for its session: omp's session title, Codex's thread name. Claude Code has none to read, so a Herdr tab
  you named is used, else the project folder. The agent, folder and Herdr place move to the small line underneath,
  and a long title gets two lines. `--session "name"` still wins.
- The same title shows in the address bar, pane headers, ⌘K, ⌃Tab and on the phone. In the narrow rail the
  caption under each avatar is the title's tag (`🖼️ PREV: …` → `PREV`).
- `peek list --json` includes `sessionTitle`.

Existing groups pick up their title the next time that agent calls `peek`.

## 0.5.0 — first public release

### Changed

- **The phone address moved to its own port: `https://<your-computer>.<tailnet>.ts.net:8443/`.** On 0.4.0 it was
  `/peek` on port 443, which shared a browser origin with any other site you serve there. peek removes its old
  `/peek` mapping by itself. Update your home-screen bookmark, and if your tailnet policy limits ports, allow
  TCP 8443 from your phone to the computer.
- Links in a preview open in your browser only after you click them; a page that tries on its own gets a
  confirmation first.

### Added

- Update notifications: peek checks GitHub Releases once a day and tells you when a new version is out. Menu
  **업데이트 확인** checks now or turns it off.
- A warning when the `peek` command and the running app are different versions.
- Open-source license notices for the bundled libraries (menu **오픈 소스 라이선스**).
- `SECURITY.md` with a private way to report vulnerabilities.

### Fixed

- Older revisions go through the same file checks as the live preview, so a file later replaced by a symlink to
  somewhere else is no longer archived.
- The preview's private-network block now fails closed when a name can't be resolved and checks redirects.
- Updating no longer overwrites a `SKILL.md` you edited.
- Phone: a note is attached to the revision you were looking at; text typed while a note was sending is kept;
  previews refresh again after the app restarts; a folder named `r1` is no longer mistaken for a revision.
- Phone links are printed for every file when you show several.
- `peek dock --app/--side/--ratio` now reach the Windows app from WSL.
- Console errors printed by the CLI can no longer carry terminal control sequences.
- The agent skill reads notes for its own item only and writes screenshots to a private temp file.

## 0.4.0

- Phone access over Tailscale (`peek mobile on`).

## 0.3.0

- First packaged build for macOS and Windows: sessions sidebar, revisions and diff, split view, notes back to the
  agent, docking beside a terminal.
