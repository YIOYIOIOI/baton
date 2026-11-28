import { useEffect, useRef, useState } from 'react';
import { api, type FileEdit, type FileStat, type SessionInfo } from './api';
import { dirTrail } from './sessions';
import { useI18n } from './i18n';
import { Icon } from './Shell';
import './infopanel.css';

const FILES_COLLAPSED_LIMIT = 5;

export function InfoPanel({
  open = true, sessionKey, info, err, onClose,
}: {
  open?: boolean;
  sessionKey: string;
  info: SessionInfo | null;
  err: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [filesExpanded, setFilesExpanded] = useState(false);

  useEffect(() => {
    setFilesExpanded(false);
    setOpenFile(null);
  }, [sessionKey]);

  const plan = info?.plan ?? null;
  const done = plan ? plan.filter((x) => x.status === 'completed').length : 0;
  const agentName = info?.agent === 'claude'
    ? 'Claude Code'
    : info?.agent === 'antigravity'
      ? 'Antigravity'
      : 'Codex';

  return (
    <aside className="info" inert={!open} aria-label={t('info.title')}>
      <div className="info-inner">
      <div className="info-head">
        <span className="info-title">{t('info.title')}</span>
        <button type="button" className="info-x" onClick={onClose} aria-label={t('info.close')} title={t('info.close')}>
          <Icon name="panel" />
        </button>
      </div>

      <div className="info-body">
        {!info && !err && <p className="info-dim">{t('info.loading')}</p>}
        {err && <p className="info-dim">{err}</p>}

        {info && (
          <>
            <section className="info-sec">
              <h3>{t('info.session')}</h3>
              <ul className="info-env">
                <li className="info-env-row">
                  <Icon name="laptop" className="info-env-ico" />
                  <span className="info-env-val">
                    {agentName}
                    {info.model && <span className="info-env-sub"> · {info.model.name}</span>}
                  </span>
                </li>
                <li className="info-env-row" title={info.cwd ?? undefined}>
                  <Icon name="folder" className="info-env-ico" />
                  <span className="info-env-val">{dirTrail(info.cwd)}</span>
                </li>
                {info.branch && (
                  <li className="info-env-row">
                    <Icon name="branch" className="info-env-ico" />
                    <span className="info-env-val mono">{info.branch}</span>
                  </li>
                )}
              </ul>
            </section>

            {info.context && (
              <section className="info-sec">
                <Context label={t('info.context')} used={info.context.used} window={info.context.window} />
              </section>
            )}

            {plan && plan.length > 0 && (
              <section className="info-sec">
                <h3>
                  {t('info.plan')} <span className="info-count">{done}/{plan.length}</span>
                </h3>
                <ol className="plan">
                  {plan.map((p, i) => (
                    <li key={i} className={`plan-item is-${p.status}`}>
                      <span className="plan-mark" aria-hidden="true">
                        {p.status === 'completed' ? '✓' : ''}
                      </span>
                      <span className="plan-text">{p.content}</span>
                    </li>
                  ))}
                </ol>
              </section>
            )}

            {info.recap && (
              <section className="info-sec">
                <h3>{t('info.recap')}</h3>
                <p className="info-recap">{info.recap.text}</p>
              </section>
            )}

            <section className="info-sec">
              <h3>
                {t('info.files')} {info.fileCount > 0 && <span className="info-count">{info.fileCount}</span>}
              </h3>
              {!info.filesTracked ? (
                <p className="info-dim">{t('info.filesNoCodex')}</p>
              ) : info.files.length === 0 ? (
                <p className="info-dim">{t('info.filesEmpty')}</p>
              ) : (
                <>
                  <ul className="files">
                    {(filesExpanded ? info.files : info.files.slice(0, FILES_COLLAPSED_LIMIT)).map((f) => (
                      <FileRow
                        key={f.path}
                        f={f}
                        open={openFile === f.path}
                        onToggle={() => setOpenFile(openFile === f.path ? null : f.path)}
                        sessionKey={sessionKey}
                      />
                    ))}
                  </ul>
                  {info.files.length > FILES_COLLAPSED_LIMIT && (
                    <button
                      type="button"
                      className="files-toggle"
                      aria-expanded={filesExpanded}
                      onClick={() => setFilesExpanded((v) => !v)}
                    >
                      {filesExpanded
                        ? t('info.filesShowLess')
                        : t('info.filesShowMore', { n: info.files.length - FILES_COLLAPSED_LIMIT })}
                    </button>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </div>
      </div>
    </aside>
  );
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function Context({ label, used, window }: { label: string; used: number; window: number | null }) {
  const pct = window ? Math.min(100, Math.round((used / window) * 100)) : null;
  return (
    <div className="ctx">
      <div className="ctx-head">
        <h3>{label}</h3>
        {pct !== null && (
          <div className="ctx-meta">
            <span className="ctx-pct">{pct}%</span>
            <div className={`ctx-bar${pct >= 80 ? ' is-high' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <span style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}
      </div>
      <p className="ctx-num">
        {fmtTokens(used)}
        {window ? ` / ${fmtTokens(window)}` : ''} tokens
      </p>
    </div>
  );
}

/** 一个改过的文件。点开看这个会话里对它的每一次改动（改前 / 改后） */
function FileRow({ f, open, onToggle, sessionKey }: { f: FileStat; open: boolean; onToggle: () => void; sessionKey: string }) {
  const [edits, setEdits] = useState<FileEdit[] | null>(null);
  const loaded = useRef(false);
  useEffect(() => {
    if (!open || loaded.current) return;
    loaded.current = true;
    api.fileEdits(sessionKey, f.path).then((r) => setEdits(r.edits)).catch(() => setEdits([]));
  }, [open, sessionKey, f.path]);

  const slash = f.path.lastIndexOf('/');
  const name = f.path.slice(slash + 1);
  const dir = slash > 0 ? f.path.slice(0, slash) : '';
  return (
    <li className={`file${open ? ' is-open' : ''}`}>
      <button type="button" className="file-row" onClick={onToggle} aria-expanded={open} title={f.path}>
        <span className="file-name">
          {name}
          {dir && <span className="file-dir">{dir}</span>}
        </span>
        <span className="file-diff">
          {f.added > 0 && <span className="add">+{f.added}</span>}
          {f.removed > 0 && <span className="del">−{f.removed}</span>}
        </span>
      </button>
      {open && (
        <div className="file-edits">
          {edits === null && <p className="info-dim">正在读…</p>}
          {edits?.length === 0 && <p className="info-dim">没找到这个文件的改动记录。</p>}
          {edits?.map((e, i) => (
            <pre key={i} className="diff">
              {e.kind === 'write' && <span className="diff-note">整个文件写入</span>}
              {e.before && e.before.split('\n').map((l, j) => <span key={`b${j}`} className="diff-del">{`- ${l}`}</span>)}
              {e.after.split('\n').map((l, j) => <span key={`a${j}`} className="diff-add">{`+ ${l}`}</span>)}
            </pre>
          ))}
        </div>
      )}
    </li>
  );
}

/**
 * 会话信息（服务端 src/sessioninfo.js）。`version` 一变就重新取——会话页在新事件进来、一轮开始或
 * 结束时让它变。服务端是增量读的，重新取很便宜；这里再压一下，0.8 秒内的多次变化只取一次。
 * 头一次不等。
 */
export function useSessionInfo(sessionKey: string, version: number): { info: SessionInfo | null; err: string | null } {
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const first = useRef(true);
  useEffect(() => {
    let alive = true;
    const wait = first.current ? 0 : 800;
    first.current = false;
    const t = setTimeout(() => {
      api.info(sessionKey)
        .then((r) => { if (alive) { setInfo(r); setErr(null); } })
        .catch((e: { message?: string }) => { if (alive) setErr(e.message ?? '读不出来'); });
    }, wait);
    return () => { alive = false; clearTimeout(t); };
  }, [sessionKey, version]);
  return { info, err };
}
