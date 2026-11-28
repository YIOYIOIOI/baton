import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  canRetrySend,
  createSessionStream,
  mergeEventsById,
  normalizeClientTurn,
  sendIntent,
  type ConnectionState,
  type TranscriptCursor,
} from '@baton/client-core';
import { ApiError, api, type Ev, type PendingAsk, type QueueItemView, type SessionSnapshot, type TurnView } from './api';
import { AskCard } from './Ask';
import { useAgentCapability } from './capabilities';
import { useMember } from './Shell';
import { openSessionTerminal, useCanOpenTerminal, useOpeningTerminal } from './terminal';
import { FileBrowser } from './FileBrowser';
import { InfoPanel, useSessionInfo } from './InfoPanel';
import { useI18n } from './i18n';
import { setPrefs, usePrefs } from './prefs';
import { attachmentSuffix, isImageName, type Attachment } from './attach';
import { pastedName, useFileDrop } from './useFileDrop';
import { useStickToBottom } from './useStickToBottom';
import { clearPendingSend, DraftScope, readPendingSend, savePendingSend, useDraft, type PendingSend } from './drafts';
import { doingOf, group } from './runs';
import { Composer } from './conversation/Composer';
import { QueueBar, TurnNotice, dismissFail, dismissedFails, type FailedNotice } from './conversation/QueueBar';
import { ConvHead, StreamView } from './conversation/Stream';
import './conversation.css';

function revokePreview(a?: { previewUri: string | null } | null) {
  if (a?.previewUri?.startsWith('blob:')) URL.revokeObjectURL(a.previewUri);
}

