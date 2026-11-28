/**
 * SSE v1 Frame Parser & Resumable Session Stream (§9.3, §11.1).
 *
 * Handles dotted v1 event types (`snapshot`, `transcript.events`, `turn.changed`,
 * `queue.changed`, `ask.opened`, `ask.closed`, `host.changed`, `session.superseded`,
 * `resync`, `gap`) as well as `: ping` comments and `id: <epoch>.<seq>` cursors.
 */

const FRAME_RE = /^(?:id: ([^\n]*)\n)?event: ([a-z0-9._-]+)\ndata: ([\s\S]*)$/i;

export function parseSseV1Chunk(buffered) {
  const frames = [];
  let heardFromServer = false;
  let lastId = null;
  let buf = buffered.replace(/\r\n/g, '\n');

  for (;;) {
    const i = buf.indexOf('\n\n');
    if (i < 0) break;
    const raw = buf.slice(0, i);
    buf = buf.slice(i + 2);
    if (!raw) continue;
    heardFromServer = true;

    if (raw.startsWith(':')) continue;

    const m = FRAME_RE.exec(raw);
    if (!m) continue;

    const id = m[1] || null;
    if (id) lastId = id;

    try {
      frames.push({ id, type: m[2], data: JSON.parse(m[3]) });
    } catch {
      // Skip malformed frame JSON rather than breaking the entire stream
    }
  }

  return { frames, heardFromServer, rest: buf, lastId };
}

export async function* readSseV1Frames(body, onHeartbeat, onId) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      const r = parseSseV1Chunk(buf);
      buf = r.rest;
      if (r.heardFromServer) onHeartbeat?.();
      for (const f of r.frames) yield f;
      if (r.lastId) onId?.(r.lastId);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // stream already aborted
    }
  }
}

export function formatCursor(cursor) {
  if (!cursor || !cursor.fileId || !Number.isFinite(cursor.offset)) return null;
  return `${cursor.fileId}:${cursor.offset}`;
}

export function parseCursor(raw) {
  if (typeof raw !== 'string') return null;
  const idx = raw.lastIndexOf(':');
  if (idx <= 0) return null;
  const fileId = raw.slice(0, idx);
  const offset = Number(raw.slice(idx + 1));
  if (!fileId || !Number.isSafeInteger(offset) || offset < 0) return null;
  return { fileId, offset };
}

/** Deduplicated append of incoming transcript events by stable event `id`. */
export function mergeEventsById(existing, incoming) {
  if (!incoming || !incoming.length) return { events: existing, added: [] };
  const seen = new Set(existing.map((e) => e.id));
  const added = [];
  for (const ev of incoming) {
    if (!seen.has(ev.id)) {
      seen.add(ev.id);
      added.push(ev);
    }
  }
  if (!added.length) return { events: existing, added };
  return { events: [...existing, ...added], added };
}

/**
 * Normalize an SSE v1 turn view (`state` + `outcome`) into the legacy/client Turn shape
 * (`status: 'running' | outcome`) so both v1 and existing views stay 100% consistent.
 */
export function normalizeClientTurn(v1Turn, fallbackKey = '') {
  if (!v1Turn) return null;
  const status = v1Turn.state === 'ended'
    ? (v1Turn.outcome ?? 'failed')
    : 'running';
  return {
    key: v1Turn.key ?? fallbackKey,
    turnId: v1Turn.turnId,
    agent: v1Turn.agent ?? null,
    state: v1Turn.state,
    status,
    outcome: v1Turn.outcome ?? null,
    canStop: v1Turn.canStop,
    stopReason: v1Turn.stopReason ?? undefined,
    startedAt: v1Turn.startedAt,
    endedAt: v1Turn.endedAt ?? null,
    error: v1Turn.error ?? null,
    tokens: v1Turn.tokens ?? null,
    eventCount: v1Turn.eventCount ?? 0,
    prompt: v1Turn.prompt ?? undefined,
  };
}

/**
 * High-level headless SSE v1 session stream controller (§11.1).
 * Handles snapshot, incremental transcript.events, turn/queue/ask/host changes,
 * Last-Event-ID reconnect, resync + `?after=<fileId>:<offset>` catchup, and 409 full reload.
 */
