/**
 * Single adaptive transcript follower per session (§6.4, §6.6, §9.3).
 *
 * - Keeps stat-based polling (ADR-4: `fs.watch` is unreliable on Windows).
 * - Adaptive interval:
 *     - active (Baton turn running or host busy): 300 ms (250–500 ms target)
 *     - idle with subscribers: 1000 ms (meets G2 <= 1s for Codex desktop runs)
 *     - idle with zero subscribers: stopped (0 timers, P12)
 * - Tracks `fileId` (`dev:ino`) + byte `offset`. Detects truncation or file replacement
 *   (`fileId` change) and triggers `onResync` instead of silently misreading.
 * - Counts normalized events emitted during the active turn so event counts do not rely
 *   on truncated stdout windows (§6.6).
 */

import fs from 'node:fs';
import { readRangeWithOffsets, parseLines, previousLineEnd } from '../../jsonl.js';
import { eventsFor } from '../../wire.js';

export const ACTIVE_POLL_MS = 300;
export const IDLE_SUBSCRIBED_POLL_MS = 1000;
const DEFAULT_MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_LINE_BYTES = 32 * 1024 * 1024;
export const MAX_AFTER_REPLAY_BYTES = 4 * 1024 * 1024;

/**
 * Compute stable file identity (`dev:ino`) via bigint stat.
 * Returns null if the file does not exist or cannot be stat'd.
 * @param {string} filePath
 */
export function statFileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    return {
      fileId: `${st.dev}:${st.ino}`,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
    };
  } catch {
    return null;
  }
}

/**
 * Format/parse `?after=<fileId>:<offset>` cursor (§9.3).
 * Note: `fileId` itself contains `:` (`dev:ino`), so the last `:` separates offset.
 * @param {string} raw
 * @returns {{ fileId: string, offset: number } | null}
 */
export function parseAfterCursor(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const idx = s.lastIndexOf(':');
  if (idx <= 0 || idx >= s.length - 1) return null;
  const fileId = s.slice(0, idx);
  const offStr = s.slice(idx + 1);
  if (!/^\d+$/.test(offStr)) return null;
  const offset = Number(offStr);
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return { fileId, offset };
}

/**
 * Format cursor `{ fileId, offset }` into wire string `<fileId>:<offset>`.
 * @param {{ fileId: string, offset: number }} cursor
 */
export function formatCursor(cursor) {
  return `${cursor.fileId}:${cursor.offset}`;
}

/**
 * Forward catchup query for `GET /api/v1/sessions/:key/events?after=<fileId>:<offset>&limit=N` (§9.3).
 *
 * - If `fileId` differs from the current file on disk (or `offset > size`), returns `{ stale: true, cursor }`.
 * - If gap exceeds `maxBytes` (default 4 MB), clamps to the trailing `maxBytes` window, aligns to the
 *   next full line boundary, and sets `gap: true` + `nextBefore` so the client can paginate backward.
 *
 * @param {{ file: string, agent: string, key: string }} member
 * @param {{ fileId: string, offset: number, limit?: number, maxBytes?: number, normalize?: (member: any, records: any[], opts: any) => any[] }} opts
 */
export async function readEventsAfter(member, {
  fileId,
  offset,
  limit = 200,
  maxBytes = MAX_AFTER_REPLAY_BYTES,
  normalize = eventsFor,
}) {
  const info = statFileIdentity(member.file);
  if (!info) {
    return { missing: true, stale: false, events: [], cursor: null, gap: false, nextBefore: null };
  }
  if (fileId !== info.fileId || offset > info.size) {
    return {
      missing: false,
      stale: true,
      events: [],
      cursor: { fileId: info.fileId, offset: info.size },
      gap: false,
      nextBefore: null,
    };
  }
  if (offset === info.size) {
    return {
      missing: false,
      stale: false,
      events: [],
      cursor: { fileId: info.fileId, offset: info.size },
      gap: false,
      nextBefore: null,
    };
  }

  let start = offset;
  let gap = false;
  let align = false;
  if (info.size - start > maxBytes) {
    gap = true;
    align = true;
    start = Math.max(0, info.size - maxBytes);
  }

  const boundedLimit = Math.min(Math.max(Math.trunc(Number(limit)) || 200, 1), 1000);
  const events = [];
  let cursorOffset = start;
  let firstOffset = null;

  for (let pass = 0; pass < 8 && cursorOffset < info.size && events.length < boundedLimit; pass += 1) {
    const chunkEnd = Math.min(info.size, cursorOffset + maxBytes);
    const batch = readRangeWithOffsets(member.file, cursorOffset, chunkEnd, {
      trimPartialFirstLine: align,
      completeOnly: true,
    });
    if (batch.endOffset === null) break;
    align = false;
    cursorOffset = batch.endOffset;
    for (const e of batch.entries) {
      const produced = normalize(member, parseLines([e.line]), { offset: e.offset });
      for (const ev of produced) {
        if (firstOffset === null) firstOffset = e.offset;
        events.push(ev);
      }
      if (events.length >= boundedLimit) {
        cursorOffset = e.offset + Buffer.byteLength(e.line, 'utf8') + 1;
        break;
      }
    }
  }

  const nextBefore = gap
    ? (firstOffset ?? await previousLineEnd(member.file, start))
    : null;

  return {
    missing: false,
    stale: false,
    events,
    cursor: { fileId: info.fileId, offset: Math.min(cursorOffset, info.size) },
    hasMore: cursorOffset < info.size,
    gap,
    nextBefore,
  };
}

