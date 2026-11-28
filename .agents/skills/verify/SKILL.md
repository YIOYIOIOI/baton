---
name: verify
description: >-
  Project-specific verification harness for Baton (Node >=24 daemon/CLI, Vite+React desktop web,
  Expo mobile PWA, and cross-platform packaged E2E tests). Use via verify-run or directly before
  commits and PRs.
---

# Baton Project Verification Harness

## 1. Surface (What Real Users & Callers Touch)
- **HTTP / SSE Daemon & CLI** (`src/cli.js`, `src/http/**`, `src/agent/**`, `src/runtime/**`): loopback HTTP/SSE server, pairing/auth, session discovery, turn execution, file transfers, and local terminal launcher.
- **Desktop Web UI** (`web/` → `web/dist/`): Vite + React dashboard served directly by Baton.
- **Mobile & PWA UI** (`app/` → `app/dist/`): Expo Router web export & PWA service worker served by Baton.
- **Packaged npm Release** (`npm pack` → `baton-*.tgz`): ships `src/`, `scripts/`, `web/dist/`, `app/dist/`, `sidecars/`.

## 2. Run (Layered Cheap Checks → Packaged Build)
Run cheap checks first before touching remote CI:
1. **Server lint, typecheck, and unit tests**:
   ```powershell
   npm run lint
   npm run typecheck
   npm test
   # On heavily loaded Windows hosts if PowerShell file-identity checks hit Defender cold-start contention:
   # node --test --test-concurrency=4 --import ./test/setup.js "test/*.test.js"
   ```
2. **Desktop Web (`web/`) checks & build**:
   ```powershell
   npm --prefix web run lint
   npx --prefix web tsc -b --noEmit
   npm run web:build
   node --test --import ./test/setup.js "test/web*.test.js"
   ```
3. **Mobile / PWA (`app/`) checks & build**:
   ```powershell
   cd app; npx tsc --noEmit -p .; npm run lint; npm test
   npm run build:web
   ```
4. **OSS cleanliness & release UI integrity**:
   ```powershell
   npm run oss:check
   # When verifying a release / PR package:
   # npm pack --silent --ignore-scripts --pack-destination <tmp>
   # node .github/scripts/verify-release-uis.mjs <tmp>/baton-*.tgz
   # tar -xzf <tmp>/baton-*.tgz -C <tmp>/extracted
   # node scripts/verify-oss-clean.mjs --release-dir <tmp>/extracted/package
   ```

## 3. Drive (Isolated Real-Entry E2E Smoke & Regression)
Always run E2E against an isolated temporary state directory, ephemeral port (never `3002`), and isolated `HOME`/`LOCALAPPDATA`/`BATON_DIR`:
- **Targeted smoke (fast, e.g. local terminal flow)**:
  ```powershell
  node --test test/e2e/terminal.test.js
  ```
- **Full packaged E2E suite (matches `.github/workflows/e2e.yml`)**:
  ```powershell
  $env:BATON_E2E_ROOT = "<unpacked-package-dir>"
  # Use --test-concurrency=1 on local Windows with full chrome.exe to avoid background-tab throttling;
  # or set BATON_E2E_BROWSER to chrome-headless-shell with --test-concurrency=2 (same as CI).
  node --test --test-concurrency=1 --test-reporter=spec "test/e2e/*.test.js"
  ```
- **Live host daemon check (only after intentionally restarting local service via killing listening `node.exe` so `start-daemon.ps1` relaunches cleanly)**:
  Verify `GET http://127.0.0.1:3002/api/health` with `~/.baton/token` (never print token) returns `ok: true, isLocal: true, canOpenTerminal: true`.

## 4. Observe (Required Objective Evidence)
Every pass claim must cite fresh commands, exit codes, and observed counts:
- Zero `oxlint` warnings/errors on server; zero `tsc` errors across root, `web/`, and `app/`.
- Exact test counts (`pass`, `fail`, `skipped`) for server, `web`, `app`, and `test/e2e/*.test.js`.
- `oss:check OK` file count on both tracked tree and (for PR/release) unpacked package.
- Zero leftover temporary directories, test daemons, or headless browser processes; never touch real `~/.baton`, `~/.claude`, `~/.codex`, or `~/.gemini`.

## 5. Non-Negotiable Guardrails
- **3-round failure fuse**: if the same check fails after 3 fix rounds, stop and escalate with full logs.
- **Zero flaky workarounds**: never add `.skip`, `xit`, commented assertions, or arbitrary `sleep` delays.
- **Fresh evidence**: record results in `.verify/last-run.json` bound to `git rev-parse HEAD`.
