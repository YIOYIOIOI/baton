# Architecture Overview (v0.3)

Baton is built around one invariant: **the developer's workstation owns the canonical state**. Baton acts as a lightweight, zero-dependency HTTP/SSE v1 bridge between local AI agent transcripts/processes and authenticated desktop or mobile browsers.

---

## System Topology

```text
+-----------------------------------+        +-----------------------------------+
|  Desktop Web UI (React + Vite)    |        |  Mobile & PWA UI (Expo Router)    |
|  web/ -> web/dist/                |        |  app/ -> app/dist/                |
|  @baton/{client-core,tokens,i18n} |        |  @baton/{client-core,tokens,i18n} |
+-----------------+-----------------+        +-----------------+-----------------+
                  |                                            |
                  +--- HTTPS Tunnel / Tailscale / LAN (/api/v1) +
                                        |
                                        v
+----------------------------------------------------------------------------------+
|  Baton Daemon (Node >= 24 stdlib: node:http, node:crypto, node:sqlite)           |
|                                                                                  |
|  src/http/        Route table, schema validator, SSE v1 Hub Gateway, static UI   |
|  src/core/        Pure domain layer (Turn FSM, SessionActor, SessionHub, zero IO)|
|  src/adapters/    AgentAdapter registry (Claude, Codex, Antigravity + health)    |
|  src/infra/       SQLite WAL baton.db, adaptive file follower, ProcessSupervisor |
|  src/protocol/    Wire contract SSOT (errors, schemas, JSDoc -> packages/protocol)|
+-------------------+---------------------------+----------------------------------+
                    |                           |
                    v                           v
      ~/.baton/baton.db + token      ~/.claude, ~/.codex, ~/.gemini (Canonical)
```

---

## Architectural Invariants (P1–P12)

1. **Local Transcript Continuity (P1)**: Native agent transcript files remain the single source of truth. Baton never duplicates transcripts into SQLite.
2. **Bounded File Access (P2)**: Transcripts (`src/jsonl.js`, `src/sessioninfo.js`, `src/infra/fs/follower.js`) are read strictly via bounded head/tail windows (`64 KB`–`256 KB`), chunked byte-offset scans, and incremental tail followers — never loaded whole into RAM.
3. **Zero Runtime Dependencies (P3)**: Root `package.json` declares zero runtime `dependencies`. The daemon runs solely on Node.js `>= 24` built-ins (`node:http`, `node:crypto`, `node:sqlite`, `node:child_process`).
4. **Actionable Wire Errors (P4)**: Every `4xx` / `5xx` HTTP response returns `{ error: { code, message, fix } }` sourced from `src/protocol/errors.js`.
5. **No User Content in Argv (P5)**: User prompts are always piped via `stdin`, never interpolated into shell strings or CLI `argv`.
6. **Honest Turn Lifecycle (P6)**: Turns follow the explicit 5-state FSM (`dispatching` -> `running` -> `stopping` -> `orphaned` -> `ended`) with terminal outcomes (`ok`, `failed`, `aborted`, `anomaly`, `handoff`, `unconfirmed`, `interrupted`, `detached`).
7. **Device-Scoped Revocable Auth (P7)**: v0.3 accepts only device-bound `d2.<deviceId>.<HMAC>` credentials and local host `~/.baton/token` Bearer auth (legacy shared tokens and `d1.*` are rejected immediately).
8. **Cross-Platform Parity (P8)**: Windows (`pwsh` persistent identity worker + `taskkill /t`), macOS, and Linux share identical protocol, process supervision, and E2E test semantics.
9. **Observability & Diagnostics (P9)**: Structured JSONL logging (`src/infra/logger.js`), `X-Request-Id` propagation, `/api/v1/diagnostics`, and `baton doctor --bundle`.
10. **Per-Session Single Writer (P10)**: All session mutations (`turns`, `queue`, `ask`, `prefs`, `creations`) execute inside single-transaction SQLite operations (`baton.db` WAL + `synchronous=FULL`) coordinated per session.
11. **Capability Declarations Over Agent-Name Branches (P11)**: Adapters publish structured capabilities (`GET /api/v1/capabilities`) covering `stop`, `ask`, `fork`, `handoff`, `goal`, `effort`, `mentionSigil`, `terminal`, `permissionModes`, and `degraded` status; core and UI logic branch on capabilities rather than hardcoded agent names.
12. **Bounded Resident State (P12)**: Every LRU cache, subscriber map, SSE replay ring buffer, creation receipt table, and audit log enforces explicit size and retention caps with periodic GC.

---

## Key Subsystems

### Unified SQLite Operational Store (`~/.baton/baton.db`)
`src/infra/store/` replaces scattered JSON files with a single `node:sqlite` WAL database (`synchronous=FULL`, `busy_timeout=2000`) holding `kv`, `devices`, `turns`, `queue`, `receipts`, `creations`, `session_prefs`, `push_subscriptions`, `audit_events`, and `principals`. On first startup after upgrading from v0.2, `001-import-v02.js` migrates existing JSON state transactionally (`baton migrate --export-v02` exports a snapshot for rollback).

### Shared Adaptive Follower & SSE v1 Hub (`src/infra/fs/follower.js`, `src/core/session-hub.js`, `src/http/sse/hub-gateway.js`)
Each active session runs **at most one** adaptive file follower (polling fast at 200ms while a turn is active, backing off to 2s when idle, and using `fs.watch` hints) feeding a `SessionHub` ring buffer. Whether 1 or 16 clients subscribe to `/api/v1/sessions/:key/stream`, disk reads remain constant (`O(1)` per session). Slow subscribers exceeding 1 MiB of queued writes receive a `gap` frame with a `resumeCursor` instead of consuming unbounded RAM.

### Process Supervision & Shutdown Policy (`src/infra/process/supervisor.js`)
Child agent processes are tracked by PID + OS creation timestamp (`src/runtime/processIdentity.js`), ensuring orphan cleanup (`killVerifiedOrphan`) never kills reused PIDs. `config.shutdownPolicy` defaults to `'kill'` (graceful termination of active turns on daemon shutdown) and optionally supports `'detach'` (leaving running child processes detached when the daemon exits).

### Adapter Layer & Channel Selection (`src/adapters/`)
`src/adapters/registry.js` manages `claude`, `codex`, and `antigravity` adapters implementing the §7.1 `AgentAdapter` interface, including CLI version fingerprinting (`degraded` status when an unrecognized or incompatible CLI version is detected) and explicit Antigravity channel selection (`direct_cli`, `desktop_bridge`, or `monitor_only`).

### Shared Client Packages (`packages/*`) & Dual Surfaces (`web/`, `app/`)
Four internal npm workspace packages eliminate client duplication (never shipped inside the npm tarball — bundled into `web/dist/` and `app/dist/` at build time):
- `packages/protocol`: generated `.d.ts` + error catalog from `src/protocol/` (`npm run protocol:gen`)
- `packages/tokens`: shared color, spacing, radius, shadow, and CSS custom property tokens
- `packages/i18n`: shared locale resolution, message formatting, and common strings
- `packages/client-core`: headless HTTP/SSE v1 client, `ConnectionMachine`, `createSessionStream`, tool-run grouping/summarization, slash-command parser, attachment manifest codec, and browser pairing lock

`src/http/static.js` routes desktop browsers to `web/dist/` and mobile/PWA browsers to `app/dist/`. When neither bundle is built, the server responds with HTTP `503` and an embedded diagnostic page directing the operator to build the UI assets.
