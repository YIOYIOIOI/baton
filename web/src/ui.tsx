import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import './ui.css';

/**
 * 几样到处都要用的小零件：提示条、下拉菜单、右键菜单、以及唤起全局浮层的那几个事件。
 */

// ── 全局浮层 ──────────────────────────────────────────────────────────────

export const openPalette = () => window.dispatchEvent(new Event('baton:palette'));
export const openShortcuts = () => window.dispatchEvent(new Event('baton:shortcuts'));
export const toggleRail = () => window.dispatchEvent(new Event('baton:rail'));
export const openUsage = () => window.dispatchEvent(new Event('baton:usage'));
export const openSettings = () => window.dispatchEvent(new Event('baton:settings'));

// ── 提示条 ────────────────────────────────────────────────────────────────

type Toast = { id: number; text: string };
let toasts: Toast[] = [];
let seq = 0;
const toastSubs = new Set<() => void>();
const emit = () => toastSubs.forEach((f) => f());

/** 底部中间一条，默认 2.4 秒后自己走；错误回执可传更长停留时间。 */
export function toast(text: string, durationMs = 2400) {
  const id = ++seq;
  toasts = [...toasts, { id, text }].slice(-3);
  emit();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, durationMs);
}

export function Toasts() {
  const list = useSyncExternalStore(
    (f) => {
      toastSubs.add(f);
      return () => toastSubs.delete(f);
    },
    () => toasts,
  );
  if (!list.length) return null;
  return createPortal(
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => <div key={t.id} className="toast">{t.text}</div>)}
    </div>,
    document.body,
  );
}

/** 写剪贴板。失败（非安全上下文、旧内核）时给一句能看懂的话，不静默 */
export async function copyText(text: string, done = '已复制') {
  try {
    if (!navigator.clipboard) throw new Error('no clipboard');
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast('复制不了：浏览器没给剪贴板权限');
  }
}

// ── 下拉菜单 / 右键菜单 ────────────────────────────────────────────────────

export type MenuItem =
  | {
    label: string;
    onSelect: () => void;
    hint?: string;
    icon?: ReactNode;
    /** 勾选项（单选组或开关）。undefined = 不是勾选项 */
    checked?: boolean;
    danger?: boolean;
    disabled?: boolean;
  }
  | { section: string }
  | 'sep';

