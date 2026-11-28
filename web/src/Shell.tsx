import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ApiError, api, type CapabilitiesResponse, type Chain, type Member } from './api';
import { About } from './About';
import { CapabilitiesCtx } from './capabilities';
import { useDesktopHost } from './desktopHost';
import { translate, useI18n, type MsgKey } from './i18n';
import { Modal } from './Modal';
import { Palette, ShortcutsDialog, isCombo } from './Palette';
import { getPrefs, noteVisit, setPrefs, togglePin, usePrefs, type Theme } from './prefs';
import { Link, navigate } from './router';
import { ago, dirLabel, dotKind, group, groupOf, reorderGroupKeys, sortGroups, type Group } from './sessions';
import { ContextMenu, Menu, Toasts, copyText, keyLabel, openPalette, openShortcuts, openUsage, toast, type MenuItem } from './ui';
import { UsageDialog } from './Usage';
import { Wordmark } from './Wordmark';
import { DraftScope } from './drafts';
import { CanOpenTerminalCtx, openSessionTerminal } from './terminal';
import { draftScope, rememberBrowserScope } from '@baton/client-core';
import './workspace.css';

const MembersCtx = createContext<Member[] | null>(null);

export function useMember(key: string | null): Member | null {
  const all = useContext(MembersCtx);
  if (!key || !all) return null;
  return all.find((m) => m.key === key) ?? null;
}

const RAIL_MIN = 240;
const RAIL_MAX = 520;
const RAIL_DEFAULT = 300;

function readStored<T>(key: string, fallback: T, parse: (raw: string) => T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : parse(raw);
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

function dayBucket(ms: number, now: number, t: (k: MsgKey) => string): string {
  const d0 = new Date(now);
  d0.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (ms >= d0.getTime()) return t('shell.dayToday');
  if (ms >= d0.getTime() - day) return t('shell.dayYesterday');
  if (ms >= d0.getTime() - 6 * day) return t('shell.day7');
  if (ms >= d0.getTime() - 29 * day) return t('shell.day30');
  return t('shell.dayOlder');
}

const THEME_NEXT: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };
const THEME_KEY: Record<Theme, MsgKey> = { system: 'shell.themeSystem', light: 'shell.themeLight', dark: 'shell.themeDark' };

type DragGroupState = { key: string; pinned: boolean } | null;
type DropTargetState = { key: string; place: 'before' | 'after' } | null;
type OpenCtxMenu = { x: number; y: number; label: string; items: MenuItem[] } | null;

