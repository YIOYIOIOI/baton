import { useEffect, useRef, type ReactNode } from 'react';
import type { Agent, ApiError } from '../api';
import type { Attachment } from '../attach';
import { DraftAttachments } from '../Attachments';
import { useI18n } from '../i18n';
import { InputBox } from '../InputBox';
import { SessionConfig } from '../SessionConfig';

export function Composer({
  sessionKey, agent, ask, notice, queue,
  draft, setDraft, onSubmit, onFiles, uploading, forked, atts, onRemoveAtt,
  sending, running, onStop, err, onDiscardExpired, showJump, onJump,
}: {
  sessionKey: string;
  agent: Agent | null;
  ask: ReactNode;
  notice?: ReactNode;
  queue?: ReactNode;
  draft: string;
  setDraft: (v: string) => void;
  onSubmit: (fork?: boolean, interrupt?: boolean) => void;
  onFiles: (files: File[]) => void;
  atts: Attachment[];
  onRemoveAtt: (i: number) => void;
  uploading: number;
  forked: boolean;
  sending: boolean;
  running: boolean;
  onStop?: () => void;
  err: ApiError | null;
  onDiscardExpired: () => void;
  showJump: boolean;
  onJump: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = box.current;
    const conv = host?.closest('.conv') as HTMLElement | null;
    if (!host || !conv) return undefined;
    const measure = () => {
      const base = conv.getBoundingClientRect().bottom - host.getBoundingClientRect().top;
      conv.style.setProperty('--fade-base', `${Math.max(0, Math.round(base))}px`);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    ro.observe(conv);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="composer" ref={box}>
      {showJump && (
        <button type="button" className="jump" onClick={onJump} aria-label="回到最新" title="回到最新">
          <span className="jump-arrow" aria-hidden="true" />
        </button>
      )}

      {ask}
      {queue}
      {notice}

      <DraftAttachments items={atts} onRemove={onRemoveAtt} pending={uploading} />

      <InputBox
        value={draft}
        onChange={setDraft}
        onSubmit={() => onSubmit()}
        onInterrupt={onStop ? () => onSubmit(false, true) : undefined}
        onFiles={onFiles}
        sending={sending || uploading > 0}
        hasAttachments={atts.length > 0}
        placeholder={isEn ? 'Reply…' : '接着说…'}
        running={running}
        onStop={onStop}
        slashKey={agent ? sessionKey : undefined}
        slashAgent={agent ?? undefined}
        pills={agent && (
          <SessionConfig mode="session" sessionKey={sessionKey} agent={agent} running={running} />
        )}
        extra={null}
      />

      {forked && !err && (
        <p className="composer-note">已分叉。新会话稍后出现在左边列表里，当前这条不受影响。</p>
      )}

      {err && (
        <p className="composer-err" role="alert">
          <span>{err.message}</span>
          <span className="dim">{err.fix}</span>
          {err.code === 'send_window_expired' && (
            <button type="button" onClick={onDiscardExpired}>{t('conv.clearExpiredSend')}</button>
          )}
        </p>
      )}
    </div>
  );
}
