import { useI18n } from '../i18n';

const DISMISSED_KEY = 'baton.dismissedFails';

export function dismissedFails(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function dismissFail(turnId: string) {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([turnId, ...dismissedFails()].slice(0, 50)));
  } catch {
    // ignore storage errors
  }
}

export type FailedNotice = {
  turnId: string;
  error: string;
  text: string | null;
  handoff?: boolean;
  unconfirmed?: boolean;
};

export function QueueBar({
  items,
  canInterrupt,
  onCutIn,
  onWithdraw,
}: {
  items: { id: string; text: string }[];
  canInterrupt: boolean;
  onCutIn: (q: { id: string; text: string }) => void;
  onWithdraw: (q: { id: string; text: string }) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="qlist" role="list" aria-label="排着的消息">
      {items.map((q, i) => (
        <div className="qrow" role="listitem" key={q.id}>
          <span className="qrow-tag">{i === 0 ? '下一条' : `第 ${i + 1} 条`}</span>
          <span className="qrow-text" title={q.text}>{q.text}</span>
          {canInterrupt && (
            <button
              type="button"
              className="qrow-btn"
              onClick={() => onCutIn(q)}
              title="停下正在跑的这一轮，马上发这条"
            >
              插队
            </button>
          )}
          <button type="button" className="qrow-btn is-quiet" onClick={() => onWithdraw(q)}>撤回</button>
        </div>
      ))}
    </div>
  );
}

export function TurnNotice({
  stopNote,
  failed,
  draft,
  onRestoreDraft,
  onDismissFail,
}: {
  stopNote: string | false | null | undefined;
  failed: FailedNotice | null;
  draft: string;
  onRestoreDraft: (nextDraft: string, turnId: string) => void;
  onDismissFail: (turnId: string) => void;
}) {
  const { t } = useI18n();
  if (stopNote) return <p className="composer-note" role="status">{stopNote}</p>;
  if (!failed) return null;
  return (
    <div className={`turnfail${failed.handoff ? ' is-info' : ''}`} role={failed.handoff ? 'status' : 'alert'}>
      <span className="turnfail-dot" aria-hidden="true" />
      <div className="turnfail-text">
        <strong>{failed.unconfirmed ? t('conv.desktopUnconfirmed') : failed.handoff ? '已交给 Codex App' : '这一轮没跑成'}</strong>
        <span>{failed.unconfirmed ? t('conv.desktopUnconfirmedHelp') : failed.error}</span>
        {failed.handoff && failed.text && <span className="turnfail-quote">排进去的：{failed.text}</span>}
      </div>
      <div className="turnfail-acts">
        {failed.text !== null && !failed.handoff && !failed.unconfirmed && (
          <button
            type="button"
            className="turnfail-btn is-primary"
            onClick={() => {
              const next = draft.trim() ? `${draft.trimEnd()}\n${failed.text}` : (failed.text as string);
              onRestoreDraft(next, failed.turnId);
            }}
          >
            放回输入框
          </button>
        )}
        <button
          type="button"
          className="turnfail-btn"
          onClick={() => onDismissFail(failed.turnId)}
        >
          知道了
        </button>
      </div>
    </div>
  );
}
