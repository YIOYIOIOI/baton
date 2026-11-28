import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { formatCursor, normalizeClientTurn } from '@baton/client-core';
import { useConnection } from './connection';
import { isStopwatchStale, STALE_AFTER_MS } from '../api/classify';
import { runAxisOf, isLying } from '../api/axes';
import { doingOf } from '../api/runs';
import { historyAfter } from '../api/eventHistory';
import * as haptics from '../feedback/haptics';
import type {
  Agent, BatonEvent, Effort, PendingAsk, QueuedMessage, RunAxis, SessionSnapshot, SessionState,
  Tick, TranscriptCursor, Turn, TurnView,
} from '../api/types';

/**
 * Real-time session state powered by SSE v1 (`snapshot`, `transcript.events`,
 * `turn.changed`, `queue.changed`, `ask.opened`, `ask.closed`, `host.changed`,
 * `session.superseded`, `resync`, `gap`) with `?after=<fileId>:<offset>` catchup
 * and compatibility with legacy test frames.
 */
export function useSessionLive(key: string) {
  const client = useConnection((s) => s.client);
  const lastHeardAt = useConnection((s) => s.lastHeardAt);

  const [events, setEvents] = useState<BatonEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [turn, setTurn] = useState<Turn | null>(null);
  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  const [queuedCount, setQueuedCount] = useState(0);
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<Effort | null>(null);
  const [agent, setAgent] = useState<Agent | null>(null);
  const [tick, setTick] = useState<Tick | null>(null);
  const [ask, setAsk] = useState<PendingAsk | null>(null);
  const [host, setHost] = useState<'busy' | 'waiting' | null>(null);
  const [supersededKey, setSupersededKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const lastEventAt = useRef<number | null>(null);
  const resumeAt = useRef(0);
  const lastFrameId = useRef<string | null>(null);
  const cursorRef = useRef<TranscriptCursor | null>(null);
  const eventIds = useRef<Set<string>>(new Set());
  const [caughtUp, setCaughtUp] = useState(0);
  const [caughtUpFrom, setCaughtUpFrom] = useState<string | null>(null);
  const doing = useMemo(() => doingOf(events), [events]);

  const append = useCallback((incoming: BatonEvent[]) => {
    if (!incoming.length) return;
    lastEventAt.current = Date.now();
    const add = incoming.filter((e) => {
      if (eventIds.current.has(e.id)) return false;
      eventIds.current.add(e.id);
      return true;
    });
    if (!add.length) return;
    setEvents((prev) => [...prev, ...add]);
  }, []);

  const replaceEvents = useCallback((incoming: BatonEvent[]) => {
    eventIds.current = new Set();
    const fresh: BatonEvent[] = [];
    for (const e of incoming) {
      if (!eventIds.current.has(e.id)) {
        eventIds.current.add(e.id);
        fresh.push(e);
      }
    }
    setEvents(fresh);
  }, []);

  const versions = useRef({ turn: 0, ask: 0, count: 0 });
  const scopeVersion = useRef(0);
  const nextRequest = useRef(0);
  const appliedRequest = useRef(0);
  const recoverAccess = useCallback(() => {
    const current = useConnection.getState();
    if (client && current.client === client && current.principalAccess === null) void current.probe();
  }, [client]);

  const refreshState = useCallback(async (refreshTurn = true) => {
    if (!client) return;
    if (refreshTurn) recoverAccess();
    const version = scopeVersion.current;
    const initial = { ...versions.current };
    const request = ++nextRequest.current;
    const st: SessionState = await client.state(key);
    if (version !== scopeVersion.current || request < appliedRequest.current) return;
    appliedRequest.current = request;
    if (refreshTurn && initial.turn === versions.current.turn) setTurn(st.latestTurn);
    setQueued(st.queued);
    if (initial.count === versions.current.count) setQueuedCount(st.queued.length);
    setModel(st.model ?? null);
    setEffort(st.effort ?? null);
    if (st.agent) setAgent(st.agent);
    if (initial.ask === versions.current.ask) setAsk(st.pendingAsk ?? null);
    setHost(st.host ?? null);
  }, [client, key, recoverAccess]);

  useEffect(() => {
    if (!client) return;

    let stopped = false;
    let stop: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let hasPage = false;
    let recoverSince: number | null = null;
    let recoverByCursor = false;
    let generation = 0;
    resumeAt.current = 0;
    lastFrameId.current = null;
    cursorRef.current = null;
    eventIds.current = new Set();
    setEvents([]);
    setNextBefore(null);
    setSupersededKey(null);
    setLoading(true);
    let everConnected = false;

    const schedule = () => {
      if (stopped || timer) return;
      const wait = Math.min(30_000, 1000 * 2 ** attempt);
      attempt += 1;
      timer = setTimeout(() => { timer = null; void connect(); }, wait);
    };

    const applyV1Turn = (raw: TurnView | null) => {
      const normalized = normalizeClientTurn(raw, key) as Turn | null;
      setTurn(normalized);
      if (normalized && normalized.status !== 'running') {
        if (normalized.status === 'ok') haptics.success();
        else if (normalized.status === 'failed' || normalized.status === 'anomaly') haptics.fail();
      }
    };

    const applySnapshot = (snap: Partial<SessionSnapshot>, { preserveCursor = false } = {}) => {
      if (!preserveCursor && snap.cursor) cursorRef.current = snap.cursor;
      if (snap.agent) setAgent(snap.agent as Agent);
      if (snap.host === 'busy' || snap.host === 'waiting') setHost(snap.host);
      else if (snap.host === 'idle') setHost(null);
      if (Array.isArray(snap.queued)) {
        setQueued(snap.queued.map((q) => ({ id: q.id, text: q.text, queuedAt: q.queuedAt })));
        setQueuedCount(snap.queueLength ?? snap.queued.length);
      } else if (typeof snap.queueLength === 'number') {
        setQueuedCount(snap.queueLength);
      }
      if ('pendingAsk' in snap) setAsk((snap.pendingAsk as PendingAsk | null) ?? null);
      if ('turn' in snap) setTurn(normalizeClientTurn(snap.turn, key) as Turn | null);
    };

    const MAX_CATCHUP_PAGES = 20;

    async function catchUpByCursor(active: () => boolean) {
      let afterStr = formatCursor(cursorRef.current);
      if (afterStr && typeof client!.eventsAfter === 'function') {
        try {
          let totalFresh = 0;
          let firstFreshId: string | null = null;
          let hitGap = false;
          let pages = 0;
          while (afterStr && pages < MAX_CATCHUP_PAGES) {
            pages += 1;
            const res = await client!.eventsAfter(key, afterStr, 200);
            if (!active()) return true;
            if (res.cursor) cursorRef.current = res.cursor;
            if (res.events.length) {
              const fresh = res.events.filter((e) => !eventIds.current.has(e.id));
              if (fresh.length) {
                totalFresh += fresh.length;
                if (firstFreshId === null) firstFreshId = fresh[0].id;
              }
              append(res.events);
            }
            if (res.gap) {
              hitGap = true;
              break;
            }
            if (!res.hasMore) {
              if (totalFresh > 0) {
                setCaughtUp(totalFresh);
                setCaughtUpFrom(firstFreshId);
              }
              return true;
            }
            const nextAfter = formatCursor(res.cursor);
            if (!nextAfter || nextAfter === afterStr) {
              if (totalFresh > 0) {
                setCaughtUp(totalFresh);
                setCaughtUpFrom(firstFreshId);
              }
              return true;
            }
            afterStr = nextAfter;
          }
          if (!hitGap && pages < MAX_CATCHUP_PAGES) {
            if (totalFresh > 0) {
              setCaughtUp(totalFresh);
              setCaughtUpFrom(firstFreshId);
            }
            return true;
          }
        } catch (e) {
          if ((e as { status?: number })?.status !== 409) throw e;
        }
      }
      const page = await client!.events(key, { limit: 50 });
      if (!active()) return true;
      if (page.cursor) cursorRef.current = page.cursor;
      if (page.endOffset != null) resumeAt.current = page.endOffset;
      replaceEvents(page.events);
      setNextBefore(page.nextBefore);
      return true;
    }

    async function connect() {
      if (stopped) return;
      const version = ++generation;
      scopeVersion.current++;
      const active = () => !stopped && generation === version;

      if (!hasPage) {
        try {
          const page = await client!.events(key, { limit: 50 });
          if (!active()) return;
          append(page.events);
          setNextBefore(page.nextBefore);
          resumeAt.current = page.endOffset ?? page.events[page.events.length - 1]?.offset ?? 0;
          if (page.cursor) cursorRef.current = page.cursor;
          hasPage = true;
          setLoading(false);
        } catch (e) {
          if (!active()) return;
          setErr((e as Error).message);
          setLoading(false);
          schedule();
          return;
        }
      }
      if (recoverByCursor) {
        try {
          await catchUpByCursor(active);
          if (!active()) return;
          recoverByCursor = false;
        } catch (e) {
          if (active()) { setErr((e as Error).message); schedule(); }
          return;
        }
      } else if (recoverSince !== null) {
        try {
          const page = await historyAfter(recoverSince, (before) => client!.events(key, { before, limit: 200 }), active);
          if (!active()) return;
          append(page.events);
          resumeAt.current = page.endOffset;
          recoverSince = null;
        } catch (e) {
          if (active()) { setErr((e as Error).message); schedule(); }
          return;
        }
      }
      void refreshState().catch(() => {});
      const resuming = everConnected;
      let backfilled = 0;

      const handleIncomingEvents = (incoming: BatonEvent[]) => {
        if (resuming && backfilled === 0) {
          const fresh = incoming.filter((e) => !eventIds.current.has(e.id));
          if (fresh.length) {
            backfilled = fresh.length;
            setCaughtUp(fresh.length);
            setCaughtUpFrom(fresh[0].id);
          }
        }
        append(incoming);
      };

      stop = client!.stream(
        key,
        (f) => {
          if (!active()) return;
          if (f.type === 'ask' || f.type === 'ask_end' || f.type === 'ask.opened' || f.type === 'ask.closed') {
            versions.current.ask++;
          }
          if (f.type === 'turn_start' || f.type === 'turn_end' || f.type === 'turn_control' || f.type === 'turn.changed') {
            versions.current.turn++;
          }
          if (f.type === 'tick' || f.type === 'queue.changed') {
            versions.current.count++;
          }
          attempt = 0;
          setErr(null);
          everConnected = true;

          switch (f.type) {
            case 'snapshot': {
              const snap = (f.data.snapshot ?? f.data) as Partial<SessionSnapshot>;
              versions.current.turn++;
              versions.current.ask++;
              versions.current.count++;
              applySnapshot(snap);
              recoverAccess();
              break;
            }
            case 'transcript.events': {
              if (f.data.cursor) cursorRef.current = f.data.cursor;
              handleIncomingEvents(f.data.events ?? []);
              break;
            }
            case 'events': {
              handleIncomingEvents(f.data.events ?? []);
              break;
            }
            case 'turn.changed': {
              applyV1Turn(f.data.turn ?? null);
              break;
            }
            case 'queue.changed': {
              setQueued(f.data.queued ?? []);
              setQueuedCount(f.data.queueLength ?? (f.data.queued?.length ?? 0));
              break;
            }
            case 'ask.opened': {
              setAsk(f.data.ask);
              haptics.success();
              break;
            }
            case 'ask.closed': {
              setAsk(null);
              break;
            }
            case 'host.changed': {
              const st = f.data.host ?? f.data.state;
              setHost(st === 'busy' || st === 'waiting' ? st : null);
              break;
            }
            case 'session.superseded': {
              const nextKey = f.data.successorKey ?? f.data.newKey ?? null;
              if (nextKey && nextKey !== key) setSupersededKey(nextKey);
              break;
            }
            case 'resync': {
              const prevCursor = cursorRef.current;
              if (f.data.snapshot) applySnapshot(f.data.snapshot, { preserveCursor: Boolean(prevCursor) });
              if (prevCursor && typeof client!.eventsAfter === 'function') {
                void catchUpByCursor(active).catch(() => {});
              } else if (f.data.snapshot?.cursor) {
                cursorRef.current = f.data.snapshot.cursor;
              }
              break;
            }
            case 'gap': {
              if (f.data.resumeCursor) {
                cursorRef.current = f.data.resumeCursor;
                recoverByCursor = true;
              } else {
                recoverSince = resumeAt.current;
              }
              stop?.();
              void connect();
              break;
            }
            case 'ask': {
              setAsk(f.data);
              haptics.success();
              break;
            }
            case 'ask_end': {
              setAsk(null);
              break;
            }
            case 'tick': {
              setTick(f.data);
              setQueuedCount(f.data.queued ?? 0);
              recoverAccess();
              break;
            }
            case 'turn_start':
            case 'turn_control': {
              setTurn(f.data);
              break;
            }
            case 'turn_end': {
              setTurn(f.data);
              if (f.data.status === 'ok') haptics.success();
              else if (f.data.status === 'failed' || f.data.status === 'anomaly') haptics.fail();
              void refreshState(false).catch(() => {});
              break;
            }
            default:
              break;
          }
        },
        (e) => {
          if (!active()) return;
          setErr(e.message);
          const status = (e as { status?: number })?.status;
          if (status === 401 || status === 403 || status === 404) return;
          schedule();
        },
        {
          lastEventId: lastFrameId.current ?? String(resumeAt.current),
          onId: (id) => {
            if (!active()) return;
            lastFrameId.current = id;
            const n = Number(id);
            if (Number.isSafeInteger(n) && n > resumeAt.current) resumeAt.current = n;
          },
        },
      );
    }

    const reconnectNow = () => {
      if (stopped) return;
      recoverAccess();
      if (timer) { clearTimeout(timer); timer = null; }
      attempt = 0;
      stop?.();
      void connect();
    };

    void connect();

    const watchdog = setInterval(() => {
      if (stopped || timer) return;
      const heard = useConnection.getState().lastHeardAt;
      if (heard > 0 && Date.now() - heard > STALE_AFTER_MS) reconnectNow();
    }, 5000);

    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') reconnectNow();
    });
    if (Platform.OS === 'web') window.addEventListener('online', recoverAccess);

    return () => {
      stopped = true;
      scopeVersion.current++;
      if (timer) clearTimeout(timer);
      clearInterval(watchdog);
      sub.remove();
      if (Platform.OS === 'web') window.removeEventListener('online', recoverAccess);
      stop?.();
    };
  }, [client, key, append, replaceEvents, refreshState, recoverAccess]);

  const loadOlder = useCallback(async () => {
    if (!client || nextBefore === null || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await client.events(key, { before: nextBefore, limit: 50 });
      const older = page.events.filter((e) => !eventIds.current.has(e.id));
      for (const e of older) eventIds.current.add(e.id);
      setEvents((prev) => (older.length ? [...older, ...prev] : prev));
      setNextBefore(page.nextBefore);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingOlder(false);
    }
  }, [client, key, nextBefore, loadingOlder]);

  const stale = lastHeardAt > 0 && isStopwatchStale(lastHeardAt, nowMs);
  const run: RunAxis | null = runAxisOf(turn, lastEventAt.current, nowMs);

  const elapsedMs = tick?.running
    ? (stale ? tick.elapsedMs : tick.elapsedMs + (nowMs - lastHeardAt))
    : (turn?.status === 'running'
      ? (stale ? Math.max(0, lastHeardAt + STALE_AFTER_MS - turn.startedAt) : nowMs - turn.startedAt)
      : 0);

  return {
    events, turn, tick, queued, queuedCount, loading, err, doing, model, effort, agent, host,
    supersededKey,
    ask,
    clearAsk: () => { versions.current.ask++; setAsk(null); },
    loadOlder, loadingOlder, hasOlder: nextBefore !== null, refreshState,
    caughtUp,
    caughtUpFrom,
    clearCaughtUp: () => { setCaughtUp(0); setCaughtUpFrom(null); },
    run,
    stopwatchStale: stale,
    lying: isLying(run, stale),
    elapsedMs: Math.max(0, elapsedMs),
    setQueued,
  };
}