/**
 * Create a single adaptive follower for a session.
 *
 * @param {{
 *   member: { file: string, agent: string, key: string },
 *   onEvents: (events: any[], cursor: { fileId: string, offset: number }) => void,
 *   onResync?: (reason: 'file_switched' | 'file_truncated', cursor: { fileId: string, offset: number }) => void,
 *   onPoll?: (() => void) | null,
 *   normalize?: (member: any, records: any[], opts: any) => any[],
 *   activeMs?: number,
 *   idleMs?: number,
 *   maxChunkBytes?: number,
 *   maxSingleLineBytes?: number,
 * }} opts
 */
export function createAdaptiveFollower({
  member,
  onEvents,
  onResync = null,
  onPoll = null,
  normalize = eventsFor,
  activeMs = ACTIVE_POLL_MS,
  idleMs = IDLE_SUBSCRIBED_POLL_MS,
  maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
  maxSingleLineBytes = MAX_SINGLE_LINE_BYTES,
}) {
  const initial = statFileIdentity(member.file);
  let fileId = initial?.fileId ?? null;
  let offset = initial?.size ?? 0;
  let pendingSize = null;
  let align = false;
  let turnEventCount = 0;
  /** @type {'stopped' | 'idle' | 'active'} */
  let mode = 'stopped';
  /** @type {any} */
  let timer = null;
  let statCount = 0;
  let readCount = 0;

  function tick() {
    statCount += 1;
    try { onPoll?.(); } catch { /* non-fatal */ }
    const info = statFileIdentity(member.file);
    if (!info) return;

    // Detect replacement (`fileId` changed) or truncation (`size < offset`) -> resync (§6.3)
    if (fileId && info.fileId !== fileId) {
      fileId = info.fileId;
      offset = info.size;
      pendingSize = null;
      align = false;
      onResync?.('file_switched', { fileId, offset });
      return;
    }
    if (!fileId) {
      fileId = info.fileId;
    }
    if (info.size < offset) {
      offset = info.size;
      pendingSize = null;
      align = false;
      onResync?.('file_truncated', { fileId, offset });
      return;
    }
    if (info.size === offset || info.size === pendingSize) return;
    pendingSize = null;

    try {
      for (let pass = 0; pass < 8 && offset < info.size; pass += 1) {
        let chunkEnd = Math.min(info.size, offset + maxChunkBytes);
        const options = { trimPartialFirstLine: align, completeOnly: true };
        readCount += 1;
        let batch = readRangeWithOffsets(member.file, offset, chunkEnd, options);
        while (batch.endOffset === null && !align && chunkEnd < info.size && chunkEnd - offset < maxSingleLineBytes) {
          const nextEnd = Math.min(info.size, offset + Math.min(maxSingleLineBytes, (chunkEnd - offset) * 2));
          if (nextEnd === chunkEnd) break;
          chunkEnd = nextEnd;
          readCount += 1;
          batch = readRangeWithOffsets(member.file, offset, chunkEnd, options);
        }
        if (batch.endOffset === null) {
          if (align || chunkEnd - offset >= maxSingleLineBytes) {
            offset = chunkEnd;
            align = true;
            continue;
          }
          pendingSize = info.size;
          return;
        }
        align = false;
        offset = batch.endOffset;
        const events = [];
        for (const e of batch.entries) {
          events.push(...normalize(member, parseLines([e.line]), { offset: e.offset }));
        }
        if (events.length > 0) {
          turnEventCount += events.length;
          onEvents(events, { fileId, offset });
          return;
        }
      }
    } catch {
      // Transient I/O during live file rotation; retry next tick
    }
  }

  function setMode(nextMode) {
    if (mode === nextMode) return;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    mode = nextMode;
    if (mode === 'stopped') return;
    const ms = mode === 'active' ? activeMs : idleMs;
    timer = setInterval(tick, ms);
    timer.unref?.();
  }

  return {
    sync({ active, subscribers }) {
      if (active) setMode('active');
      else if (subscribers > 0) setMode('idle');
      else setMode('stopped');
    },
    stop() {
      setMode('stopped');
    },
    tick,
    resetTurnEventCount() {
      turnEventCount = 0;
    },
    getTurnEventCount() {
      return turnEventCount;
    },
    cursor() {
      if (!fileId) {
        const info = statFileIdentity(member.file);
        if (info) {
          fileId = info.fileId;
          offset = info.size;
        }
      }
      return fileId ? { fileId, offset } : null;
    },
    get mode() {
      return mode;
    },
    get offset() {
      return offset;
    },
    get fileId() {
      return fileId;
    },
    stats() {
      return { mode, offset, fileId, statCount, readCount, turnEventCount };
    },
  };
}
