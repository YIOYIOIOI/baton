# Changelog

All notable changes to Baton are documented in this file.

## [0.3.0] - 2026-11-29

### Added
- **Windows Native Desktop App (`Baton-Setup.exe` & `Baton-Portable.exe`)**: Native Win32/WebView2 desktop host with a modern 38px frameless custom titlebar (Win11 rounded corners, Aero Snap, 8-way edge resize, drag/double-click maximize, system menu), tray memory saver (without intrusive minimize balloons), dark/light startup theme persistence, and redesigned startup error recovery with one-click Retry & Diagnostics.
- **One-Click Auto-Updater**: Checks GitHub Releases (`YIOYIOIOI/baton`) over a strict GitHub HTTPS host allowlist, verifies `SHA256SUMS.txt` fail-closed before applying, and supports one-click restart & install for both installed and portable executables.
- **Unified `~/.baton` Local Controller**: Source CLI/service and desktop executables share the exact same `~/.baton` configuration, pairing credentials, Cloudflare Named Tunnel (`publicUrl` / `~/.cloudflared/config.yml`), and Quick Tunnel state (`tunnel-state.json`). Desktop Settings embeds a Local Controller panel (hidden in external browsers) to manage daemon lifecycle, `allowSend`, autostart, and Cloudflare tunnels.
- **Desktop Workspace & Session UX**:
  - Direct session archiving & unarchiving (`PATCH /api/v1/sessions/:key/archive`) across Claude Code, Codex, and Gemini Antigravity.
  - Codex-style project row menu (`...` and identical right-click context menu) with Pin/Unpin, Open Folder (`POST /api/v1/dirs/open`, local owner only), New Session, Collapse/Expand, and Archive Project.
  - Drag-to-reorder project groups with strict isolation between Pinned and Normal buckets.
  - Upward floating Settings popover from bottom-left + centered Settings modal (`Ctrl+,`).
  - Changed files list in the right-hand InfoPanel capped to 5 items with Show more / Show less toggle.
- **Protocol v1 & SQLite Persistence**: Unified `baton.db` store with migrations, SSE v1 hub gateway (`Last-Event-ID` replay, adaptive polling, bounded backpressure), and AgentAdapter registry.

### Fixed
- **Live Host Running-State Sync**: Fixed premature completion in the conversation view while the host agent is still busy via host-idle exit hysteresis (`HOST_IDLE_DEBOUNCE_POLLS`), `hostStartedAt` synchronization, idle-hub reconnect resync, and SSE snapshot cursor catch-up.
- **Per-Session Model & Effort Auto-Selection**: Opening an existing Claude Code, Codex, or Antigravity session automatically selects the last model & effort used by that agent, while new drafts keep defaults; Antigravity default model & effort now display concrete resolved values.
- **Desktop Local Startup Lock Contention**: Fixed health-check timeout errors when an external `BatonDaemon` or CLI instance is already running, plus eliminated black corners on rounded native buttons.
- **Cross-Platform Reliability**: Honored `BATON_NO_CLI_PROBES=1` in adapter version probes, added SQLite busy timeout on readonly Antigravity summary reads, and hardened Windows file-handle verifier cold-start timing.

## [0.2.0] - 2026-11-18

### Added
- **Modern CLI (`baton`)**: Unified entrypoint supporting `baton start [--port N] [--host ADDR] [--tunnel] [--read-only]`, `baton pair [--for ID] [--port N] [--host ADDR]`, `baton doctor [--json]`, and `baton tunnel [--port N]`.
- **Full Gemini Antigravity Parity**: Hybrid 3-channel execution (`baton-bridge` sidecar + `agy acp --stdio` + `stream-json`), ACP authoritative model & 5-tier effort catalog (`low`–`max`), `auto` permission mode, and live owner-only `/usage` quota telemetry.
- **Connected Devices & Instant Revocation**: Track paired devices (`GET /api/devices`), revoke individual devices (`POST /api/devices/revoke`), and close active SSE streams immediately on revocation.
- **In-App Owner QR Pairing**: Paired owners can generate single-use 12-char pairing codes and SVG QR codes directly from Settings (`POST /api/pair/qr`) in both Desktop Web and Mobile UIs.
- **Markdown Session Export**: Export full conversations with tool calls and timestamps (`GET /api/sessions/:key/export`) from Web (`InfoPanel`, `ConvHead`, `Palette`) and Mobile (`SessionMenu`).
- **Bilingual UI (`en` + `zh-CN`)**: Full `Auto / EN / 中文` interface switching across Web and Mobile without altering raw agent transcripts, paths, or code.
- **Cloudflare Quick Tunnel & Tailscale Hardening**: Adaptive `Secure` cookie detection (`isSecureRequest`), Tailscale CGNAT (`100.64.0.0/10`) address discovery, and cross-platform autostart template installer (`scripts/install-autostart.mjs`).
- **Open-Source Release Tooling**: Added `MIT` `LICENSE`, [`docs/third-party-notices.md`](docs/third-party-notices.md), bilingual documentation (`README.md`, [`docs/README.zh-CN.md`](docs/README.zh-CN.md), [`docs/installation.md`](docs/installation.md), [`docs/privacy.md`](docs/privacy.md), [`.github/SECURITY.md`](.github/SECURITY.md), [`.github/CONTRIBUTING.md`](.github/CONTRIBUTING.md)), automated sanitization check (`npm run oss:check`), and cross-platform CI/release workflows.

### Security & Reliability
- Enforced `--read-only` ceiling across server endpoints and queued turn draining.
- Added SSRF protections (DNS pre-validation, private/CGNAT/loopback blocking, redirect blocking) to Web Push delivery.
- Bounded stream buffers, upload sizes (`413`), turn queue limits (`429`), chunked 4 MiB transcript scanning, fail-safe revocation storage, and WCAG AA contrast updates (`#855200` warning text).

## [0.1.0] - 2026-11-12

### Baseline
- Initial private self-hosted Baton server, Vite Desktop Web UI, Expo Mobile/PWA UI, and Gemini Antigravity sidecar bridge.
