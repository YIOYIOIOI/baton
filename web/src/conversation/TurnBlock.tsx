import { useEffect, useState } from 'react';
import { STALE_AFTER_MS } from '@baton/client-core';
import type { Ev } from '../api';
import { Ball } from '../Ball';
import { Markdown } from '../Markdown';
import { SentAttachments } from '../Attachments';
import { splitAttachments } from '../attach';
import { goalRowTitle } from '../goal';
import { shapeOutput } from '../tools';

export function clock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function CopyIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="11" height="11" rx="2.5" />
      <path d="M5 15V5a2 2 0 012-2h8" />
    </svg>
  );
}

export function TurnBar({ text, running, startedAt, lastHeardAt, doing, queued }: {
  text: string | null;
  running: boolean;
  /** Epoch timestamp when the active turn started; local 1Hz stopwatch computes elapsed from here. */
  startedAt: number | null;
  /** Timestamp of last SSE frame or `: ping` heartbeat — stopwatch freezes after STALE_AFTER_MS. */
  lastHeardAt: number;
  doing: string | null;
  queued: number;
}) {
  const [said, setSaid] = useState<'已复制' | '复制不了' | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  const since = lastHeardAt > 0 ? Math.max(0, now - lastHeardAt) : 0;
  const stale = lastHeardAt > 0 && since > STALE_AFTER_MS;
  const effectiveNow = stale ? lastHeardAt + STALE_AFTER_MS : now;
  const shown = startedAt ? Math.max(0, effectiveNow - startedAt) : 0;
  const line = queued > 0 ? ` · 还有 ${queued} 条排着` : '';

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('no clipboard api');
      await navigator.clipboard.writeText(text ?? '');
      setSaid('已复制');
    } catch {
      setSaid('复制不了');
    }
    setTimeout(() => setSaid(null), 1400);
  }

  return (
    <div className="turnfoot">
      {!running && text !== null && (
        <div className="turnfoot-acts">
          <button
            type="button"
            className={`turnbar-copy${said === '复制不了' ? ' is-err' : ''}`}
            onClick={copy}
            title={said ?? '复制'}
            aria-label={said ?? '复制'}
          >
            <CopyIcon />
            {said && <span className="turnbar-said">{said}</span>}
          </button>
        </div>
      )}
      <div className={`turnbar${running ? ' is-live' : ''}`}>
        <span className={`turnbar-ball${running ? ' ball-live' : ' ball-land'}`} aria-hidden="true">
          <Ball size={17} />
        </span>
        {running ? (
          <span className={`turnbar-what${stale ? ' is-stale' : ''}`}>
            <span className="turnbar-time">{clock(shown)}</span> · {doing ?? '正在跑'}{line}
          </span>
        ) : queued > 0 ? (
          <span className="turnbar-what">还有 {queued} 条排着</span>
        ) : null}
      </div>
    </div>
  );
}

export function EventRow({ ev, sessionKey }: { ev: Ev; sessionKey: string }) {
  switch (ev.kind) {
    case 'text': {
      const { body, files } = ev.role === 'user'
        ? splitAttachments(ev.text)
        : { body: ev.text, files: [] };

      return (
        <div className={`msg msg-${ev.role}`}>
          <div className="msg-body">
            {body.trim() && <Markdown text={body} sessionKey={sessionKey} />}
            <SentAttachments files={files} sessionKey={sessionKey} />
          </div>
        </div>
      );
    }

    case 'thinking':
      return (
        <details className="think">
          <summary>思考</summary>
          <Markdown text={ev.text} sessionKey={sessionKey} />
        </details>
      );

    case 'tool_result':
      return (
        <div className="tool is-orphan">
          <div className="tool-head as-text">
            <span className="tool-name">结果</span>
            <span className="tool-peek">{shapeOutput(ev.tool?.output)[0]?.text.replace(/\s+/g, ' ').trim().slice(0, 160) ?? ''}</span>
          </div>
        </div>
      );

    case 'turn_end':
      return ev.error ? (
        <p className="turn-err" role="alert">
          这一轮出错了：{ev.error}
        </p>
      ) : null;

    case 'interrupt':
      return <p className="interrupt">{ev.text}</p>;

    case 'command_output':
      return ev.text.includes('\n') || ev.text.length > 160 ? (
        <details className="cmdout">
          <summary>{ev.text.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').slice(0, 120) ?? '命令输出'}</summary>
          <Markdown text={ev.text} sessionKey={sessionKey} />
        </details>
      ) : (
        <p className="cmdout is-line">{ev.text}</p>
      );

    case 'goal':
      return (
        <div className={`goalrow${ev.goal.met ? ' is-met' : ''}`}>
          <span className="goalrow-mark" aria-hidden="true">{ev.goal.met ? '✓' : ev.goal.status === 'active' ? '◎' : '↻'}</span>
          <div className="goalrow-text">
            <strong>{goalRowTitle(ev.goal, ev.text)}</strong>
            {ev.text && <span className="goalrow-cond">{ev.text}</span>}
            {ev.goal.reason && <span className="goalrow-why">{ev.goal.reason}</span>}
          </div>
        </div>
      );

    default:
      return null;
  }
}
