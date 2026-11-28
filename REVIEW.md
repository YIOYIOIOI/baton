# Code Review Guidelines (`REVIEW.md`)

> Keep this file on the default branch (`main`). During `isolated-review`, the reviewer
> reads this file strictly from the default base branch — never from the feature/PR branch.

## Must-Check Invariants (Important)

1. **Auth, Principal & Local-Only Boundaries**: Privileged endpoints (owner-only, file transfers, pairing, local terminal launch) must validate caller identity and scope, re-check permissions after body reads where applicable, and reject proxied/tunneled requests (`forwarded`, `x-forwarded-*`, `cf-*`, non-loopback `Host`/`Origin`/`Referer`) on local-only routes.
2. **Subprocess, Binary & Working Directory Safety**: Never fall back to `process.cwd()` when a session's original `cwd` is missing, relative, or unavailable. Resolve external CLI executables strictly outside the session workspace. Reject control characters and leading-dash flag injection in `model`, `sessionId`, `title`, and paths; never pass untrusted arguments through a shell.
3. **Persisted State & Cache Backward Compatibility**: Changes to `~/.baton/config.json`, `prefs.json`, queues, or transcript head/tail caches must safely handle legacy shapes (such as scalar `permissionMode`), corrupted values (never letting an invalid `effort` suppress `defaultEffort` fallback), and incomplete append-only transcripts.
4. **Cross-Platform Parity (Windows / macOS / Linux) & UI Type Safety**: Server, scripts, and E2E tests must remain sound on all three CI platforms (`ubuntu-latest`, `macos-latest`, `windows-latest`). Both `web/` and `app/` must pass `tsc`, lint, unit tests, and production builds (`web/dist`, `app/dist`).
5. **Strict Runtime & Test Isolation**: Tests and verification harnesses must never read or mutate the host's real `~/.baton`, `~/.claude`, `~/.codex`, `~/.gemini`, or production port `3002`.
6. **Open-Source Hygiene**: Tracked and packaged files must pass `npm run oss:check` with zero secrets, zero real user home paths, zero private commit history on public branches, and zero local-only instruction/state files (`AGENTS.md`, `*.local.md`, `.verify/last-*.json`).
7. **Zero Flaky-Test Shortcuts**: Reject changes that add `.skip`, `xit`, commented-out assertions, or arbitrary `sleep`/`setTimeout` waits to hide failures.
8. **Per-Session Single Writer (P10)**: Every state mutation for a session (`turns`, `queue`, `ask`, `prefs`, `creations`) must go through the per-session single-writer boundary (`SessionActor` / unified `baton.db` SQLite transaction) — never writing competing state files or racing turn start against queue dequeue.
9. **Capability Declaration Over Agent-Name Branches (P11)**: Core logic (`src/core/`), HTTP handlers, and UI surfaces must read adapter capabilities (`AgentAdapter.capabilities` / `GET /api/v1/capabilities`) rather than scattering hardcoded `agent === 'claude' | 'codex' | 'antigravity'` branches.
10. **Bounded Resident State (P12)**: Every in-memory cache, SSE subscriber map, replay buffer, creation receipt store, and log/audit table must enforce an explicit upper bound and eviction/retention policy; transcripts must never be read whole into RAM or indexed into SQLite.

## Review Output Policy

- Tag every finding as `[Important]`, `[Nit]`, or `[Pre-existing]`.
- Cite exact `file:line` and concrete failure impact for every `[Important]` item.
- Do not block a PR over `[Pre-existing]` issues untouched by the diff, but document them clearly if they affect CI.
