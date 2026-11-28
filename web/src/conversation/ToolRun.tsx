import { useCallback, useMemo, useState } from 'react';
import { ApiError, api, type Cut } from '../api';
import { useI18n } from '../i18n';
import { Markdown } from '../Markdown';
import { asText, displayName, shapeInput, shapeOutput, type Section } from '../tools';
import { beadOf, kindOf, peekFor, summarize, type Step, type Tool } from '../runs';

function cutNote(cut?: Cut): string | null {
  if (!cut) return null;
  const hidden = cut.totalChars - cut.keptHead - cut.keptTail;
  if (hidden <= 0) return null;
  return `中间省略 ${hidden.toLocaleString('zh-CN')} 字（共 ${cut.totalChars.toLocaleString('zh-CN')}）`;
}

const FULL_WINDOW = 24_000;

export function Payload({
  value, cut, shape, sessionKey, eventId, offset,
}: {
  value: unknown;
  cut?: Cut;
  shape: (v: unknown) => Section[];
  sessionKey: string;
  eventId: string;
  offset: number;
}) {
  const [full, setFull] = useState<{ text: string; to: number; total: number; more: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const note = cutNote(cut);

  const sections = useMemo(() => shape(full ? full.text : value), [shape, full, value]);

  async function load(from: number) {
    setLoading(true);
    setErr(null);
    try {
      const c = await api.eventFull(sessionKey, eventId, { offset, from, to: from + FULL_WINDOW });
      setFull((p) => ({ text: (p?.text ?? '') + c.text, to: c.to, total: c.totalChars, more: c.hasMore }));
    } catch (e) {
      setErr(e as ApiError);
    } finally {
      setLoading(false);
    }
  }

  if (sections.length === 0 && !note) return null;

  return (
    <div className="payload">
      {sections.map((s, i) =>
        s.kind === 'inline' ? (
          <p className="payload-inline" key={`${s.label}-${i}`}>
            <span className="payload-label">{s.label}</span>
            <code>{s.text}</code>
          </p>
        ) : (
          <div className={`seg-${s.kind}`} key={`${s.label}-${i}`}>
            <div className="payload-label">{s.label}</div>
            {s.kind === 'note' ? (
              <p className="payload-note">{s.text}</p>
            ) : (
              <pre className="payload-body">
                <code>{s.text}</code>
              </pre>
            )}
          </div>
        ),
      )}

      {note && !full && (
        <p className="payload-cut">
          {note}
          <button type="button" className="mini" onClick={() => load(0)} disabled={loading}>
            {loading ? '正在取…' : '看全文'}
          </button>
        </p>
      )}
      {full && (
        <p className="payload-cut">
          已显示 {full.to.toLocaleString('zh-CN')} / {full.total.toLocaleString('zh-CN')} 字
          {full.more && (
            <button type="button" className="mini" onClick={() => load(full.to)} disabled={loading}>
              {loading ? '正在取…' : '再来一段'}
            </button>
          )}
        </p>
      )}
      {err && (
        <p className="payload-cut is-err">
          {err.message} {err.fix}
        </p>
      )}
    </div>
  );
}

export function Bead({ tool, live }: { tool: Tool; live: boolean }) {
  const kind = beadOf(kindOf(tool.call.tool?.name, tool.call.tool?.input));
  return <i className={`bead is-${kind}${live ? ' is-live' : ''}`} aria-hidden="true" />;
}

export function ToolBlock({ item, sessionKey }: { item: Tool; sessionKey: string }) {
  const [open, setOpen] = useState(false);
  const { call, result } = item;
  const rawName = call.tool?.name;
  const input = call.tool?.input;
  const name = displayName(rawName);
  const { text: peek, path: fullPath } = peekFor(rawName, input);
  const outLen = asText(result?.tool?.output).length;

  const shapeIn = useCallback((v: unknown) => shapeInput(rawName, v), [rawName]);

  return (
    <div className={`tool${open ? ' is-open' : ''}`}>
      <button type="button" className="tool-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Bead tool={item} live={!result} />
        <span className="tool-name">{name}</span>
        <span className="tool-peek" title={fullPath ?? undefined}>{peek}</span>
        {!result ? (
          <span className="tool-state is-live">运行中</span>
        ) : result.tool?.failed ? (
          <span className="tool-state is-fail">失败</span>
        ) : outLen > 0 ? (
          <span className="tool-state">{outLen.toLocaleString('zh-CN')} 字</span>
        ) : null}
        <span className={`chev${open ? ' is-open' : ''}`} aria-hidden="true" />
      </button>

      {open && (
        <div className="tool-detail">
          {fullPath && <p className="tool-path">{fullPath}</p>}
          <Payload
            value={input} cut={call.truncation?.input} shape={shapeIn}
            sessionKey={sessionKey} eventId={call.id} offset={call.offset}
          />
          {result && (
            <Payload
              value={result.tool?.output} cut={result.truncation?.output} shape={shapeOutput}
              sessionKey={sessionKey} eventId={result.id} offset={result.offset}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function ThinkStep({ text, sessionKey }: { text: string; sessionKey: string }) {
  const first = text.replace(/\s+/g, ' ').trim();
  return (
    <details className="think think-step">
      <summary>
        <i className="bead is-think" aria-hidden="true">∴</i>
        <span className="think-label">思考</span>
        <span className="think-peek">{first}</span>
      </summary>
      <Markdown text={text} sessionKey={sessionKey} />
    </details>
  );
}

export function RunBlock({ steps, sessionKey }: { steps: Step[]; sessionKey: string }) {
  const [open, setOpen] = useState(false);
  const { locale } = useI18n();
  const tools = steps.flatMap((s) => (s.t === 'tool' ? [s.tool] : []));
  return (
    <div className={`run${open ? ' is-open' : ''}`}>
      <button type="button" className="run-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="run-sum">{summarize(tools, locale)}</span>
        <span className={`chev${open ? ' is-open' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="run-body">
          {steps.map((s) =>
            s.t === 'tool'
              ? <ToolBlock key={s.tool.id} item={s.tool} sessionKey={sessionKey} />
              : <ThinkStep key={s.ev.id} text={s.ev.text} sessionKey={sessionKey} />,
          )}
        </div>
      )}
    </div>
  );
}