function MenuPanel({
  box, items, label, pos, active, setActive, onRun, onClose, className,
}: {
  box: RefObject<HTMLDivElement | null>;
  items: MenuItem[];
  label: string;
  pos: { top: number; left: number } | null;
  active: number;
  setActive: (i: number) => void;
  onRun: (i: number) => void;
  onClose: (refocus?: boolean) => void;
  className?: string;
}) {
  const picks = items.map((it, i) => (typeof it === 'object' && 'onSelect' in it && !it.disabled ? i : -1)).filter((i) => i >= 0);

  return createPortal(
    <div
      ref={box}
      className={`menu${className ? ` ${className}` : ''}`}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose(true);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const at = picks.indexOf(active);
          const next = e.key === 'ArrowDown'
            ? picks[(at + 1) % picks.length]
            : picks[(at - 1 + picks.length) % picks.length];
          setActive(next ?? -1);
        } else if (e.key === 'Enter' && active >= 0) {
          e.preventDefault();
          onRun(active);
        } else if (e.key === 'Tab') {
          onClose(false);
        }
      }}
    >
      {items.map((it, i) => {
        if (it === 'sep') return <div key={i} className="menu-sep" role="separator" />;
        if ('section' in it) return <div key={i} className="menu-section">{it.section}</div>;
        return (
          <button
            key={i}
            type="button"
            role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={it.checked}
            className={`menu-item${i === active ? ' is-active' : ''}${it.danger ? ' is-danger' : ''}`}
            disabled={it.disabled}
            tabIndex={-1}
            onPointerEnter={() => setActive(i)}
            onClick={() => onRun(i)}
          >
            <span className={`menu-check${it.icon && !it.checked ? ' is-icon' : ''}`} aria-hidden="true">
              {it.checked ? '✓' : (it.icon ?? '')}
            </span>
            <span className="menu-label">{it.label}</span>
            {it.hint && <kbd className="menu-hint">{it.hint}</kbd>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

/**
 * 点按钮弹出的菜单。挂到 body 上按按钮的位置摆：侧栏列表、页头都有 overflow，
 * 挂在原地会被裁掉一半。支持向下或向上展开（placement="up" 供左下角设置菜单使用）。
 */
export function Menu({
  trigger, items, label, align = 'start', placement = 'down', className,
}: {
  trigger: (p: {
    ref: RefObject<HTMLButtonElement | null>;
    onClick: () => void;
    'aria-expanded': boolean;
    'aria-haspopup': 'menu';
  }) => ReactNode;
  items: MenuItem[];
  label: string;
  align?: 'start' | 'end';
  placement?: 'down' | 'up';
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [active, setActive] = useState(-1);

  const close = useCallback((refocus = true) => {
    setOpen(false);
    setPos(null);
    if (refocus) btn.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open || !btn.current || !box.current) return;
    const b = btn.current.getBoundingClientRect();
    const m = box.current.getBoundingClientRect();
    const gap = 6;
    let top = placement === 'up' ? b.top - gap - m.height : b.bottom + gap;
    if (placement === 'up') {
      if (top < 8 && b.bottom + gap + m.height <= window.innerHeight - 8) top = b.bottom + gap;
      top = Math.max(8, Math.min(top, window.innerHeight - m.height - 8));
    } else if (top + m.height > window.innerHeight - 8 && b.top - gap - m.height > 8) {
      top = b.top - gap - m.height;
    }
    let left = align === 'end' ? b.right - m.width : b.left;
    left = Math.max(8, Math.min(left, window.innerWidth - m.width - 8));
    setPos({ top, left });
  }, [open, align, placement]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !btn.current?.contains(t)) close(false);
    };
    const onScroll = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) close(false);
    };
    const onResize = () => close(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, close]);

  useEffect(() => {
    if (open && pos) box.current?.focus();
  }, [open, pos]);

  const run = (i: number) => {
    const it = items[i];
    if (typeof it !== 'object' || !('onSelect' in it) || it.disabled) return;
    close();
    it.onSelect();
  };

  return (
    <>
      {trigger({
        ref: btn,
        onClick: () => (open ? close() : (setActive(-1), setOpen(true))),
        'aria-expanded': open,
        'aria-haspopup': 'menu',
      })}
      {open && (
        <MenuPanel
          box={box}
          items={items}
          label={label}
          pos={pos}
          active={active}
          setActive={setActive}
          onRun={run}
          onClose={close}
          className={className}
        />
      )}
    </>
  );
}

/**
 * 右键菜单。按鼠标坐标 (x, y) 弹出，与 `<Menu />` 共用完全一致的视觉与键盘交互。
 */
export function ContextMenu({
  x, y, items, label, onClose, className,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  label: string;
  onClose: () => void;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [active, setActive] = useState(-1);

  useLayoutEffect(() => {
    if (!box.current) return;
    const m = box.current.getBoundingClientRect();
    let left = x;
    let top = y;
    if (left + m.width > window.innerWidth - 8) left = Math.max(8, x - m.width);
    if (top + m.height > window.innerHeight - 8) top = Math.max(8, y - m.height);
    left = Math.max(8, Math.min(left, window.innerWidth - m.width - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - m.height - 8));
    setPos({ top, left });
  }, [x, y]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    const onScroll = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    const onResize = () => onClose();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [onClose]);

  useEffect(() => {
    if (pos) box.current?.focus();
  }, [pos]);

  const run = (i: number) => {
    const it = items[i];
    if (typeof it !== 'object' || !('onSelect' in it) || it.disabled) return;
    onClose();
    it.onSelect();
  };

  return (
    <MenuPanel
      box={box}
      items={items}
      label={label}
      pos={pos}
      active={active}
      setActive={setActive}
      onRun={run}
      onClose={() => onClose()}
      className={className}
    />
  );
}

// ── 快捷键的写法 ──────────────────────────────────────────────────────────

/** Mac 上显示 ⌘，别处显示 Ctrl。只影响显示，判断按键时两个都认 */
export const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** 'mod+shift+o' → 'Ctrl Shift O' / '⌘ ⇧ O' */
export function keyLabel(combo: string): string {
  const mac = MOD === '⌘';
  return combo
    .split('+')
    .map((k) => ({
      mod: MOD,
      shift: mac ? '⇧' : 'Shift',
      alt: mac ? '⌥' : 'Alt',
      up: '↑',
      down: '↓',
      esc: 'Esc',
      enter: 'Enter',
    })[k] ?? k.toUpperCase())
    .join(mac ? '' : '+');
}
