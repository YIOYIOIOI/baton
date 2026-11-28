import { useCallback, useEffect, useState } from 'react';
import type { PairQrResult } from './api';
import { toast } from './ui';

export interface DesktopHostState {
  autostart: boolean;
  bindHost: string;
  port: number;
  allowSend: boolean;
  daemonState: 'Stopped' | 'Starting' | 'RunningOwned' | 'RunningAttached' | 'Error';
  daemonSource?: 'desktop' | 'service' | 'external' | 'stopped';
  daemonPid?: number | null;
  taskSchedulerInstalled?: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  tunnelError: string | null;
  quickTunnelSource?: string | null;
  publicUrl?: string | null;
  namedTunnelName?: string | null;
  namedTunnelActive?: boolean;
  effectivePublicUrl?: string | null;
  lanIp: string | null;
  tailscaleIp: string | null;
  batonDir: string;
  appVersion?: string;
  isPortable?: boolean;
  windowMaximized?: boolean;
  updateState?: 'idle' | 'checking' | 'upToDate' | 'available' | 'downloading' | 'ready' | 'installing' | 'error';
  updateVersion?: string | null;
  updateProgress?: number;
  updateError?: string | null;
  updateReleaseUrl?: string | null;
}

interface BatonDesktopBridge {
  isDesktopApp: true;
  invoke: <T = DesktopHostState>(action: string, payload?: Record<string, unknown>) => Promise<T>;
  onState: (listener: (state: DesktopHostState) => void) => () => void;
}

function getBridge(): BatonDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __BATON_DESKTOP__?: BatonDesktopBridge };
  return w.__BATON_DESKTOP__?.isDesktopApp ? w.__BATON_DESKTOP__ : null;
}

export function isDesktopShell(): boolean {
  return getBridge() !== null;
}

export function useDesktopHost() {
  const bridge = getBridge();
  const [state, setState] = useState<DesktopHostState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    bridge.invoke('getState').then((s) => { if (alive) setState(s); }).catch(() => {});
    const off = bridge.onState((next) => { if (alive) setState(next); });
    return () => { alive = false; off(); };
  }, [bridge]);

  const runAction = useCallback(async (action: string, payload?: Record<string, unknown>) => {
    if (!bridge || busy) return null;
    setBusy(true);
    try {
      const next = await bridge.invoke(action, payload);
      if (next && typeof next === 'object') setState(next);
      return next;
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 4000);
      return null;
    } finally {
      setBusy(false);
    }
  }, [bridge, busy]);

  const setAutostart = useCallback((enabled: boolean) => runAction('setAutostart', { enabled }), [runAction]);
  const setNetworkScope = useCallback((bindHost: string) => runAction('setNetworkScope', { bindHost }), [runAction]);
  const setAllowSend = useCallback((enabled: boolean) => runAction('setAllowSend', { enabled }), [runAction]);
  const savePublicUrl = useCallback((publicUrl: string) => runAction('savePublicUrl', { publicUrl }), [runAction]);
  const toggleTunnel = useCallback(() => runAction('toggleTunnel'), [runAction]);
  const startDaemon = useCallback(() => runAction('startDaemon'), [runAction]);
  const stopDaemon = useCallback(() => runAction('stopDaemon'), [runAction]);
  const restartDaemon = useCallback(() => runAction('restartDaemon'), [runAction]);
  const checkUpdate = useCallback(() => runAction('checkUpdate'), [runAction]);
  const installUpdate = useCallback(() => runAction('installUpdate'), [runAction]);

  const mintPairQr = useCallback(async (): Promise<PairQrResult> => {
    if (!bridge) throw new Error('Desktop host unavailable');
    return bridge.invoke<PairQrResult>('mintPairQr');
  }, [bridge]);

  const openDiagnostics = useCallback(() => {
    void bridge?.invoke('openControlCenter', { tab: 2 }).catch(() => {});
  }, [bridge]);

  const openLogs = useCallback(() => {
    void bridge?.invoke('openControlCenter', { tab: 3 }).catch(() => {});
  }, [bridge]);

  const openDataDir = useCallback(() => {
    void bridge?.invoke('openDataDir').catch(() => {});
  }, [bridge]);

  const openFolder = useCallback(async (path: string) => {
    if (!bridge) return;
    await bridge.invoke('openFolder', { path });
  }, [bridge]);

  const windowDrag = useCallback(() => {
    void bridge?.invoke('windowDrag').catch(() => {});
  }, [bridge]);

  const windowMinimize = useCallback(() => {
    void bridge?.invoke('windowMinimize').catch(() => {});
  }, [bridge]);

  const windowToggleMaximize = useCallback(() => {
    void bridge?.invoke('windowToggleMaximize').catch(() => {});
  }, [bridge]);

  const windowClose = useCallback(() => {
    void bridge?.invoke('windowClose').catch(() => {});
  }, [bridge]);

  const windowSystemMenu = useCallback((x: number, y: number) => {
    void bridge?.invoke('windowSystemMenu', { x, y }).catch(() => {});
  }, [bridge]);

  const syncTheme = useCallback((dark: boolean) => {
    void bridge?.invoke('syncTheme', { dark }).catch(() => {});
  }, [bridge]);

  return bridge ? {
    state,
    busy,
    setAutostart,
    setNetworkScope,
    setAllowSend,
    savePublicUrl,
    toggleTunnel,
    startDaemon,
    stopDaemon,
    restartDaemon,
    checkUpdate,
    installUpdate,
    mintPairQr,
    openDiagnostics,
    openLogs,
    openDataDir,
    openFolder,
    windowDrag,
    windowMinimize,
    windowToggleMaximize,
    windowClose,
    windowSystemMenu,
    syncTheme,
  } : null;
}