function tossToTurn(conv: HTMLElement | null) {
  if (!conv || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const from = conv.querySelector('.composer .send');
  const to = conv.querySelector<HTMLElement>('.turnbar-ball');
  const view = conv.querySelector('.conv-scroll');
  if (!from || !to || !view) return;

  const a = from.getBoundingClientRect();
  const b = to.getBoundingClientRect();
  const v = view.getBoundingClientRect();
  const h = conv.getBoundingClientRect();
  if (b.top < v.top || b.bottom > v.bottom) return;

  const x0 = a.left + a.width / 2 - h.left;
  const y0 = a.top + a.height / 2 - h.top;
  const x1 = b.left + b.width / 2 - h.left;
  const y1 = b.top + b.height / 2 - h.top;
  const lift = Math.min(150, Math.max(60, Math.hypot(x1 - x0, y1 - y0) * 0.22));
  const cx = (x0 + x1) / 2;
  const cy = Math.min(y0, y1) - lift * 2;

  const frames: Keyframe[] = [];
  const N = 20;
  for (let i = 0; i <= N; i += 1) {
    const t = i / N;
    const q = 1 - t;
    const x = q * q * x0 + 2 * q * t * cx + t * t * x1;
    const y = q * q * y0 + 2 * q * t * cy + t * t * y1;
    const s = t < 0.15 ? 0.55 + t * 3 : 1;
    frames.push({ transform: `translate(${x}px, ${y}px) scale(${s})`, opacity: 1 });
  }
  frames.push({ transform: `translate(${x1}px, ${y1 + 2}px) scale(1.3, 0.7)`, opacity: 0 });

  const dot = document.createElement('span');
  dot.className = 'toss-dot';
  dot.setAttribute('aria-hidden', 'true');
  conv.appendChild(dot);
  const flight = dot.animate(frames, { duration: 640, easing: 'linear', fill: 'forwards' });
  flight.onfinish = () => {
    dot.remove();
    to.animate(
      [
        { transform: 'none' },
        { transform: 'translateY(2px) scale(1.22, 0.8)', offset: 0.35 },
        { transform: 'translateY(-2px) scale(0.95, 1.05)', offset: 0.7 },
        { transform: 'none' },
      ],
      { duration: 420, easing: 'ease-out' },
    );
  };
  flight.oncancel = () => dot.remove();
}

type LiveTurnState = {
  turnId: string | null;
  running: boolean;
  startedAt: number | null;
  canStop?: boolean;
  stopping?: boolean;
  lastHeardAt: number;
};

type Cached = {
  events: Ev[];
  before: number | null;
  cursor: TranscriptCursor | null;
  turnState: LiveTurnState | null;
  hostBusy: boolean;
  hostStartedAt: number | null;
  ask: PendingAsk | null;
  queued: { id: string; text: string }[];
  scrollTop: number;
  atBottom: boolean;
};

const CACHE = new Map<string, Cached>();
const CACHE_MAX = 12;

function remember(key: string, v: Cached) {
  CACHE.delete(key);
  CACHE.set(key, v);
  while (CACHE.size > CACHE_MAX) CACHE.delete(CACHE.keys().next().value as string);
}

function mergeLatest(cached: Ev[], page: Ev[]): Ev[] | null {
  if (!page.length) return cached;
  const at = cached.findIndex((e) => e.id === page[0].id);
  if (at < 0) return null;
  const last = cached.findIndex((e) => e.id === page[page.length - 1].id);
  const newer = last >= 0 ? cached.slice(last + 1) : [];
  return [...cached.slice(0, at), ...page, ...newer];
}

function useWide(q = '(min-width: 1100px)'): boolean {
  const [w, setW] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setW(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [q]);
  return w;
}

export function Conversation({ sessionKey }: { sessionKey: string }) {
  const { t } = useI18n();
  const scope = useContext(DraftScope);
  const cacheKey = scope ? JSON.stringify([scope, sessionKey]) : null;
  const [hit] = useState(() => (cacheKey ? CACHE.get(cacheKey) ?? null : null));

  const [events, setEvents] = useState<Ev[]>(hit?.events ?? []);
  const [before, setBefore] = useState<number | null>(hit?.before ?? null);
  const [streamCursor, setStreamCursor] = useState<{ cursor: TranscriptCursor | null } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderErr, setOlderErr] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const [ready, setReady] = useState(!!hit);
  const [connState, setConnState] = useState<ConnectionState>('online');
  const [caughtUp, setCaughtUp] = useState<{ count: number; beforeId: string | null } | null>(null);
  const [supersededKey, setSupersededKey] = useState<string | null>(null);

  const [turnState, setTurnState] = useState<LiveTurnState | null>(hit?.turnState ?? null);
  const [hostBusy, setHostBusy] = useState(hit?.hostBusy ?? false);
  const [hostStartedAt, setHostStartedAt] = useState<number | null>(hit?.hostStartedAt ?? null);
  const [queued, setQueued] = useState<{ id: string; text: string }[]>(hit?.queued ?? []);
  const [ask, setAsk] = useState<PendingAsk | null>(hit?.ask ?? null);
  const [failed, setFailed] = useState<FailedNotice | null>(null);
  const [stopReply, setStopReply] = useState<{ turnId: string; note: string; stopping?: boolean } | null>(null);

  const [recovered] = useState(() => readPendingSend(scope, sessionKey));
  const [draft, saveDraft] = useDraft(sessionKey, recovered?.draft);
  const draftValue = useRef(draft);
  const setDraft = useCallback((text: string) => { draftValue.current = text; saveDraft(text); }, [saveDraft]);

  const expiredSend = () => new ApiError(0, 'send_window_expired', t('conv.expiredSend'), t('conv.expiredSendHelp'));
  const [sendErr, setSendErr] = useState<ApiError | null>(() => {
    if (!recovered || draft !== recovered.draft) return null;
    if (!canRetrySend(recovered.startedAt)) return expiredSend();
    return new ApiError(
      0,
      'send_unconfirmed',
      t('conv.sendUnconfirmed'),
      t(recovered.fork ? 'conv.retryFork' : recovered.when === 'interrupt' ? 'conv.retryInterrupt' : 'conv.retryUnconfirmed'),
    );
  });

  const [sending, setSending] = useState(false);
  const delivery = useRef<PendingSend | null>(recovered);
  const submitting = useRef(false);
  const [uploading, setUploading] = useState(0);
  const [atts, setAtts] = useState<Attachment[]>(() => (recovered && draft === recovered.draft ? recovered.attachments : []));
  const [files, setFiles] = useState(false);
  const [forked, setForked] = useState(false);

  const prefs = usePrefs();
  const wide = useWide();
  const [narrowInfo, setNarrowInfo] = useState(false);
  const infoOpen = wide ? prefs.infoPanel : narrowInfo;
  const toggleInfo = () => (wide ? setPrefs({ infoPanel: !prefs.infoPanel }) : setNarrowInfo((v) => !v));

  const lastAgentText = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i];
      if (e.kind === 'text' && e.role === 'agent') return e.text;
    }
    return null;
  }, [events]);
  const doing = useMemo(() => doingOf(events), [events]);
  const items = useMemo(() => group(events), [events]);

  const sentTurns = useRef(new Map<string, string>());
  const localSeq = useRef(0);
  const [echo, setEcho] = useState<{
    turnId: string; text: string; startedAt: number | null; baseline: Set<string> | null;
  } | null>(null);
  const echoShown = useMemo(() => {
    if (!echo) return null;
    const landed = events.some((e) => e.kind === 'text' && e.role === 'user'
      && (!echo.baseline || !echo.baseline.has(e.id))
      && (echo.startedAt === null || (Date.parse(e.ts) || 0) >= echo.startedAt - 2000));
    return landed ? null : echo;
  }, [echo, events]);

  const { ref: scroller, onScroll: onStickScroll, scrollToBottom, restoreTo, showJump } = useStickToBottom<HTMLDivElement>();

  const live = useRef<{
    events: Ev[];
    before: number | null;
    cursor: TranscriptCursor | null;
    turnState: LiveTurnState | null;
    hostBusy: boolean;
    hostStartedAt: number | null;
    ask: PendingAsk | null;
    queued: { id: string; text: string }[];
  }>({ events, before, cursor: hit?.cursor ?? null, turnState, hostBusy, hostStartedAt, ask, queued });

  useEffect(() => {
    live.current = {
      events,
      before,
      cursor: streamCursor?.cursor ?? live.current.cursor,
      turnState,
      hostBusy,
      hostStartedAt,
      ask,
      queued,
    };
  });

  const lastScroll = useRef({ top: hit?.scrollTop ?? 0, atBottom: hit?.atBottom ?? true });
  useEffect(() => () => {
    const v = live.current;
    if (cacheKey && v.events.length) {
      remember(cacheKey, {
        ...v,
        scrollTop: lastScroll.current.top,
        atBottom: lastScroll.current.atBottom,
      });
    }
  }, [cacheKey]);

  // Initial page load
  useEffect(() => {
    let alive = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const load = () => api
      .events(sessionKey, { limit: 60 })
      .then((page) => {
        if (!alive) return;
        const fresh = [...new Map(page.events.map((event) => [event.id, event])).values()];
        const merged = hit ? mergeLatest(live.current.events, fresh) : null;
        if (merged) {
          setEvents(merged);
        } else {
          setEvents(fresh);
          setBefore(page.nextBefore);
        }
        setReady(true);
        setErr(null);
        setStreamCursor({ cursor: page.cursor ?? null });
      })
      .catch((e: ApiError) => {
        if (!alive) return;
        if (e.status === 401) window.location.href = '/pair';
        else {
          setErr(e);
          retry = setTimeout(load, delay);
          delay = Math.min(delay * 2, 30_000);
        }
        setReady(true);
      });
    void load();
    return () => {
      alive = false;
      clearTimeout(retry);
    };
  }, [sessionKey, hit]);

  const restoring = useRef(hit && !hit.atBottom ? hit.scrollTop : null);
  useLayoutEffect(() => {
    if (!ready) return;
    const top = restoring.current;
    restoring.current = null;
    if (top !== null) {
      restoreTo(top);
      return;
    }
    scrollToBottom('auto');
  }, [ready, sessionKey, scrollToBottom, restoreTo]);

  // SSE v1 live stream via @baton/client-core createSessionStream
  useEffect(() => {
    if (streamCursor === null) return undefined;

    const applyTurn = (raw: TurnView | null) => {
      const now = Date.now();
      if (!raw) {
        setTurnState((prev) => ({
          turnId: null,
          running: false,
          startedAt: null,
          canStop: undefined,
          stopping: false,
          lastHeardAt: prev ? now : now,
        }));
        return;
      }
      const tNorm = normalizeClientTurn(raw, sessionKey);
      const isRunning = raw.state !== 'ended';
      if (isRunning && raw.prompt) {
        setEcho({ turnId: raw.turnId, text: raw.prompt, startedAt: raw.startedAt, baseline: null });
      } else if (!isRunning) {
        setEcho((prev) => (prev?.turnId === raw.turnId ? null : prev));
      }

      if (isRunning) {
        setFailed(null);
      } else {
        const outcome = raw.outcome ?? tNorm?.status;
        if (
          (outcome === 'failed' || outcome === 'anomaly' || outcome === 'handoff' || outcome === 'unconfirmed')
          && raw.error
          && !dismissedFails().includes(raw.turnId)
        ) {
          const mine = sentTurns.current.get(raw.turnId) ?? null;
          if (outcome === 'unconfirmed' || mine !== null || (raw.endedAt && Date.now() - raw.endedAt < 30 * 60_000)) {
            setFailed({
              turnId: raw.turnId,
              error: raw.error,
              text: mine,
              handoff: outcome === 'handoff',
              unconfirmed: outcome === 'unconfirmed',
            });
          }
        }
      }

      setTurnState({
        turnId: raw.turnId,
        running: isRunning,
        startedAt: isRunning ? raw.startedAt : null,
        canStop: raw.canStop,
        stopping: Boolean(raw.stopping || raw.stopReason || raw.state === 'stopping'),
        lastHeardAt: now,
      });
    };

    const stream = createSessionStream({
      key: sessionKey,
      initialCursor: streamCursor.cursor,
      openStream: api.openStreamV1,
      fetchEventsAfter: (after: string) => api.eventsAfter(sessionKey, after, 200),
      fetchLatestEvents: () => api.events(sessionKey, { limit: 60 }),
      onSnapshot: (snap: SessionSnapshot) => {
        setErr(null);
        const isHostBusy = snap.host === 'busy';
        setHostBusy(isHostBusy);
        setHostStartedAt((prev) => (isHostBusy ? (snap.hostStartedAt ?? prev ?? Date.now()) : null));
        setQueued((snap.queued ?? []).map((q: QueueItemView) => ({ id: q.id, text: q.text })));
        setAsk((snap.pendingAsk as PendingAsk | null) ?? null);
        if (snap.turn) {
          applyTurn(snap.turn);
        } else {
          setTurnState({
            turnId: null,
            running: Boolean(snap.running && !isHostBusy),
            startedAt: snap.running ? (snap.hostStartedAt ?? Date.now()) : null,
            lastHeardAt: Date.now(),
          });
        }
      },
      onEvents: (incoming: Ev[], meta?: { catchup?: boolean; replace?: boolean }) => {
        if (meta?.replace) {
          const dedup = [...new Map(incoming.map((e) => [e.id, e])).values()];
          setEvents(dedup);
          return;
        }
        setEvents((prev) => mergeEventsById(prev, incoming).events);
      },
      onCaughtUp: (count: number, firstId: string | null) => {
        if (count > 0) setCaughtUp({ count, beforeId: firstId });
      },
      onTurn: (_norm: unknown, raw: TurnView | null) => {
        applyTurn(raw);
      },
      onQueue: (list: QueueItemView[]) => {
        setQueued((list ?? []).map((q) => ({ id: q.id, text: q.text })));
      },
      onAskOpened: (a: PendingAsk) => setAsk(a),
      onAskClosed: () => setAsk(null),
      onHostChanged: (host: string, startedAt?: number | null) => {
        const nextBusy = host === 'busy';
        setHostBusy(nextBusy);
        setHostStartedAt((prev) => (nextBusy ? (startedAt ?? prev ?? Date.now()) : null));
      },
      onSuperseded: (nextKey: string | null) => {
        if (nextKey && nextKey !== sessionKey) setSupersededKey(nextKey);
      },
      onHeartbeat: () => {
        const now = Date.now();
        setTurnState((prev) => (prev ? { ...prev, lastHeardAt: now } : prev));
      },
      onStateChange: (nextState: ConnectionState) => {
        setConnState(nextState);
      },
      onError: (e: ApiError) => {
        if (e?.status === 401) window.location.href = '/welcome';
      },
    });

    const onOnline = () => stream.reconnectNow();
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
      stream.stop();
    };
  }, [sessionKey, streamCursor]);

  const onScroll = useCallback(() => {
    onStickScroll();
    const el = scroller.current;
    if (!el) return;
    lastScroll.current = { top: el.scrollTop, atBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 80 };
  }, [onStickScroll, scroller]);

  const prepend = useRef<number | null>(null);
  const loadOlder = useCallback(() => {
    if (before == null || loadingOlder) return;
    setLoadingOlder(true);
    setOlderErr(false);
    api
      .events(sessionKey, { before, limit: 60 })
      .then((page) => {
        if (page.nextBefore !== null && page.nextBefore >= before) throw new Error('翻页游标没有往前走');
        const seen = new Set(live.current.events.map((x) => x.id));
        const add = page.events.filter((x) => !seen.has(x.id));
        if (add.length) {
          prepend.current = scroller.current?.scrollHeight ?? null;
          setEvents((prev) => [...add, ...prev]);
        }
        setBefore(page.nextBefore);
      })
      .catch(() => setOlderErr(true))
      .finally(() => setLoadingOlder(false));
  }, [before, loadingOlder, sessionKey, scroller]);

  useLayoutEffect(() => {
    const h = prepend.current;
    prepend.current = null;
    const el = scroller.current;
    if (h !== null && el) el.scrollBy({ top: el.scrollHeight - h, behavior: 'instant' });
  }, [events, scroller]);

  const olderMark = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = scroller.current;
    const mark = olderMark.current;
    if (!root || !mark || !ready || before == null || loadingOlder || olderErr) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadOlder();
      },
      { root, rootMargin: '600px 0px 0px 0px' },
    );
    io.observe(mark);
    return () => io.disconnect();
  }, [ready, before, loadingOlder, olderErr, loadOlder, scroller]);

  const running = Boolean(turnState?.running || hostBusy);
  const reply = running && stopReply?.turnId === turnState?.turnId ? stopReply : null;
  const monitorOnly = turnState?.canStop === false || reply?.stopping === false;
  const stopping = turnState?.stopping || reply?.stopping;
  const canInterrupt = !running || (!monitorOnly && !stopping);
  const stopNote = running && (monitorOnly
    ? t('conv.stopOnDesktop')
    : stopping ? t('conv.stopping') : reply?.note);

  async function submit(forkChoice?: boolean, interruptChoice?: boolean) {
    const text = draft.trim();
    if ((!text && !atts.length) || submitting.current) return;
    if (uploading > 0) return;
    submitting.current = true;
    setSending(true);
    setSendErr(null);
    setForked(false);
    setCaughtUp(null);
    try {
      const full = text + attachmentSuffix(atts);
      const previous = readPendingSend(scope, sessionKey) ?? delivery.current;
      const resume = forkChoice === undefined && interruptChoice === undefined && previous?.message === full;
      const fork = resume ? previous.fork : !!forkChoice;
      const interrupt = resume ? previous.when === 'interrupt' : !!interruptChoice;

      localSeq.current += 1;
      const local = `local:${localSeq.current}`;
      const request = sendIntent(previous, full, fork, interrupt ? 'interrupt' : 'auto');
      if (!canRetrySend(request.startedAt)) throw expiredSend();
      const intent: PendingSend = {
        ...request,
        draft,
        attachments: atts.map((file) => ({ ...file, previewUri: null })),
      };
      if (!savePendingSend(scope, sessionKey, intent)) {
        throw new ApiError(0, 'send_storage', t('conv.sendStorage'), t('conv.sendStorageFix'));
      }
      delivery.current = intent;
      const shown = full;
      const willQueue = running && !fork;
      if (!fork) {
        if (!willQueue) {
          const baseline = new Set(live.current.events.filter((x) => x.kind === 'text' && x.role === 'user').map((x) => x.id));
          setEcho({ turnId: local, text: shown, startedAt: null, baseline });
        }
        setDraft('');
        scrollToBottom();
      }
      let r: { turnId?: string; queued?: boolean } | null;
      try {
        r = await api.send(sessionKey, intent.message, intent.fork, intent.when, intent.id);
        clearPendingSend(scope, sessionKey, intent.id);
        delivery.current = null;
      } catch (e) {
        setEcho((prev) => (prev?.turnId === local ? null : prev));
        if (!fork && !draftValue.current) setDraft(draft);
        throw e;
      }
      if (r?.turnId) {
        const turnId = r.turnId;
        sentTurns.current.set(turnId, shown);
        setEcho((prev) => (prev?.turnId === local ? { ...prev, turnId } : prev));
      } else {
        setEcho((prev) => (prev?.turnId === local ? null : prev));
      }
      if (!fork) tossToTurn(scroller.current?.closest('.conv') as HTMLElement | null);
      if (fork && draftValue.current === draft) setDraft('');
      atts.forEach(revokePreview);
      setAtts((current) => current.filter((item) => !atts.includes(item)));
      if (fork) setForked(true);
      else scrollToBottom();
    } catch (e) {
      setSendErr(e as ApiError);
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  const onFiles = useCallback(
    async (fileList: File[]) => {
      setUploading((n) => n + fileList.length);
      setSendErr(null);
      for (const f of fileList) {
        try {
          const name = f.name || pastedName(f);
          const r = await api.upload(sessionKey, name, f);
          const isImage = f.type.startsWith('image/') || isImageName(r.name);
          setAtts((prev) => [...prev, {
            name: r.name,
            bytes: r.bytes,
            relative: r.relative,
            previewUri: isImage ? URL.createObjectURL(f) : null,
            isImage,
          }]);
        } catch (e) {
          setSendErr(e as ApiError);
        } finally {
          setUploading((n) => n - 1);
        }
      }
    },
    [sessionKey],
  );

  const attsRef = useRef(atts);
  useEffect(() => { attsRef.current = atts; }, [atts]);
  useEffect(() => () => attsRef.current.forEach(revokePreview), []);

  const { dragging, dropProps } = useFileDrop(onFiles);

  async function requestStop() {
    const turnId = turnState?.turnId;
    if (!turnId) return;
    try {
      const r = await api.stop(sessionKey, turnId);
      if (r.note) setStopReply({ turnId, note: r.note, stopping: r.stopping });
    } catch (e) {
      setSendErr(e as ApiError);
    }
  }

  async function cutIn(q: { id: string; text: string }) {
    setSendErr(null);
    try {
      await api.promoteQueued(sessionKey, q.id);
    } catch (e) {
      setSendErr(e as ApiError);
    }
  }

  async function withdraw(q: { id: string; text: string }) {
    setSendErr(null);
    try {
      await api.cancelQueued(sessionKey, q.id);
    } catch (e) {
      setSendErr(e as ApiError);
    }
  }

  const { info, err: infoErr } = useSessionInfo(sessionKey, events.length * 2 + (running ? 1 : 0));
  const member = useMember(sessionKey);

  // Issue #26 safeguard: reconcile sidebar running state with main conversation stream if they diverge,
  // and notify sidebar immediately when running state transitions.
  const prevRunningRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!ready) return;
    if (prevRunningRef.current !== null && prevRunningRef.current !== running) {
      window.dispatchEvent(new Event('baton:sessions'));
    }
    prevRunningRef.current = running;
  }, [running, ready]);

  useEffect(() => {
    if (!ready || !member || Boolean(member.running) === running) return undefined;
    let alive = true;
    const timer = setTimeout(() => {
      void api.state(sessionKey).then((s) => {
        if (!alive) return;
        const nextHostBusy = s.host === 'busy';
        setHostBusy(nextHostBusy);
        setHostStartedAt((prev) => (nextHostBusy ? (prev ?? Date.now()) : null));
        if (s.running && s.latestTurn) {
          setTurnState({
            turnId: s.latestTurn.turnId,
            running: true,
            startedAt: s.latestTurn.startedAt,
            canStop: s.latestTurn.canStop,
            stopping: Boolean(s.latestTurn.stopReason),
            lastHeardAt: Date.now(),
          });
        } else if (!s.running) {
          setTurnState((prev) => (prev?.running ? { ...prev, running: false, startedAt: null, lastHeardAt: Date.now() } : prev));
        }
      }).catch(() => {});
    }, 1200);
    return () => { alive = false; clearTimeout(timer); };
  }, [ready, member, running, sessionKey]);
  const canOpenTerminal = useCanOpenTerminal();
  const openingTerminal = useOpeningTerminal(sessionKey);
  const showTerminal = canOpenTerminal && Boolean(member?.supportsTerminal);
  const handleOpenTerminal = useCallback(() => {
    void openSessionTerminal(sessionKey);
  }, [sessionKey]);
  const agent = member?.agent ?? null;
  const agentCap = useAgentCapability(agent);
  const degradedBanner = agentCap?.degraded
    ? t('conv.degraded', { agent: agentCap.displayName || agent || '', reason: agentCap.degraded })
    : null;

  return (
    <div className="conv-wrap" data-info={infoOpen ? 'on' : 'off'}>
      <div className="conv" {...dropProps}>
        <ConvHead
          sessionKey={sessionKey}
          connState={connState}
          onTerminal={showTerminal ? handleOpenTerminal : undefined}
          openingTerminal={openingTerminal}
          onFiles={member && !member.cwd ? undefined : () => setFiles(true)}
          infoOpen={infoOpen}
          onToggleInfo={toggleInfo}
        />

        {files && (
          <FileBrowser
            sessionKey={sessionKey}
            onClose={() => setFiles(false)}
            onInsert={(rel) => setDraft(`${draft ? `${draft.trimEnd()} ` : ''}${rel} `)}
          />
        )}

        {dragging && (
          <div className="drop" aria-hidden="true">
            <span>松手上传到这个会话的工作目录</span>
          </div>
        )}

        <StreamView
          sessionKey={sessionKey}
          scroller={scroller}
          onScroll={onScroll}
          ready={ready}
          before={before}
          olderMark={olderMark}
          loadingOlder={loadingOlder}
          olderErr={olderErr}
          onLoadOlder={loadOlder}
          err={err}
          degradedBanner={degradedBanner}
          supersededKey={supersededKey}
          events={events}
          items={items}
          caughtUp={caughtUp}
          echoShown={echoShown}
          running={running}
          lastAgentText={lastAgentText}
          startedAt={turnState?.running ? turnState.startedAt : hostStartedAt}
          lastHeardAt={turnState?.lastHeardAt ?? 0}
          doing={doing}
          queuedCount={queued.length}
        />

        <Composer
          ask={ask && (
            <AskCard key={ask.askId} ask={ask} sessionKey={sessionKey} onDone={() => setAsk(null)} />
          )}
          queue={(
            <QueueBar
              items={queued}
              canInterrupt={canInterrupt}
              onCutIn={(q) => { void cutIn(q); }}
              onWithdraw={(q) => { void withdraw(q); }}
            />
          )}
          notice={(
            <TurnNotice
              stopNote={stopNote}
              failed={failed}
              draft={draft}
              onRestoreDraft={(next, turnId) => {
                setDraft(next);
                dismissFail(turnId);
                setFailed(null);
              }}
              onDismissFail={(turnId) => {
                dismissFail(turnId);
                setFailed(null);
              }}
            />
          )}
          sessionKey={sessionKey}
          agent={agent}
          draft={draft}
          setDraft={setDraft}
          onSubmit={submit}
          onFiles={onFiles}
          uploading={uploading}
          forked={forked}
          atts={atts}
          onRemoveAtt={(i) => setAtts((prev) => {
            revokePreview(prev[i]);
            return prev.filter((_, j) => j !== i);
          })}
          sending={sending}
          running={running}
          onStop={canInterrupt ? requestStop : undefined}
          err={sendErr}
          onDiscardExpired={() => {
            const pending = readPendingSend(scope, sessionKey) ?? delivery.current;
            if (pending && !canRetrySend(pending.startedAt)) {
              setDraft(draft);
              clearPendingSend(scope, sessionKey, pending.id);
              delivery.current = null;
            }
            setSendErr(null);
          }}
          showJump={showJump}
          onJump={() => scrollToBottom()}
        />
      </div>
      <InfoPanel
        open={infoOpen}
        sessionKey={sessionKey}
        info={info}
        err={infoErr}
        onClose={toggleInfo}
      />
    </div>
  );
}
