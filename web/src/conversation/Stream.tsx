import { Fragment, type RefObject } from 'react';
import type { ConnectionState } from '@baton/client-core';
import { api, type ApiError, type Ev } from '../api';
import { useI18n, type MsgKey } from '../i18n';
import { Link } from '../router';
import type { Item } from '../runs';
import { whereLabel } from '../sessions';
import { Icon, useMember } from '../Shell';
import { Menu, copyText, keyLabel, openPalette, openShortcuts, toast } from '../ui';
import { RunBlock } from './ToolRun';
import { EventRow, TurnBar } from './TurnBlock';

const CONN_MSG: Record<ConnectionState, MsgKey> = {
  online: 'conn.online',
  reconnecting: 'conn.reconnecting',
  resyncing: 'conn.resyncing',
  unauthorized: 'conn.unauthorized',
  unreachable: 'conn.unreachable',
  intercepted: 'conn.intercepted',
};

export function ConvHead({
  sessionKey,
  connState,
  onTerminal,
  openingTerminal,
  onFiles,
  infoOpen,
  onToggleInfo,
}: {
  sessionKey: string;
  connState: ConnectionState;
  onTerminal?: () => void;
  openingTerminal?: boolean;
  onFiles?: () => void;
  infoOpen?: boolean;
  onToggleInfo?: () => void;
}) {
  const m = useMember(sessionKey);
  const { t } = useI18n();
  const exportMarkdown = () => {
    const a = document.createElement('a');
    a.href = api.exportUrl(sessionKey);
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  const toggleArchive = () => {
    if (!m) return;
    const next = !m.isArchived;
    void api.setArchived(sessionKey, next)
      .then(() => {
        window.dispatchEvent(new Event('baton:sessions'));
        toast(next ? t('shell.archivedToast') : t('shell.unarchivedToast'));
      })
      .catch((e: ApiError) => toast(t('shell.archiveFailed', { msg: e.message }), 4000));
  };
  return (
    <header className="conv-head">
      <Link to="/" className="conv-back" aria-label={t('conv.back')}>
        ←
      </Link>
      <div className="conv-id">
        <span className="conv-title">{m?.title ?? ' '}</span>
        {m && (
          <span className="conv-sub">
            <span className="conv-agent">{m.agent}</span>
            {m.cwd && <span>{whereLabel(m)}</span>}
            {connState !== 'online' && (
              <span className={`conv-conn is-${connState}`} role="status">
                {t(CONN_MSG[connState])}
              </span>
            )}
          </span>
        )}
      </div>
      <div className="conv-acts">
        {onTerminal && (
          <button
            type="button"
            className="conv-term"
            onClick={onTerminal}
            disabled={openingTerminal}
            aria-label={t('conv.terminalTitle')}
            title={t('conv.terminalTitle')}
          >
            <Icon name="terminal" />
            <span className="conv-term-label">{openingTerminal ? t('conv.terminalOpening') : t('conv.terminal')}</span>
          </button>
        )}
        {onFiles && (
          <button type="button" className="conv-files" onClick={onFiles}>
            {t('conv.files')}
          </button>
        )}
        {onToggleInfo && (
          <button
            type="button"
            className={`conv-panel${infoOpen ? ' is-on' : ''}`}
            onClick={onToggleInfo}
            aria-pressed={infoOpen}
            aria-label={infoOpen ? t('conv.panelClose') : t('conv.panelOpen')}
            title={infoOpen ? t('conv.panelClose') : t('conv.panelTitle')}
          >
            <Icon name="panel" />
          </button>
        )}
        <Menu
          label={t('shell.sessionActions')}
          align="end"
          items={[
            ...(onTerminal ? [{ label: t('shell.openTerminal'), disabled: openingTerminal, onSelect: onTerminal }] : []),
            { label: t('shell.copyLink'), onSelect: () => copyText(window.location.href, t('shell.copiedLink')) },
            { label: t('shell.openNewTab'), onSelect: () => window.open(window.location.href, '_blank', 'noopener') },
            { label: t('conv.exportMd'), onSelect: exportMarkdown },
            ...(m ? [{
              label: m.isArchived ? t('shell.unarchiveSession') : t('shell.archiveSession'),
              icon: <Icon name="archive" />,
              onSelect: toggleArchive,
            }] : []),
            ...(onFiles ? [{ label: t('conv.files'), onSelect: onFiles }] : []),
            'sep',
            { label: `${t('palette.label')}…`, hint: keyLabel('mod+k'), onSelect: openPalette },
            { label: t('shell.shortcuts'), hint: keyLabel('mod+/'), onSelect: openShortcuts },
          ]}
          trigger={(p) => (
            <button type="button" {...p} className="conv-more" aria-label={t('shell.sessionActions')} title={t('shell.sessionActions')}>
              <Icon name="more" />
            </button>
          )}
        />
      </div>
    </header>
  );
}

export function StreamView({
  sessionKey,
  scroller,
  onScroll,
  ready,
  before,
  olderMark,
  loadingOlder,
  olderErr,
  onLoadOlder,
  err,
  degradedBanner,
  supersededKey,
  events,
  items,
  caughtUp,
  echoShown,
  running,
  lastAgentText,
  startedAt,
  lastHeardAt,
  doing,
  queuedCount,
}: {
  sessionKey: string;
  scroller: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  ready: boolean;
  before: number | null;
  olderMark: RefObject<HTMLDivElement | null>;
  loadingOlder: boolean;
  olderErr: boolean;
  onLoadOlder: () => void;
  err: ApiError | null;
  degradedBanner: string | null;
  supersededKey: string | null;
  events: Ev[];
  items: Item[];
  caughtUp: { count: number; beforeId: string | null } | null;
  echoShown: { turnId: string; text: string } | null;
  running: boolean;
  lastAgentText: string | null;
  startedAt: number | null;
  lastHeardAt: number;
  doing: string | null;
  queuedCount: number;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';

  const matchesCatchup = (it: Item) => {
    if (!caughtUp?.beforeId) return false;
    if (it.t === 'ev') return it.ev.id === caughtUp.beforeId;
    return it.id === caughtUp.beforeId || it.steps.some((s) => (s.t === 'tool' ? s.tool.id === caughtUp.beforeId : s.ev.id === caughtUp.beforeId));
  };

  return (
    <div className="conv-scroll" ref={scroller} onScroll={onScroll}>
      <div className="conv-inner">
        {degradedBanner && (
          <p className="conv-banner" role="status">{degradedBanner}</p>
        )}

        {supersededKey && (
          <div className="conv-banner is-info" role="status">
            <span>{t('conv.superseded')}</span>
            <Link to={`/session/${encodeURIComponent(supersededKey)}`} className="conv-banner-link">
              {t('conv.openSuccessor')}
            </Link>
          </div>
        )}

        {!ready && (
          <p className="conv-loading">
            <span className="bounce" aria-hidden="true" />
            正在读这个会话…
          </p>
        )}

        {before != null ? (
          <div className="older" ref={olderMark} aria-live="polite">
            {loadingOlder ? (
              <>
                <span className="bounce" aria-hidden="true" />
                {isEn ? 'Loading earlier messages…' : '正在读更早的…'}
              </>
            ) : (
              <button type="button" className="older-btn" onClick={onLoadOlder}>
                {olderErr
                  ? (isEn ? 'Failed to load earlier messages — click to retry' : '更早的对话没读出来，点这里重试')
                  : (isEn ? 'Earlier messages' : '更早的对话')}
              </button>
            )}
          </div>
        ) : (
          ready && !err && events.length > 0 && (
            <p className="older">{isEn ? 'Session starts here' : '会话从这里开始'}</p>
          )
        )}

        {err && (
          <p className="conv-err" role="alert">
            <span>{err.message}</span>
            <span className="dim">{err.fix}</span>
          </p>
        )}

        {ready && !err && events.length === 0 && (
          <p className="older">{isEn ? 'No messages in this session yet.' : '这个会话还没有内容。'}</p>
        )}

        {items.map((it) => (
          <Fragment key={it.t === 'run' ? it.id : it.ev.id}>
            {matchesCatchup(it) && caughtUp && (
              <p className="conv-caughtup" role="status">
                <span>{t('conv.caughtUp', { n: caughtUp.count })}</span>
              </p>
            )}
            {it.t === 'run' ? (
              <RunBlock steps={it.steps} sessionKey={sessionKey} />
            ) : (
              <EventRow ev={it.ev} sessionKey={sessionKey} />
            )}
          </Fragment>
        ))}

        {echoShown && (
          <EventRow
            key={`echo:${echoShown.turnId}`}
            ev={{ id: `echo:${echoShown.turnId}`, kind: 'text', role: 'user', text: echoShown.text, offset: -1, ts: '' }}
            sessionKey={sessionKey}
          />
        )}

        {events.length > 0 && (
          <TurnBar
            text={running ? null : lastAgentText}
            running={running}
            startedAt={startedAt}
            lastHeardAt={lastHeardAt}
            doing={doing}
            queued={queuedCount}
          />
        )}
      </div>
    </div>
  );
}