export function createSessionStream({
  key,
  openStream,
  fetchEventsAfter,
  fetchLatestEvents,
  onSnapshot,
  onEvents,
  onTurn,
  onQueue,
  onAskOpened,
  onAskClosed,
  onHostChanged,
  onSuperseded,
  onCaughtUp,
  onHeartbeat,
  onStateChange,
  onError,
  initialCursor = null,
  backoffBaseMs = 1000,
  backoffMaxMs = 30_000,
}) {
  let stopped = false;
  let lastEventId = null;
  let cursor = initialCursor;
  let everConnected = false;
  let attempt = 0;
  let timer = null;
  let closeCurrent = null;

  const scheduleReconnect = () => {
    if (stopped || timer) return;
    const wait = Math.min(backoffMaxMs, backoffBaseMs * 2 ** attempt);
    attempt += 1;
    onStateChange?.('reconnecting');
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, wait);
  };

  const MAX_CATCHUP_PAGES = 20;

  async function catchUpFromCursor() {
    if (stopped) return;
    onStateChange?.('resyncing');
    let afterStr = formatCursor(cursor);
    if (afterStr && fetchEventsAfter) {
      try {
        let totalAdded = 0;
        let firstAddedId = null;
        let hitGap = false;
        let pages = 0;
        while (afterStr && pages < MAX_CATCHUP_PAGES) {
          pages += 1;
          const res = await fetchEventsAfter(afterStr);
          if (stopped) return;
          if (res.cursor) cursor = res.cursor;
          if (res.events?.length) {
            totalAdded += res.events.length;
            if (firstAddedId === null) firstAddedId = res.events[0]?.id ?? null;
            onEvents?.(res.events, { catchup: true });
          }
          if (res.gap) {
            hitGap = true;
            break;
          }
          if (!res.hasMore) {
            if (totalAdded > 0) onCaughtUp?.(totalAdded, firstAddedId);
            onStateChange?.('online');
            return;
          }
          const nextAfter = formatCursor(res.cursor);
          if (!nextAfter || nextAfter === afterStr) {
            if (totalAdded > 0) onCaughtUp?.(totalAdded, firstAddedId);
            onStateChange?.('online');
            return;
          }
          afterStr = nextAfter;
        }
        if (!hitGap && pages < MAX_CATCHUP_PAGES) {
          if (totalAdded > 0) onCaughtUp?.(totalAdded, firstAddedId);
          onStateChange?.('online');
          return;
        }
      } catch (err) {
        // 409 cursor_stale -> fall back to full latest-page reload
        if ((err?.status ?? 0) !== 409) throw err;
      }
    }
    if (fetchLatestEvents) {
      const page = await fetchLatestEvents();
      if (stopped) return;
      if (page?.cursor) cursor = page.cursor;
      if (page?.events?.length) {
        onEvents?.(page.events, { catchup: true, replace: true });
      }
    }
    onStateChange?.('online');
  }

  async function handleFrame(frame) {
    if (stopped) return;
    attempt = 0;
    const wasConnected = everConnected;
    everConnected = true;
    if (frame.id) lastEventId = frame.id;

    const d = frame.data ?? {};
    if (d.cursor && frame.type !== 'snapshot' && frame.type !== 'resync') cursor = d.cursor;

    switch (frame.type) {
      case 'snapshot': {
        const snap = d.snapshot ?? d;
        const prevCursor = cursor;
        const snapCursor = snap.cursor ?? null;
        const needsCatchup = Boolean(
          prevCursor && snapCursor
          && (prevCursor.fileId !== snapCursor.fileId || snapCursor.offset > prevCursor.offset),
        );
        if (!needsCatchup && snapCursor) cursor = snapCursor;
        onSnapshot?.(snap);
        onStateChange?.('online');
        if (needsCatchup) {
          try {
            await catchUpFromCursor();
          } catch (err) {
            onError?.(err);
          }
        }
        break;
      }
      case 'transcript.events': {
        const evs = d.events ?? [];
        if (evs.length) onEvents?.(evs, { catchup: false });
        break;
      }
      case 'turn.changed': {
        onTurn?.(normalizeClientTurn(d.turn, key), d.turn ?? null);
        break;
      }
      case 'queue.changed': {
        onQueue?.(d.queued ?? [], d.queueLength ?? (d.queued?.length ?? 0));
        break;
      }
      case 'ask.opened': {
        if (d.ask) onAskOpened?.(d.ask);
        break;
      }
      case 'ask.closed': {
        onAskClosed?.(d.askId ?? null, d.reason ?? 'closed');
        break;
      }
      case 'host.changed': {
        onHostChanged?.(d.host ?? d.state ?? 'idle', typeof d.hostStartedAt === 'number' ? d.hostStartedAt : null);
        break;
      }
      case 'session.superseded': {
        onSuperseded?.(d.successorKey ?? d.newKey ?? null);
        break;
      }
      case 'resync': {
        const snap = d.snapshot ?? null;
        if (snap) onSnapshot?.(snap);
        if (wasConnected || cursor) {
          try {
            await catchUpFromCursor();
          } catch (err) {
            onError?.(err);
          }
        }
        break;
      }
      case 'gap': {
        if (d.resumeCursor) cursor = d.resumeCursor;
        try {
          await catchUpFromCursor();
        } catch (err) {
          onError?.(err);
        }
        break;
      }
      default:
        break;
    }
  }

  async function connect() {
    if (stopped) return;
    closeCurrent?.();
    closeCurrent = openStream({
      key,
      lastEventId,
      onFrame: (frame) => {
        onHeartbeat?.();
        void handleFrame(frame);
      },
      onHeartbeat: () => {
        onHeartbeat?.();
      },
      onId: (id) => { lastEventId = id; },
      onError: (err) => {
        if (stopped) return;
        onError?.(err);
        const status = err?.status;
        if (status === 401 || status === 403 || status === 404) {
          onStateChange?.('error');
          return;
        }
        scheduleReconnect();
      },
    });
  }

  void connect();

  return {
    reconnectNow() {
      if (stopped) return;
      if (timer) { clearTimeout(timer); timer = null; }
      attempt = 0;
      void connect();
    },
    setCursor(next) {
      cursor = next;
    },
    getCursor: () => cursor,
    getLastEventId: () => lastEventId,
    stop() {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      closeCurrent?.();
      closeCurrent = null;
    },
  };
}
