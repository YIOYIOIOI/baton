# HTTP & SSE v1 Wire API Reference

The authoritative route table lives in [`src/http/routes.js`](../src/http/routes.js) and [`src/protocol/`](../src/protocol/). Every response carries `X-Baton: 1`, `X-Request-Id`, and security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`).

> **v0.3 Cutover**: All API endpoints live under `/api/v1/*`. Requests to removed pre-v0.3 `/api/*` paths return HTTP `404` with `error.code = "api_version_removed"` and refresh guidance.

---

## Authentication

- **Web / PWA Clients**: Exchange `{ "code": "..." }` at `POST /api/v1/pair` for an `HttpOnly`, `SameSite=Lax` cookie (`d2.<deviceId>.<HMAC>`; `Secure` added automatically over HTTPS). Verify the returned `deviceId` against `GET /api/v1/health` before unlocking the UI.
- **Native / API Clients**: Send `{ "code": "...", "want": "bearer" }` to `POST /api/v1/pair` and pass `Authorization: Bearer d2.<deviceId>.<HMAC>`.
- **Local Host CLI / Trusted Access**: Bearer token matching `~/.baton/token` authenticates as `owner`.
- **Legacy Tokens Rejected**: v0.3 immediately rejects legacy shared credentials (`baton-session-v1`, `baton-principal-v1:*`) and `d1.*` device cookies with HTTP `401`.
- **Unpair & Revocation**: `POST /api/v1/unpair` revokes the calling device and clears its cookie; `DELETE /api/v1/devices/:id` revokes a specific paired device immediately and closes its active SSE streams.

---

## Error Envelope (P4)

Every `4xx` / `5xx` JSON error conforms to `src/protocol/errors.js`:

```json
{
  "error": {
    "code": "send_disabled",
    "message": "Daemon is running in read-only mode.",
    "fix": "Restart Baton without --read-only or enable allowSend in config.json.",
    "retryable": false
  }
}
```

---

## Endpoints

### System, Capabilities, Pairing & Devices

| Method & Path | Auth | Description |
|---|---|---|
| `POST /api/v1/pair` | Public (rate-limited) | Exchange 12-char CSPRNG code for `d2.` cookie or Bearer credential |
| `POST /api/v1/unpair` | Cookie / Bearer | Revoke caller device and expire browser cookie |
| `GET /api/v1/health` | Authenticated | Version, `protocol: 1`, `allowSend`, `isLocal`, `canOpenTerminal`, `permissionModes`, `degraded`, `principal`, `deviceId` |
| `GET /api/v1/capabilities` | Authenticated | Server features, caller capabilities, and per-agent `AgentCapabilities` (`mentionSigil`, `stop`, `ask`, `fork`, `handoff`, `goal`, `effort`, `terminal`, `permissionModes`, `degraded`) |
| `GET /api/v1/diagnostics` | Owner-only | Runtime health snapshot (uptime, memory, active followers, SSE count, DB stats, adapter status) |
| `GET /api/v1/devices` | Authenticated | List active paired devices visible to caller |
| `DELETE /api/v1/devices/:id` | Authenticated | Revoke a paired device immediately (`{ ok, revoked, self }`) |
| `POST /api/v1/pair/qr` | Owner-only | Mint single-use code + inline SVG QR + pairing URL |
| `POST /api/v1/pair/codes` | Owner-only | Mint single-use code for `owner` or a guest principal ID |

### Sessions, Streaming & Turns

| Method & Path | Auth | Description |
|---|---|---|
| `GET /api/v1/sessions` | Scoped | Grouped session chains (`chains`, `cwds`) |
| `POST /api/v1/sessions` | Scoped (`allowSend`) | Create and start a new session (`agent`, `cwd`, `message`/`text`, optional `model`, `effort`) |
| `GET /api/v1/creations/:id` | Scoped (creator) | Poll asynchronous desktop creation receipt (`unconfirmed`, `identified`/`landed` with `key`, or `failed`) |
| `GET /api/v1/sessions/:key/events` | Scoped | Paginated transcript history (`?before=<offset>&limit=N`) or forward catchup (`?after=<fileId>:<offset>&limit=N`; returns `409 cursor_stale` if file replaced/truncated) |
| `GET /api/v1/sessions/:key/events/:id/full` | Scoped | Fetch untruncated tool input/output slice (`?offset=&from=&to=`) |
| `GET /api/v1/sessions/:key/state` | Scoped | Live turn view, queue, pending `AskUserQuestion`, model, effort, and host status |
| `GET /api/v1/sessions/:key/stream` | Scoped | SSE v1 live event stream (supports `Last-Event-ID` header / `?lastEventId=`) |
| `GET /api/v1/sessions/:key/info` | Scoped | Session metadata, branch, context usage, plan, goal, recap, and edited files (`?file=`) |
| `GET /api/v1/sessions/:key/export` | Scoped | Download formatted Markdown transcript (`.md`) |
| `POST /api/v1/sessions/:key/terminal` | Local owner only | Open session in local interactive terminal (rejects proxied/tunneled headers) |
| `POST /api/v1/sessions/:key/messages` | Scoped (`allowSend`) | Start turn or enqueue (`message`/`text`, `when`: `auto` \| `now` \| `interrupt`, optional `fork`, `requestId`) |
| `POST /api/v1/sessions/:key/turns/:turnId/stop` | Scoped (`allowSend`) | Request cancellation of an active turn |
| `DELETE /api/v1/sessions/:key/queue/:id` | Scoped (`allowSend`) | Withdraw a queued message by ID |
| `POST /api/v1/sessions/:key/queue/:id/promote` | Scoped (`allowSend`) | Promote a queued message to run immediately (interrupting active turn if stoppable) |
| `POST /api/v1/sessions/:key/answer` | Scoped (`allowSend`) | Answer a pending `AskUserQuestion` prompt (`askId`, `picked`, `free`) |
| `POST /api/v1/sessions/:key/goal` | Scoped (`allowSend`) | Set (`{ objective }`) or clear (`{ clear: true }`) active goal |

### Models, Permissions, Commands, Files & Push

| Method & Path | Auth | Description |
|---|---|---|
| `GET /api/v1/models` | Authenticated | Discovered models, context windows, and effort presets (`?refresh=1`) |
| `GET /api/v1/usage` | Owner-only | Plan quota / usage telemetry (`?refresh=1`) |
| `GET /api/v1/permission` | Authenticated | Read per-agent permission mode settings (`canSet` indicates owner write access) |
| `PATCH /api/v1/permission` | Owner-only | Update per-agent permission mode (`{ agent, mode }`) |
| `PATCH /api/v1/sessions/:key/model` | Scoped (`allowSend`) | Pin session model (`{ model }`) |
| `PATCH /api/v1/sessions/:key/effort` | Scoped (`allowSend`) | Pin session reasoning effort (`{ effort }`) |
| `GET /api/v1/sessions/:key/commands` | Scoped | List slash commands and skills (`?probe=1` refreshes cache) |
| `GET /api/v1/dirs` / `POST /api/v1/dirs` | Scoped | Browse directories or recursively create a directory (`allowSend` for `POST`) |
| `GET /api/v1/sessions/:key/files` | Scoped | List workspace files under session `cwd` (`?path=`) |
| `GET /api/v1/sessions/:key/file` | Scoped | Download a file inside session `cwd` (`?path=`) |
| `POST /api/v1/sessions/:key/uploads` | Scoped (`allowSend`) | Upload raw attachment bytes to `<cwd>/.baton-uploads` (`?name=`) |
| `GET /api/v1/sessions/:key/uploads/:name` | Scoped | Read uploaded attachment preview |
| `POST /api/v1/uploads` | Scoped (`allowSend`) | Pre-session attachment upload scoped to `?cwd=&name=` |
| `GET /api/v1/push/key` | Authenticated | Retrieve host VAPID public key |
| `POST /api/v1/push/subscribe` / `unsubscribe` | Paired device | Manage this device's Web Push endpoint (max 32 per principal) |
| `GET /api/v1/push/latest` | Scoped | Latest finished turn summary visible to authenticated identity |

---

## SSE v1 Wire Protocol (`GET /api/v1/sessions/:key/stream`)

Every non-comment frame carries `id: <daemonEpoch>.<seq>` (except `snapshot` which carries `seq: 0`) and JSON payload `{ v: 1, seq, ... }`:

| Event | Payload Fields | Purpose |
|---|---|---|
| `snapshot` | `snapshot: { key, agent, running, waiting, host, turn, queued, queueLength, pendingAsk, cursor }` | Immediate initial state on fresh connect |
| `transcript.events` | `cursor: { fileId, offset }`, `events: BatonEvent[]` | Incremental transcript records |
| `turn.changed` | `turn: TurnView \| null` | Authoritative turn FSM state/outcome update |
| `queue.changed` | `queueLength`, `queued: QueueItemView[]` | Authoritative queued-prompt list update |
| `ask.opened` | `ask: AskView` | Agent waiting on `AskUserQuestion` |
| `ask.closed` | `askId`, `reason` | Pending question resolved/expired |
| `host.changed` | `host: 'idle' \| 'busy' \| 'waiting' \| 'unknown'` | Local IDE/CLI activity change |
| `session.superseded` | `successorKey` | Session replaced by a successor transcript |
| `resync` | `reason`, `snapshot` | Reconnect `Last-Event-ID` fell outside epoch/ring buffer; client catches up via `?after=<fileId>:<offset>` |
| `gap` | `resumeCursor` | Backpressure cap (> 1 MiB) hit; client catches up via `?after=` without disconnecting |
| `: ping` | *(SSE comment)* | 15s keepalive heartbeat (clients compute elapsed turn time locally at 1Hz from `turn.startedAt` and freeze after 30s without server activity) |

---

## Idempotent Message Delivery (`requestId`)

`POST /api/v1/sessions/:key/messages` accepts a client-generated `requestId` (`1–128` ASCII `[A-Za-z0-9._:-]`). Reusing the same `requestId` for the same principal, session, and payload within 24 hours returns HTTP `202` with `replayed: true` and the original `turnId` or `queueId`. Reusing the same `requestId` with a different `message`, `fork`, or `when` returns HTTP `409 request_id_conflict`.

---

## CLI Subcommands

- `baton start [--port <n>] [--read-only]` — start daemon
- `baton pair [--for <principal>]` — mint pairing code & QR
- `baton doctor [--bundle]` — inspect host health / emit redacted diagnostics JSON bundle
- `baton service install|uninstall|status|start|stop|restart [--scheduler task|startup]` — manage OS background service (Windows windowless user-level Task Scheduler by default or Startup fallback, macOS launchd `dev.baton.daemon`, Linux systemd user unit)
- `baton guest list|add|remove` — manage workspace-scoped guest principals
- `baton migrate --export-v02 --out <dir>` — export `baton.db` back into legacy JSON snapshot
- `baton audit export [--limit N]` — stream audit events as JSONL