export function Shell({
  selectedKey = null,
  home = false,
  children,
}: {
  selectedKey?: string | null;
  home?: boolean;
  children?: ReactNode;
}) {
  const prefs = usePrefs();
  const { locale, t } = useI18n();
  const desktop = useDesktopHost();
  const [chains, setChains] = useState<Chain[] | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [isOwner, setIsOwner] = useState(false);
  const [canOpenTerminal, setCanOpenTerminal] = useState(false);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const [scope, setScope] = useState<string | null | undefined>(undefined);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const [palette, setPalette] = useState(false);
  const [keys, setKeys] = useState(false);
  const [usage, setUsage] = useState(false);
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<OpenCtxMenu>(null);
  const [dragGroup, setDragGroup] = useState<DragGroupState>(null);
  const [dropTarget, setDropTarget] = useState<DropTargetState>(null);

  const canOpenFolder = Boolean(desktop || canOpenTerminal);

  // Keep Windows native chrome & startup/error screens aligned with the user's Baton theme.
  useEffect(() => {
    if (!desktop) return;
    const sync = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      desktop.syncTheme(dark);
    };
    sync();
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    mq?.addEventListener?.('change', sync);
    return () => mq?.removeEventListener?.('change', sync);
  }, [desktop, prefs.theme]);

  useEffect(() => {
    let active = true;
    const identify = () => {
      void api.health().then((h) => {
        if (!active) return;
        if (!h.principal?.id) { setScope(null); return; }
        const next = draftScope(window.location.origin, h.principal.id, h.principal.generation);
        rememberBrowserScope(next);
        setIsOwner(h.principal.isOwner);
        setCanOpenTerminal(Boolean(h.canOpenTerminal));
        setScope(next);
      }).catch(() => { if (active) setScope((previous) => previous ?? null); });
      void api.capabilities().then((c) => {
        if (active) setCapabilities(c);
      }).catch(() => {});
    };
    identify();
    window.addEventListener('online', identify);
    return () => { active = false; window.removeEventListener('online', identify); };
  }, []);

  const [collapsed, setCollapsed] = useState(() => readStored('baton.rail.collapsed', false, (r) => r === '1'));
  const [width, setWidth] = useState(() =>
    readStored('baton.rail.width', RAIL_DEFAULT, (r) => {
      const n = Number(r);
      return Number.isFinite(n) ? Math.min(RAIL_MAX, Math.max(RAIL_MIN, n)) : RAIL_DEFAULT;
    }),
  );

  useEffect(() => writeStored('baton.rail.collapsed', collapsed ? '1' : '0'), [collapsed]);
  useEffect(() => writeStored('baton.rail.width', String(width)), [width]);

  useEffect(() => {
    if (selectedKey) noteVisit(selectedKey);
  }, [selectedKey]);

  const inflight = useRef(false);
  const refresh = useCallback(() => {
    if (inflight.current || document.hidden) return;
    inflight.current = true;
    api
      .sessions()
      .then((d) => {
        setChains(d.chains);
        setErr(null);
      })
      .catch((e: ApiError) => {
        if (e.status === 401) window.location.href = '/welcome';
        else setErr(e);
      })
      .finally(() => {
        inflight.current = false;
      });
  }, []);

  useEffect(() => {
    refresh();
    const onVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('baton:sessions', refresh);
    const t = setInterval(refresh, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('baton:sessions', refresh);
      clearInterval(t);
    };
  }, [refresh]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const members = useMemo(() => (chains ? chains.flatMap((c) => c.members) : null), [chains]);
  const activeMember = useMemo(
    () => (selectedKey && members ? members.find((m) => m.key === selectedKey) ?? null : null),
    [selectedKey, members],
  );

  /** 置顶区与普通区严格隔离排序，各自支持拖动自定义顺序 */
  const groups = useMemo(() => {
    if (!chains) return [];
    const gs = group(chains, prefs.filter, prefs.showArchived, '');
    return sortGroups(gs, prefs.pinned, prefs.groupOrder);
  }, [chains, prefs.filter, prefs.showArchived, prefs.pinned, prefs.groupOrder]);

  const pinnedSet = useMemo(() => new Set(prefs.pinned), [prefs.pinned]);
  const pinnedGroupCount = useMemo(() => groups.filter((g) => pinnedSet.has(g.key)).length, [groups, pinnedSet]);

  const visible = useMemo(() => groups.flatMap((g) => g.threads.flat()), [groups]);
  const total = visible.length;
  const waiting = useMemo(() => visible.filter((m) => m.waiting), [visible]);

  const byDay = useMemo(() => {
    const out: { label: string; items: Member[] }[] = [];
    const tr = (k: MsgKey) => translate(locale, k);
    for (const m of [...visible].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      const label = dayBucket(m.mtimeMs, now, tr);
      const last = out[out.length - 1];
      if (last?.label === label) last.items.push(m);
      else out.push({ label, items: [m] });
    }
    return out;
  }, [visible, now, locale]);

  const order = useMemo(
    () => (prefs.listMode === 'recent' ? byDay.flatMap((s) => s.items) : visible).map((m) => m.key),
    [prefs.listMode, byDay, visible],
  );

  const openFolderAction = useCallback((dir: string) => {
    if (desktop) {
      void desktop.openFolder(dir).catch((e: Error) => toast(t('shell.openFolderFailed', { msg: e.message }), 4000));
      return;
    }
    void api.openDir(dir).catch((e: ApiError) => toast(t('shell.openFolderFailed', { msg: e.message }), 4000));
  }, [desktop, t]);

  const archiveSessionAction = useCallback((m: Member, archived: boolean) => {
    void api.setArchived(m.key, archived)
      .then(() => {
        setChains((prev) => prev?.map((c) => ({
          ...c,
          members: c.members.map((x) => (x.key === m.key ? { ...x, isArchived: archived } : x)),
        })) ?? null);
        window.dispatchEvent(new Event('baton:sessions'));
        toast(archived ? t('shell.archivedToast') : t('shell.unarchivedToast'));
      })
      .catch((e: ApiError) => toast(t('shell.archiveFailed', { msg: e.message }), 4000));
  }, [t]);

  const archiveProjectAction = useCallback((g: Group) => {
    const targets = g.threads.flat().filter((m) => !m.isArchived);
    if (!targets.length) return;
    void Promise.all(targets.map((m) => api.setArchived(m.key, true)))
      .then(() => {
        const keysSet = new Set(targets.map((m) => m.key));
        setChains((prev) => prev?.map((c) => ({
          ...c,
          members: c.members.map((x) => (keysSet.has(x.key) ? { ...x, isArchived: true } : x)),
        })) ?? null);
        window.dispatchEvent(new Event('baton:sessions'));
        toast(t('shell.archivedProjectToast', { n: targets.length }));
      })
      .catch((e: ApiError) => toast(t('shell.archiveFailed', { msg: e.message }), 4000));
  }, [t]);

  const toggleGroup = useCallback((k: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    }), []);

  const buildProjectMenuItems = useCallback((g: Group, open: boolean, pinned: boolean): MenuItem[] => {
    const hasUnarchived = g.threads.some((th) => th.some((m) => !m.isArchived));
    const items: MenuItem[] = [
      {
        label: pinned ? t('shell.unpin') : t('shell.pinDir'),
        icon: <Icon name="pin" />,
        onSelect: () => togglePin(g.key),
      },
      ...(canOpenFolder && g.newDir
        ? [{
          label: t('shell.openFolder'),
          icon: <Icon name="folderOpen" />,
          onSelect: () => openFolderAction(g.newDir as string),
        }]
        : []),
      ...(g.newDir
        ? [{
          label: t('shell.newSession'),
          icon: <Icon name="plus" />,
          onSelect: () => navigate(`/new?cwd=${encodeURIComponent(g.newDir as string)}&agent=${g.newAgent}`),
        }]
        : []),
      {
        label: open ? t('shell.collapseGroup') : t('shell.expandGroup'),
        icon: <Icon name={open ? 'chevUp' : 'chevDown'} />,
        onSelect: () => toggleGroup(g.key),
      },
    ];
    if (hasUnarchived) {
      items.push('sep', {
        label: t('shell.archiveProject'),
        icon: <Icon name="archive" />,
        onSelect: () => archiveProjectAction(g),
      });
    }
    return items;
  }, [canOpenFolder, openFolderAction, archiveProjectAction, toggleGroup, t]);

  const handleGroupDrop = useCallback((targetKey: string, targetPinned: boolean, place: 'before' | 'after') => {
    if (!dragGroup || dragGroup.pinned !== targetPinned || dragGroup.key === targetKey) {
      setDragGroup(null);
      setDropTarget(null);
      return;
    }
    if (targetPinned) {
      const visiblePinned = groups.filter((g) => pinnedSet.has(g.key)).map((g) => g.key);
      const hiddenPinned = prefs.pinned.filter((k) => !visiblePinned.includes(k));
      const reordered = reorderGroupKeys(visiblePinned, dragGroup.key, targetKey, place);
      setPrefs({ pinned: [...reordered, ...hiddenPinned] });
    } else {
      const visibleNormal = groups.filter((g) => !pinnedSet.has(g.key)).map((g) => g.key);
      const hiddenNormal = prefs.groupOrder.filter((k) => !visibleNormal.includes(k) && !pinnedSet.has(k));
      const reordered = reorderGroupKeys(visibleNormal, dragGroup.key, targetKey, place);
      setPrefs({ groupOrder: [...reordered, ...hiddenNormal] });
    }
    setDragGroup(null);
    setDropTarget(null);
  }, [dragGroup, groups, pinnedSet, prefs.pinned, prefs.groupOrder]);

  type SidebarFlatItem =
    | { kind: 'waiting-head'; key: string; count: number }
    | { kind: 'day-head'; key: string; label: string }
    | { kind: 'pin-sep'; key: string }
    | { kind: 'group-head'; key: string; group: Group; open: boolean; pinned: boolean }
    | {
        kind: 'row';
        key: string;
        m: Member;
        showDir?: boolean;
        thread?: { head: boolean; tail: boolean } | null;
        forkLabel?: boolean;
        dup?: boolean;
      };

  const flatSidebarItems = useMemo<SidebarFlatItem[]>(() => {
    const out: SidebarFlatItem[] = [];
    if (waiting.length > 0) {
      out.push({ kind: 'waiting-head', key: 'waiting-head', count: waiting.length });
      for (const m of waiting) {
        out.push({ kind: 'row', key: `dup:${m.key}`, m, showDir: true, dup: true });
      }
    }
    if (prefs.listMode === 'recent') {
      for (const s of byDay) {
        out.push({ kind: 'day-head', key: `day:${s.label}`, label: s.label });
        for (const m of s.items) {
          out.push({ kind: 'row', key: `row:${m.key}`, m, showDir: true });
        }
      }
    } else {
      let emittedPinSep = false;
      for (const g of groups) {
        const open = !closed.has(g.key);
        const pinned = pinnedSet.has(g.key);
        if (!pinned && pinnedGroupCount > 0 && !emittedPinSep) {
          emittedPinSep = true;
          out.push({ kind: 'pin-sep', key: 'pin-sep' });
        }
        out.push({ kind: 'group-head', key: `grp:${g.key}`, group: g, open, pinned });
        if (open) {
          for (const thread of g.threads) {
            thread.forEach((m, i) => {
              out.push({
                kind: 'row',
                key: `row:${m.key}`,
                m,
                thread: thread.length > 1 ? { head: i === 0, tail: i === thread.length - 1 } : null,
                forkLabel: !!m.parentId && thread.length === 1,
              });
            });
          }
        }
      }
    }
    return out;
  }, [waiting, prefs.listMode, pinnedSet, pinnedGroupCount, byDay, groups, closed]);

  const railListRef = useRef<HTMLDivElement | null>(null);
  const [railScroll, setRailScroll] = useState({ top: 0, height: 640 });
  const virtualizeRail = flatSidebarItems.length > 60;
  const RAIL_ROW_H = 34;
  const RAIL_OVERSCAN = 14;

  useEffect(() => {
    const el = railListRef.current;
    if (!el || !virtualizeRail) return undefined;
    const measure = () => setRailScroll((prev) => (prev.height === el.clientHeight ? prev : { ...prev, height: el.clientHeight || 640 }));
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [virtualizeRail]);

  useEffect(() => {
    if (!selectedKey || !members) return;
    const m = members.find((x) => x.key === selectedKey);
    if (!m) return;
    const k = groupOf(m).key;
    setClosed((prev) => {
      if (!prev.has(k)) return prev;
      const next = new Set(prev);
      next.delete(k);
      return next;
    });
  }, [selectedKey, members]);

  useEffect(() => {
    if (!selectedKey || !chains || collapsed) return;
    if (virtualizeRail && railListRef.current) {
      const idx = flatSidebarItems.findIndex((it) => it.kind === 'row' && !it.dup && it.m.key === selectedKey);
      if (idx >= 0) {
        const el = railListRef.current;
        const targetTop = idx * RAIL_ROW_H;
        if (targetTop < el.scrollTop || targetTop + RAIL_ROW_H > el.scrollTop + el.clientHeight) {
          el.scrollTop = Math.max(0, targetTop - Math.floor(el.clientHeight / 2));
        }
      }
      return;
    }
    const el = document.querySelector<HTMLElement>(`.rail-list [data-row-key="${CSS.escape(selectedKey)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedKey, chains, closed, prefs.filter, prefs.showArchived, prefs.listMode, collapsed, virtualizeRail, flatSidebarItems]);

  /* ── 全局浮层与快捷键 ── */

  useEffect(() => {
    const onPalette = () => setPalette((v) => !v);
    const onKeys = () => setKeys(true);
    const onRail = () => setCollapsed((v) => !v);
    const onUsage = () => setUsage(true);
    const onSettings = () => setSettingsSection('look');
    window.addEventListener('baton:usage', onUsage);
    window.addEventListener('baton:palette', onPalette);
    window.addEventListener('baton:shortcuts', onKeys);
    window.addEventListener('baton:rail', onRail);
    window.addEventListener('baton:settings', onSettings);
    return () => {
      window.removeEventListener('baton:palette', onPalette);
      window.removeEventListener('baton:shortcuts', onKeys);
      window.removeEventListener('baton:rail', onRail);
      window.removeEventListener('baton:usage', onUsage);
      window.removeEventListener('baton:settings', onSettings);
    };
  }, []);

  useEffect(() => {
    const go = (key: string | undefined) => key && navigate(`/session/${encodeURIComponent(key)}`);
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (isCombo(e, 'mod+k')) {
        e.preventDefault();
        setPalette((v) => !v);
        return;
      }
      if (document.querySelector('.dlg-scrim, .menu')) return;
      const hit = (combo: string) => {
        if (!isCombo(e, combo)) return false;
        e.preventDefault();
        return true;
      };
      if (hit('mod+shift+o')) navigate('/new');
      else if (hit('mod+b')) setCollapsed((v) => !v);
      else if (hit('mod+/')) setKeys(true);
      else if (hit('mod+,')) setSettingsSection('look');
      else if (hit('mod+shift+l')) go(getPrefs().visited.find((k) => k !== selectedKey && members?.some((m) => m.key === k)));
      else if (hit('alt+up') || hit('alt+down')) {
        if (!order.length) return;
        const at = selectedKey ? order.indexOf(selectedKey) : -1;
        const down = e.key === 'ArrowDown';
        const next = at < 0 ? (down ? 0 : order.length - 1) : Math.max(0, Math.min(order.length - 1, at + (down ? 1 : -1)));
        go(order[next]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [order, selectedKey, members]);

  const draggingRail = useRef(false);
  const onHandleDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingRail.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add('is-resizing');
  }, []);

  const onHandleMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRail.current) return;
    setWidth(Math.min(RAIL_MAX, Math.max(RAIL_MIN, e.clientX)));
  }, []);

  const onHandleUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    draggingRail.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
    document.body.classList.remove('is-resizing');
  }, []);

  const filtered = prefs.filter !== 'all' || prefs.showArchived || prefs.listMode !== 'folders';
  const dState = desktop?.state ?? null;
  const updateState = dState?.updateState ?? 'idle';
  const updateVer = dState?.updateVersion ?? null;
  const updatePct = dState?.updateProgress ?? 0;
  const tunnelOnline = Boolean(dState?.namedTunnelActive || dState?.tunnelActive);

  // Bottom-left floating Settings popover menu items (Item 10)
  const settingsPopoverItems: MenuItem[] = [
    { section: t('shell.themeMenu') },
    { label: t('shell.themeSystem'), checked: prefs.theme === 'system', onSelect: () => setPrefs({ theme: 'system' }) },
    { label: t('shell.themeLight'), checked: prefs.theme === 'light', onSelect: () => setPrefs({ theme: 'light' }) },
    { label: t('shell.themeDark'), checked: prefs.theme === 'dark', onSelect: () => setPrefs({ theme: 'dark' }) },
    'sep',
    { section: t('shell.langMenu') },
    { label: t('lang.auto'), checked: prefs.locale === 'auto', onSelect: () => setPrefs({ locale: 'auto' }) },
    { label: t('lang.zh'), checked: prefs.locale === 'zh', onSelect: () => setPrefs({ locale: 'zh' }) },
    { label: t('lang.en'), checked: prefs.locale === 'en', onSelect: () => setPrefs({ locale: 'en' }) },
    'sep',
    { label: t('shell.showArchived'), checked: prefs.showArchived, onSelect: () => setPrefs({ showArchived: !prefs.showArchived }) },
    ...(isOwner ? [{ label: t('shell.usage'), icon: <Icon name="gauge" />, onSelect: openUsage }] : []),
    { label: t('shell.shortcuts'), icon: <Icon name="keyboard" />, hint: keyLabel('mod+/'), onSelect: openShortcuts },
    ...(desktop
      ? [
        'sep' as const,
        ...((updateState === 'available' || updateState === 'ready') && updateVer
          ? [{
            label: t('shell.updatePill', { ver: updateVer }),
            icon: <Icon name="download" />,
            onSelect: () => { void desktop.installUpdate(); },
          }]
          : [{
            label: t('about.desktopUpdateCheck'),
            icon: <Icon name="download" />,
            onSelect: () => { void desktop.checkUpdate(); },
          }]),
        { label: t('about.desktopDoctor'), icon: <Icon name="terminal" />, onSelect: desktop.openDiagnostics },
        { label: t('about.desktopLogs'), icon: <Icon name="folderOpen" />, onSelect: desktop.openLogs },
      ]
      : []),
    'sep',
    {
      label: t('shell.allSettings'),
      icon: <Icon name="gear" />,
      hint: keyLabel('mod+,'),
      onSelect: () => setSettingsSection('look'),
    },
  ];

  const renderProjectHead = (g: Group, open: boolean, pinned: boolean) => {
    const items = buildProjectMenuItems(g, open, pinned);
    const isDropBefore = dropTarget?.key === g.key && dropTarget.place === 'before';
    const isDropAfter = dropTarget?.key === g.key && dropTarget.place === 'after';
    const isDragging = dragGroup?.key === g.key;
    return (
      <div
        className={`grp-head-row${pinned ? ' is-pinned' : ''}${isDragging ? ' is-dragging' : ''}${isDropBefore ? ' is-drop-before' : ''}${isDropAfter ? ' is-drop-after' : ''}`}
        draggable={prefs.listMode === 'folders'}
        onContextMenu={(e: ReactMouseEvent<HTMLDivElement>) => {
          e.preventDefault();
          setCtxMenu({ x: e.clientX, y: e.clientY, label: t('shell.projectActions'), items });
        }}
        onDragStart={(e: ReactDragEvent<HTMLDivElement>) => {
          setDragGroup({ key: g.key, pinned });
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', g.key);
        }}
        onDragOver={(e: ReactDragEvent<HTMLDivElement>) => {
          if (!dragGroup || dragGroup.pinned !== pinned || dragGroup.key === g.key) {
            if (dropTarget?.key === g.key) setDropTarget(null);
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const rect = e.currentTarget.getBoundingClientRect();
          const place: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
          setDropTarget((prev) => (prev?.key === g.key && prev.place === place ? prev : { key: g.key, place }));
        }}
        onDragLeave={(e: ReactDragEvent<HTMLDivElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropTarget((prev) => (prev?.key === g.key ? null : prev));
          }
        }}
        onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          const place: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
          handleGroupDrop(g.key, pinned, place);
        }}
        onDragEnd={() => {
          setDragGroup(null);
          setDropTarget(null);
        }}
      >
        <button
          type="button"
          className="grp-head"
          aria-expanded={open}
          onClick={() => toggleGroup(g.key)}
        >
          <Icon name={open ? 'folderOpen' : 'folder'} className="grp-ico" />
          <span className="grp-name">{g.label}</span>
          {pinned && <Icon name="pin" className="grp-pinned" />}
          <span className="grp-count">{g.count}</span>
        </button>
        <div className="grp-acts">
          <Menu
            label={t('shell.projectActions')}
            align="end"
            items={items}
            trigger={(p) => (
              <button
                type="button"
                {...p}
                className="grp-act-btn"
                aria-label={`${t('shell.projectActions')} ${g.label}`}
                title={t('shell.moreActions')}
              >
                <Icon name="more" />
              </button>
            )}
          />
          {g.newDir && (
            <button
              type="button"
              className="grp-act-btn"
              onClick={() => navigate(`/new?cwd=${encodeURIComponent(g.newDir as string)}&agent=${g.newAgent}`)}
              aria-label={t('shell.newInDir', { dir: g.label })}
              title={t('shell.newInDir', { dir: g.label })}
            >
              <Icon name="compose" />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      className="ws"
      data-desktop={desktop ? '1' : '0'}
      data-content={home ? 'home' : children ? 'yes' : 'no'}
      data-rail={collapsed ? 'off' : 'on'}
      style={{ ['--rail-w' as string]: `${width}px` }}
    >
      {desktop && (
        <header className="dt-bar" role="banner">
          <div className="dt-left">
            <Link to="/" className="dt-brand" aria-label={t('shell.homeLabel')}>
              <Wordmark />
            </Link>
            <button
              type="button"
              className="dt-ico-btn"
              onClick={() => setCollapsed((v) => !v)}
              aria-label={collapsed ? t('shell.showRail') : t('shell.hideRail')}
              title={`${collapsed ? t('shell.showRail') : t('shell.hideRail')} (${keyLabel('mod+b')})`}
            >
              <Icon name="sidebar" />
            </button>
          </div>

          <div
            className="dt-drag"
            onMouseDown={(e) => {
              if (e.button === 0 && e.detail === 1) desktop.windowDrag();
            }}
            onDoubleClick={() => desktop.windowToggleMaximize()}
            onContextMenu={(e) => {
              e.preventDefault();
              desktop.windowSystemMenu(e.screenX, e.screenY);
            }}
          >
            {activeMember && <span className="dt-title">{activeMember.title}</span>}
          </div>

          <div className="dt-right">
            {(updateState === 'available' || updateState === 'ready') && updateVer && (
              <button
                type="button"
                className="dt-update-pill"
                disabled={desktop.busy}
                onClick={() => void desktop.installUpdate()}
                title={t('about.desktopUpdateBtn')}
              >
                <Icon name="download" />
                <span>{t('shell.updatePill', { ver: updateVer })}</span>
              </button>
            )}
            {updateState === 'downloading' && (
              <span className="dt-update-pill is-progress" role="status">
                {t('shell.updateDownloading', { pct: updatePct })}
              </span>
            )}
            {updateState === 'installing' && (
              <span className="dt-update-pill is-progress" role="status">
                {t('shell.updateInstalling')}
              </span>
            )}
            {tunnelOnline && (
              <button
                type="button"
                className="dt-status-pill"
                onClick={() => setSettingsSection('desktop')}
                title={dState?.effectivePublicUrl ?? dState?.tunnelUrl ?? 'Cloudflare'}
              >
                <span className="dt-status-dot" aria-hidden="true" />
                <span>Cloudflare</span>
              </button>
            )}
            <div className="dt-win-btns">
              <button
                type="button"
                className="dt-win-btn"
                onClick={desktop.windowMinimize}
                aria-label={t('shell.titlebarMin')}
                title={t('shell.titlebarMin')}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1 5h8" stroke="currentColor" strokeWidth="1.1" />
                </svg>
              </button>
              <button
                type="button"
                className="dt-win-btn"
                onClick={desktop.windowToggleMaximize}
                aria-label={dState?.windowMaximized ? t('shell.titlebarRestore') : t('shell.titlebarMax')}
                title={dState?.windowMaximized ? t('shell.titlebarRestore') : t('shell.titlebarMax')}
              >
                {dState?.windowMaximized ? (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <rect x="1.5" y="3" width="5.5" height="5.5" stroke="currentColor" strokeWidth="1.1" />
                    <path d="M3 3V1.5h5.5V7H7" stroke="currentColor" strokeWidth="1.1" />
                  </svg>
                ) : (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1.1" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="dt-win-btn dt-win-close"
                onClick={desktop.windowClose}
                aria-label={t('shell.titlebarClose')}
                title={t('shell.titlebarClose')}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.15" />
                </svg>
              </button>
            </div>
          </div>
        </header>
      )}

      {!desktop && collapsed && (
        <button
          type="button"
          className="rail-peek"
          onClick={() => setCollapsed(false)}
          aria-label={t('shell.showRail')}
          title={`${t('shell.showRail')} (${keyLabel('mod+b')})`}
        >
          <Icon name="sidebar" />
        </button>
      )}

      <aside className="rail" inert={collapsed}>
        <div className="rail-inner">
          <div className="rail-top">
            {!desktop && (
              <div className="rail-line">
                <Link to="/" className="rail-brand" aria-label={t('shell.homeLabel')}>
                  <Wordmark />
                </Link>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setCollapsed(true)}
                  aria-label={t('shell.hideRail')}
                  title={`${t('shell.hideRail')} (${keyLabel('mod+b')})`}
                >
                  <Icon name="sidebar" />
                </button>
              </div>
            )}

            <Link className="rail-act" to="/new">
              <Icon name="plus" />
              <span className="rail-act-label">{t('shell.newSession')}</span>
              <kbd>{keyLabel('mod+shift+o')}</kbd>
            </Link>
            <button type="button" className="rail-act" onClick={openPalette}>
              <Icon name="search" />
              <span className="rail-act-label">{t('shell.search')}</span>
              <kbd>{keyLabel('mod+k')}</kbd>
            </button>
          </div>

          <div className="rail-head">
            <span className="rail-head-title">
              {prefs.listMode === 'recent' ? t('shell.recent') : t('shell.sessions')}
              {prefs.filter !== 'all' && <span className="rail-head-tag">{prefs.filter}</span>}
              {prefs.showArchived && <span className="rail-head-tag">{t('shell.includingArchived')}</span>}
            </span>
            <Menu
              label={t('shell.listSettings')}
              align="end"
              items={[
                { section: t('shell.sortSection') },
                { label: t('shell.sortFolders'), checked: prefs.listMode === 'folders', onSelect: () => setPrefs({ listMode: 'folders' }) },
                { label: t('shell.sortRecent'), checked: prefs.listMode === 'recent', onSelect: () => setPrefs({ listMode: 'recent' }) },
                'sep',
                { section: 'Agent' },
                { label: t('shell.agentAll'), checked: prefs.filter === 'all', onSelect: () => setPrefs({ filter: 'all' }) },
                { label: 'Claude', checked: prefs.filter === 'claude', onSelect: () => setPrefs({ filter: 'claude' }) },
                { label: 'Codex', checked: prefs.filter === 'codex', onSelect: () => setPrefs({ filter: 'codex' }) },
                { label: 'Antigravity', checked: prefs.filter === 'antigravity', onSelect: () => setPrefs({ filter: 'antigravity' }) },
                'sep',
                { label: t('shell.showArchived'), checked: prefs.showArchived, onSelect: () => setPrefs({ showArchived: !prefs.showArchived }) },
                ...(prefs.listMode === 'folders' && groups.length
                  ? ['sep' as const, { label: t('shell.collapseAll'), onSelect: () => setClosed(new Set(groups.map((g) => g.key))) }, { label: t('shell.expandAll'), onSelect: () => setClosed(new Set()) }]
                  : []),
              ]}
              trigger={(p) => (
                <button
                  type="button"
                  {...p}
                  className={`icon-btn rail-filter${filtered ? ' is-on' : ''}`}
                  title={t('shell.filterTitle')}
                  aria-label={t('shell.filterTitle')}
                >
                  <Icon name="filter" />
                </button>
              )}
            />
          </div>

          <div
            className="rail-list"
            ref={railListRef}
            onScroll={virtualizeRail ? (e) => {
              const top = e.currentTarget.scrollTop;
              setRailScroll((prev) => (Math.abs(prev.top - top) < RAIL_ROW_H / 2 ? prev : { ...prev, top }));
            } : undefined}
          >
            {err && (
              <p className="rail-error" role="alert">
                <span>{err.message}</span>
                <span className="dim">{err.fix}</span>
              </p>
            )}
            {!chains && !err && (
              <p className="rail-hint">
                <span className="bounce" aria-hidden="true" />
                {t('shell.loadingSessions')}
              </p>
            )}
            {chains && total === 0 && (
              <p className="rail-hint">
                {prefs.filter === 'all' ? t('shell.emptyAll') : t('shell.emptyFiltered', { agent: prefs.filter })}
              </p>
            )}

            {virtualizeRail ? (() => {
              const start = Math.max(0, Math.floor(railScroll.top / RAIL_ROW_H) - RAIL_OVERSCAN);
              const count = Math.ceil((railScroll.height || 640) / RAIL_ROW_H) + RAIL_OVERSCAN * 2;
              const end = Math.min(flatSidebarItems.length, start + count);
              const slice = flatSidebarItems.slice(start, end);
              const topPad = start * RAIL_ROW_H;
              const bottomPad = Math.max(0, (flatSidebarItems.length - end) * RAIL_ROW_H);
              return (
                <ul className="rows" style={{ paddingTop: topPad, paddingBottom: bottomPad }}>
                  {slice.map((item) => {
                    if (item.kind === 'waiting-head') {
                      return (
                        <li key={item.key} className="grp is-waiting" style={{ listStyle: 'none' }}>
                          <div className="grp-head-row">
                            <span className="grp-head is-static">
                              <span className="grp-name">{t('shell.waitingGroup')}</span>
                              <span className="grp-count">{item.count}</span>
                            </span>
                          </div>
                        </li>
                      );
                    }
                    if (item.kind === 'day-head') {
                      return (
                        <li key={item.key} className="grp-head-row" style={{ listStyle: 'none' }}>
                          <span className="grp-head is-static">
                            <span className="grp-name">{item.label}</span>
                          </span>
                        </li>
                      );
                    }
                    if (item.kind === 'pin-sep') {
                      return <li key={item.key} className="grp-pin-sep" role="separator" />;
                    }
                    if (item.kind === 'group-head') {
                      return (
                        <li key={item.key} style={{ listStyle: 'none' }}>
                          {renderProjectHead(item.group, item.open, item.pinned)}
                        </li>
                      );
                    }
                    return (
                      <Row
                        key={item.key}
                        m={item.m}
                        selected={item.m.key === selectedKey}
                        now={now}
                        showDir={item.showDir}
                        thread={item.thread}
                        forkLabel={item.forkLabel}
                        dup={item.dup}
                        canOpenTerminal={canOpenTerminal}
                        onArchive={archiveSessionAction}
                        onContextMenuOpen={setCtxMenu}
                      />
                    );
                  })}
                </ul>
              );
            })() : (
              <>
                {waiting.length > 0 && (
                  <section className="grp is-waiting">
                    <div className="grp-head-row">
                      <span className="grp-head is-static">
                        <span className="grp-name">{t('shell.waitingGroup')}</span>
                        <span className="grp-count">{waiting.length}</span>
                      </span>
                    </div>
                    <ul className="rows">
                      {waiting.map((m) => (
                        <Row
                          key={m.key}
                          m={m}
                          selected={m.key === selectedKey}
                          now={now}
                          showDir
                          dup
                          canOpenTerminal={canOpenTerminal}
                          onArchive={archiveSessionAction}
                          onContextMenuOpen={setCtxMenu}
                        />
                      ))}
                    </ul>
                  </section>
                )}

                {prefs.listMode === 'recent'
                  ? byDay.map((s) => (
                    <section className="grp" key={s.label}>
                      <div className="grp-head-row">
                        <span className="grp-head is-static">
                          <span className="grp-name">{s.label}</span>
                        </span>
                      </div>
                      <ul className="rows">
                        {s.items.map((m) => (
                          <Row
                            key={m.key}
                            m={m}
                            selected={m.key === selectedKey}
                            now={now}
                            showDir
                            canOpenTerminal={canOpenTerminal}
                            onArchive={archiveSessionAction}
                            onContextMenuOpen={setCtxMenu}
                          />
                        ))}
                      </ul>
                    </section>
                  ))
                  : groups.map((g, idx) => {
                    const open = !closed.has(g.key);
                    const pinned = pinnedSet.has(g.key);
                    const showPinDivider = !pinned && pinnedGroupCount > 0 && idx === pinnedGroupCount;
                    return (
                      <section className={`grp${pinned ? ' is-pinned' : ''}`} key={g.key}>
                        {showPinDivider && <div className="grp-pin-sep" role="separator" />}
                        {renderProjectHead(g, open, pinned)}
                        {open && (
                          <ul className="rows">
                            {g.threads.map((thread) =>
                              thread.map((m, i) => (
                                <Row
                                  key={m.key}
                                  m={m}
                                  selected={m.key === selectedKey}
                                  now={now}
                                  thread={thread.length > 1 ? { head: i === 0, tail: i === thread.length - 1 } : null}
                                  forkLabel={!!m.parentId && thread.length === 1}
                                  canOpenTerminal={canOpenTerminal}
                                  onArchive={archiveSessionAction}
                                  onContextMenuOpen={setCtxMenu}
                                />
                              )),
                            )}
                          </ul>
                        )}
                      </section>
                    );
                  })}
              </>
            )}
          </div>

          <div className="rail-foot">
            <Menu
              label={t('shell.settings')}
              align="start"
              placement="up"
              items={settingsPopoverItems}
              trigger={(p) => (
                <button
                  type="button"
                  {...p}
                  className="rail-settings"
                  title={`${t('shell.settings')} (${keyLabel('mod+,')})`}
                >
                  <Icon name="gear" />
                  <span>{t('shell.settings')}</span>
                </button>
              )}
            />
            <span className="rail-foot-tools">
              {isOwner && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={openUsage}
                  aria-label={t('shell.usage')}
                  title={t('shell.usage')}
                >
                  <Icon name="gauge" />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPrefs({ theme: THEME_NEXT[prefs.theme] })}
                aria-label={t('shell.themePrefix', { theme: t(THEME_KEY[prefs.theme]) })}
                title={t('shell.themePrefix', { theme: t(THEME_KEY[prefs.theme]) })}
              >
                <Icon name={prefs.theme === 'dark' ? 'moon' : prefs.theme === 'light' ? 'sun' : 'auto'} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={openShortcuts}
                aria-label={t('shell.shortcuts')}
                title={`${t('shell.shortcuts')} (${keyLabel('mod+/')})`}
              >
                <Icon name="keyboard" />
              </button>
            </span>
          </div>
        </div>

        <div
          className="rail-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('shell.dragWidth')}
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
          onDoubleClick={() => setWidth(RAIL_DEFAULT)}
          title={t('shell.dragWidth')}
        />
      </aside>

      <main className="stage">
        {children && scope !== undefined ? (
          <CapabilitiesCtx.Provider value={capabilities}>
            <DraftScope.Provider value={scope} key={scope}>
              <CanOpenTerminalCtx.Provider value={canOpenTerminal}>
                <MembersCtx.Provider value={members}>{children}</MembersCtx.Provider>
              </CanOpenTerminalCtx.Provider>
            </DraftScope.Provider>
          </CapabilitiesCtx.Provider>
        ) : (
          <div className="stage-empty">
            <p className="stage-line">
              <span className="bounce" aria-hidden="true" />
              {t('shell.loadingSessions')}
            </p>
          </div>
        )}
      </main>

      {palette && <Palette members={members} current={selectedKey} isOwner={isOwner} canOpenTerminal={canOpenTerminal} onClose={() => setPalette(false)} />}
      {keys && <ShortcutsDialog onClose={() => setKeys(false)} />}
      {usage && isOwner && <UsageDialog onClose={() => setUsage(false)} />}
      {settingsSection && (
        <Modal
          title={t('about.title')}
          className="settings-dlg"
          onClose={() => setSettingsSection(null)}
        >
          <About embedded initialSection={settingsSection} />
        </Modal>
      )}
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          label={ctxMenu.label}
          items={ctxMenu.items}
          onClose={() => setCtxMenu(null)}
        />
      )}
      <Toasts />
    </div>
  );
}

function Row({
  m, selected, now, showDir = false, thread = null, forkLabel = false, dup = false, canOpenTerminal = false,
  onArchive, onContextMenuOpen,
}: {
  m: Member;
  selected: boolean;
  now: number;
  showDir?: boolean;
  thread?: { head: boolean; tail: boolean } | null;
  forkLabel?: boolean;
  dup?: boolean;
  canOpenTerminal?: boolean;
  onArchive: (m: Member, archived: boolean) => void;
  onContextMenuOpen: (menu: OpenCtxMenu) => void;
}) {
  const href = `/session/${encodeURIComponent(m.key)}`;
  const gk = groupOf(m).key;
  const pinned = usePrefs().pinned.includes(gk);
  const { t } = useI18n();
  const facts = [
    m.agent,
    ago(m.mtimeMs, now),
    ...(showDir ? [m.project?.name ?? dirLabel(m.cwd)] : []),
    ...(m.running ? [t('shell.statusRunning')] : m.waiting ? [t('shell.statusWaiting')] : []),
    ...(m.isArchived ? [t('shell.archived')] : []),
    ...(forkLabel ? [t('shell.fork')] : []),
  ];
  const [tip, setTip] = useState<{ top: number; left: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setTip(null);
  };
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  useEffect(() => {
    if (!tip) return;
    const off = () => setTip(null);
    window.addEventListener('scroll', off, true);
    return () => window.removeEventListener('scroll', off, true);
  }, [tip]);

  const rowMenuItems: MenuItem[] = [
    ...(canOpenTerminal && m.supportsTerminal
      ? [{ label: t('shell.openTerminal'), icon: <Icon name="terminal" />, onSelect: () => { void openSessionTerminal(m.key); } }]
      : []),
    { label: t('shell.openNewTab'), onSelect: () => window.open(href, '_blank', 'noopener') },
    { label: t('shell.copyLink'), onSelect: () => copyText(new URL(href, window.location.origin).href, t('shell.copiedLink')) },
    {
      label: m.isArchived ? t('shell.unarchiveSession') : t('shell.archiveSession'),
      icon: <Icon name="archive" />,
      onSelect: () => onArchive(m, !m.isArchived),
    },
    'sep',
    { label: pinned ? t('shell.unpin') : t('shell.pinDir'), icon: <Icon name="pin" />, onSelect: () => togglePin(gk) },
  ];

  return (
    <li
      className={`row-li${thread ? ` in-thread${thread.head ? ' is-head' : ''}${thread.tail ? ' is-tail' : ''}` : ''}`}
      onMouseEnter={(e) => {
        const el = e.currentTarget;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          const r = el.getBoundingClientRect();
          setTip({ top: r.top + r.height / 2, left: r.right + 8 });
        }, 350);
      }}
      onMouseLeave={hide}
      onMouseDown={hide}
      onContextMenu={(e) => {
        e.preventDefault();
        hide();
        onContextMenuOpen({ x: e.clientX, y: e.clientY, label: t('shell.sessionActions'), items: rowMenuItems });
      }}
    >
      <Link
        to={href}
        className={`row${selected ? ' is-on' : ''}`}
        aria-current={selected ? 'page' : undefined}
        aria-label={`${m.title}，${facts.join('，')}`}
        data-row-key={dup ? undefined : m.key}
        onClick={hide}
      >
        <span className={`rdot${dotKind(m)}`} aria-hidden="true" />
        <span className="row-title">{m.title}</span>
      </Link>
      {tip && createPortal(
        <div className="row-tip" role="tooltip" style={{ top: tip.top, left: tip.left }}>
          <span className="row-tip-title">{m.title}</span>
          <span className="row-tip-meta">
            <span className="row-agent">{m.agent}</span>
            {facts.slice(1).map((f) => <span key={f}>{f}</span>)}
          </span>
        </div>,
        document.body,
      )}
      <Menu
        label={t('shell.sessionActions')}
        align="end"
        items={rowMenuItems}
        trigger={(p) => (
          <button type="button" {...p} className="row-more" aria-label={m.title} title={t('shell.moreActions')}>
            <Icon name="more" />
          </button>
        )}
      />
    </li>
  );
}

/**
 * 侧栏与菜单用到的线条图标，全部 16×16、currentColor。
 */
export function Icon({ name, className }: { name: string; className?: string }) {
  const paths: Record<string, ReactNode> = {
    sidebar: (
      <>
        <rect x="2" y="3" width="12" height="10" rx="2" />
        <path d="M6.5 3v10" />
      </>
    ),
    plus: <path d="M8 3.2v9.6M3.2 8h9.6" />,
    compose: (
      <>
        <path d="M10.8 2.4 13.6 5.2 6.8 12H4v-2.8l6.8-6.8Z" />
        <path d="M2.5 13.5h11" />
      </>
    ),
    panel: (
      <>
        <rect x="2" y="3" width="12" height="10" rx="2" />
        <path d="M9.5 3v10" />
      </>
    ),
    target: (
      <>
        <circle cx="8" cy="8" r="5.6" />
        <circle cx="8" cy="8" r="2.6" />
        <circle cx="8" cy="8" r="0.5" fill="currentColor" />
      </>
    ),
    search: (
      <>
        <circle cx="7" cy="7" r="4.4" />
        <path d="m10.3 10.3 3.2 3.2" />
      </>
    ),
    filter: <path d="M2.8 4.2h10.4M4.8 8h6.4M6.8 11.8h2.4" />,
    pin: <path d="M9.6 2.6 13.4 6.4 11 7.6 8.9 10.4 9.1 12.4 3.6 6.9 5.6 7.1 8.4 5 9.6 2.6ZM6.2 9.8 2.8 13.2" />,
    archive: (
      <>
        <rect x="2" y="2.6" width="12" height="3" rx="0.8" />
        <path d="M3 5.6v6.6c0 .7.5 1.2 1.2 1.2h7.6c.7 0 1.2-.5 1.2-1.2V5.6M6.3 8.8h3.4" />
      </>
    ),
    download: (
      <>
        <path d="M8 2.4v7.4M5 7.2 8 10.2l3-3M2.8 12.8h10.4" />
      </>
    ),
    chevUp: <path d="m4.5 9.8 3.5-3.6 3.5 3.6" />,
    chevDown: <path d="m4.5 6.2 3.5 3.6 3.5-3.6" />,
    more: (
      <g fill="currentColor" stroke="none">
        <circle cx="3.6" cy="8" r="1.25" />
        <circle cx="8" cy="8" r="1.25" />
        <circle cx="12.4" cy="8" r="1.25" />
      </g>
    ),
    gear: (
      <>
        <circle cx="8" cy="8" r="2.1" />
        <path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3" />
      </>
    ),
    keyboard: (
      <>
        <rect x="1.8" y="4" width="12.4" height="8" rx="1.8" />
        <path d="M4.4 6.6h.01M6.8 6.6h.01M9.2 6.6h.01M11.6 6.6h.01M5.2 9.4h5.6" />
      </>
    ),
    terminal: (
      <>
        <rect x="1.8" y="3" width="12.4" height="10" rx="2" />
        <path d="m4.8 6.2 2.2 1.8-2.2 1.8M8.4 9.8h2.8" />
      </>
    ),
    laptop: (
      <>
        <rect x="2.6" y="3.2" width="10.8" height="7.4" rx="1.4" />
        <path d="M1.4 12.6h13.2" />
      </>
    ),
    folder: (
      <path d="M2 4.2c0-.7.5-1.2 1.2-1.2h3.1l1.4 1.5h5.1c.7 0 1.2.5 1.2 1.2v6.1c0 .7-.5 1.2-1.2 1.2H3.2c-.7 0-1.2-.5-1.2-1.2V4.2Z" />
    ),
    folderOpen: (
      <path d="M2 4.2c0-.7.5-1.2 1.2-1.2h3l1.3 1.4h4.7c.6 0 1.1.5 1.1 1.1v1.1H4.1L2.6 12c-.4 0-.6-.4-.6-.9V4.2Zm1.5 2.4h10.4l-1.3 5.2c-.1.5-.6.9-1.1.9H3.1c-.6 0-1-.5-.8-1.1l1.2-5Z" />
    ),
    branch: (
      <>
        <circle cx="5" cy="4" r="1.5" />
        <circle cx="5" cy="12" r="1.5" />
        <circle cx="11" cy="6" r="1.5" />
        <path d="M5 5.5v5M11 7.5c0 2-1.4 3-3.5 3H5" />
      </>
    ),
    sun: (
      <>
        <circle cx="8" cy="8" r="2.8" />
        <path d="M8 1.6v1.4M8 13v1.4M1.6 8H3M13 8h1.4M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1" />
      </>
    ),
    moon: <path d="M13 9.6A5.4 5.4 0 0 1 6.4 3a5.4 5.4 0 1 0 6.6 6.6Z" />,
    gauge: (
      <>
        <path d="M2.6 11.6a5.6 5.6 0 1 1 10.8 0" />
        <path d="M8 9.6 10.6 6" />
        <circle cx="8" cy="9.8" r="0.9" fill="currentColor" />
      </>
    ),
    auto: (
      <>
        <circle cx="8" cy="8" r="5.6" />
        <path d="M8 2.4v11.2A5.6 5.6 0 0 0 8 2.4Z" fill="currentColor" />
      </>
    ),
  };
  return (
    <svg
      className={`ico${className ? ` ${className}` : ''}`}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}
