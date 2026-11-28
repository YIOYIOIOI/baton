## Baton v0.3.0 — Windows Desktop App, Frameless UX, Auto-Updater & Host-Sync Fixes

Continue local **Claude Code**, **OpenAI Codex**, and **Gemini Antigravity** sessions from Windows Desktop, any browser, phone, or PWA — zero cloud relay, zero external database, API-relay friendly.

### Quick Install

#### Option 1 — Windows Desktop App (Recommended on Windows)
Download from the release assets below (verified against `SHA256SUMS.txt`):
- **`Baton-Setup.exe`** — Standard Windows installer with Start Menu shortcut, optional autostart, and safe uninstaller.
- **`Baton-Portable.exe`** — Single-file portable executable that runs from any folder.

*(Requires **Node.js >= 24.0.0** and Microsoft Edge WebView2 Runtime on Windows; shares `~/.baton` with the CLI.)*

#### Option 2 — npm Package (macOS / Linux / Windows CLI)
Requires **Node.js >= 24.0.0** and at least one local agent CLI (`claude`, `codex`, or `agy`):

```bash
npm install -g https://github.com/YIOYIOIOI/baton/releases/download/v0.3.0/baton-0.3.0.tgz
baton start
```

Or build from source:

```bash
git clone https://github.com/YIOYIOIOI/baton.git
cd baton
npm run setup
npm start
```

---

### What's New in v0.3.0

- **Windows Native Desktop App**:
  - Modern 38px frameless custom titlebar (Win11 rounded corners, Aero Snap, 8-way resize, drag/double-click maximize, system menu) and tray memory saver without intrusive minimize balloons.
  - **One-Click Auto-Updater**: Checks `YIOYIOIOI/baton` GitHub Releases over a strict HTTPS allowlist, verifies `SHA256SUMS.txt` fail-closed, and restarts to update both installed and portable builds.
  - **Unified `~/.baton` Local Controller**: Source CLI and Desktop executables share `~/.baton` config, pairing state, and Cloudflare Named/Quick Tunnel status; manage daemon lifecycle, `allowSend`, autostart, and tunnels directly from the Desktop Settings modal (hidden on external browsers).
  - Fixed local startup lock contention when `BatonDaemon`/CLI is already running, eliminated native rounded-button corner artifacts, and redesigned startup diagnostics recovery.
- **Desktop Web & Session UX**:
  - **Per-Session Model & Effort Auto-Selection**: Existing sessions auto-select the last model and effort used in Claude Code, Codex, or Antigravity; new drafts keep defaults, and Antigravity displays its concrete resolved default model & effort.
  - **Direct Session Archiving**: Archive/unarchive sessions across all 3 agents directly in Baton.
  - **Codex-Style Project Menus & Drag Reorder**: Consolidated `...` and right-click context menus (Pin, Open Folder locally, New Session, Collapse, Archive), plus drag-to-reorder with Pinned and Normal buckets strictly isolated.
  - **Floating Settings Popover & Modal**: Bottom-left Settings opens an upward quick popover with "All settings…" opening a centered modal (`Ctrl+,`), keeping your current conversation in view.
  - **Compact InfoPanel File List**: Changed files default to 5 entries with a Show more / Show less toggle.
- **Reliability & Sync**:
  - Fixed host running-state sync so conversations never prematurely show finished while the host agent is still busy (idle exit hysteresis, `hostStartedAt` sync, idle-hub reconnect resync, and SSE snapshot catch-up).
  - SQLite-backed persistence (`baton.db`), SSE v1 hub gateway, and cross-platform CI verification across **Linux (`ubuntu-latest`)**, **macOS (`macos-latest`)**, and **Windows (`windows-latest`)**.

See [CHANGELOG.md](https://github.com/YIOYIOIOI/baton/blob/main/CHANGELOG.md) and the [Documentation Hub](https://github.com/YIOYIOIOI/baton/tree/main/docs) for details.
