/**
 * `baton service install|uninstall|status|start|stop|restart` (§12.4).
 *
 * Unified cross-platform background service management:
 * - Windows: User-level Task Scheduler (`BatonDaemon`, no admin required, zero console windows
 *   via `wscript.exe //B //NoLogo scripts/launch-hidden.vbs --wait`, OS-managed `RestartCount=999`),
 *   with automatic fallback to windowless Startup folder `Baton.cmd` (`--scheduler startup`).
 * - macOS: launchd (`~/Library/LaunchAgents/dev.baton.daemon.plist`)
 * - Linux: systemd --user (`~/.config/systemd/user/baton.service`)
 *
 * Health criterion shares `/api/v1/health` + `X-Baton` header across all platforms.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BATON_DIR, loadConfig } from '../config.js';
import { formatHttpUrl } from '../lan.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHD_LABEL = 'dev.baton.daemon';
const WINDOWS_TASK_NAME = 'BatonDaemon';

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function systemdQuote(s) {
  return `"${String(s).replace(/%/g, '%%').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function psSingleQuote(s) {
  return `'${String(s).replaceAll("'", "''")}'`;
}

function assertSafeValue(name, val) {
  const s = String(val ?? '');
  if (!s || /[\r\n\0]/.test(s)) {
    throw new Error(`Invalid ${name}: control characters are not allowed.`);
  }
  return s;
}

function assertSafeHost(host) {
  const s = assertSafeValue('host', host);
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(s)) {
    throw new Error(`Invalid host syntax: ${s}`);
  }
  return s;
}

/** Resolve PowerShell 7 (`pwsh.exe`) on Windows; never fall back to Windows PowerShell 5.1. */
export function resolvePwsh(env = process.env) {
  const candidates = [
    env.ProgramW6432 ? path.join(env.ProgramW6432, 'PowerShell', '7', 'pwsh.exe') : '',
    env.ProgramFiles ? path.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe') : '',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'pwsh';
}

function parseInstallFlags(args) {
  let scheduler = null;
  let port = null;
  let host = null;
  let readOnly = false;
  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--scheduler' && args[i + 1]) {
      scheduler = args[++i];
    } else if (a === '--port' && args[i + 1]) {
      const p = Number(args[++i]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid port: ${p}`);
      port = p;
    } else if (a === '--host' && args[i + 1]) {
      host = assertSafeHost(args[++i]);
    } else if (a === '--read-only') {
      readOnly = true;
    }
  }
  return { scheduler, port, host, readOnly };
}

function buildWindowsLauncherArgs({ wait = true, port = null, host = null, readOnly = false } = {}) {
  const vbs = path.join(ROOT, 'scripts', 'launch-hidden.vbs');
  const parts = ['//B', '//NoLogo', `"${vbs}"`, wait ? '--wait' : '--detach'];
  if (port != null) parts.push('-Port', String(port));
  if (host) parts.push('-HostAddr', host);
  if (readOnly) parts.push('-ReadOnly');
  return parts.join(' ');
}

function queryWindowsTask(exec = execFileSync, env = process.env) {
  try {
    const pwsh = resolvePwsh(env);
    const out = exec(
      pwsh,
      [
        '-NoProfile', '-NonInteractive', '-Command',
        `$t = Get-ScheduledTask -TaskName ${psSingleQuote(WINDOWS_TASK_NAME)} -ErrorAction SilentlyContinue; if ($t) { $t.State.ToString() }`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8' },
    );
    const state = String(out ?? '').trim();
    if (!state) return { installed: false, state: null };
    return { installed: true, state };
  } catch {
    return { installed: false, state: null };
  }
}

function registerWindowsTask({ exec = execFileSync, env = process.env, port = null, host = null, readOnly = false } = {}) {
  const pwsh = resolvePwsh(env);
  const launcherArgs = buildWindowsLauncherArgs({ wait: true, port, host, readOnly });
  const script = [
    `$ErrorActionPreference = 'Stop'`,
    `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${psSingleQuote(launcherArgs)}`,
    `$userId = if ($env:USERDOMAIN) { "$env:USERDOMAIN\\$env:USERNAME" } else { $env:USERNAME }`,
    `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId`,
    `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew`,
    `Register-ScheduledTask -TaskName ${psSingleQuote(WINDOWS_TASK_NAME)} -Action $action -Trigger $trigger -Settings $settings -Description 'Baton AI Session Daemon (windowless supervisor)' -Force | Out-Null`,
  ].join('; ');
  exec(pwsh, ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function stopWindowsProcesses({ exec = execFileSync, env = process.env, batonDir = BATON_DIR, taskInstalled = false } = {}) {
  const pwsh = resolvePwsh(env);
  const supervision = path.join(ROOT, 'scripts', 'windows-supervision.ps1');
  const startScript = path.join(ROOT, 'scripts', 'start-daemon.ps1');
  const nodeEntry = path.join(ROOT, 'src', 'cli.js');
  const script = [
    `. ${psSingleQuote(supervision)}`,
    ...(taskInstalled ? [`try { Stop-ScheduledTask -TaskName ${psSingleQuote(WINDOWS_TASK_NAME)} -ErrorAction SilentlyContinue } catch {}`] : []),
    `$w = Get-BatonOwnedProcess ${psSingleQuote(path.join(batonDir, 'daemon-wrapper.json'))} ${psSingleQuote(startScript)} -Wrapper`,
    `if ($w) { try { $w.Process.Kill($true) } catch {}; $w.Process.Dispose() }`,
    `$n = Get-BatonOwnedProcess ${psSingleQuote(path.join(batonDir, 'daemon-process.json'))} ${psSingleQuote(nodeEntry)}`,
    `if ($n) { try { $n.Process.Kill($true) } catch {}; $n.Process.Dispose() }`,
  ].join('; ');
  try {
    exec(pwsh, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    // best-effort stop
  }
}

function removeLegacyWindowsShortcuts(startupDir) {
  const removed = [];
  for (const name of ['Baton Daemon.lnk', 'Baton Watchdog.lnk']) {
    const file = path.join(startupDir, name);
    if (fs.existsSync(file)) {
      try {
        fs.rmSync(file, { force: true });
        removed.push(name);
      } catch {
        // ignore
      }
    }
  }
  return removed;
}

/**
 * Shared health probe used by `baton service status` and `scripts/start-daemon.ps1 -Check` (§12.4).
 * @param {{ host?: string, port?: number, fetchImpl?: typeof fetch }} [opts]
 */
export async function checkServiceHealth({ host = '127.0.0.1', port = 3002, fetchImpl = fetch } = {}) {
  const connectHost = host === '0.0.0.0' || host === '::' || !host ? '127.0.0.1' : host;
  const url = `${formatHttpUrl(connectHost, port)}/api/v1/health`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
    const isBaton = res.headers.get('x-baton') === '1';
    return { healthy: isBaton, status: res.status, url };
  } catch (err) {
    return { healthy: false, status: null, url, error: err instanceof Error ? err.message : String(err) };
  }
}

export function servicePaths({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'darwin') {
    return {
      kind: 'launchd',
      unitPath: path.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
    };
  }
  if (platform === 'linux') {
    return {
      kind: 'systemd',
      unitPath: path.join(home, '.config', 'systemd', 'user', 'baton.service'),
    };
  }
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const startupDir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  return {
    kind: 'windows-task',
    startupDir,
    unitPath: path.join(startupDir, 'Baton.cmd'),
    legacyDaemonLnk: path.join(startupDir, 'Baton Daemon.lnk'),
    legacyWatchdogLnk: path.join(startupDir, 'Baton Watchdog.lnk'),
  };
}

async function waitForHealth({ host, port, fetchImpl, timeoutMs = 8000 }) {
  const deadline = Date.now() + timeoutMs;
  let last = await checkServiceHealth({ host, port, fetchImpl });
  while (!last.healthy && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 350));
    last = await checkServiceHealth({ host, port, fetchImpl });
  }
  return last;
}

/**
 * Execute `baton service install|uninstall|status|start|stop|restart`.
 * @param {string[]} args
 * @param {{ batonDir?: string, platform?: NodeJS.Platform, home?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean, fetchImpl?: typeof fetch, exec?: typeof execFileSync, manageOsService?: boolean }} [opts]
 */
export async function runServiceCommand(args = [], {
  batonDir = BATON_DIR,
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  dryRun = false,
  fetchImpl = fetch,
  exec = execFileSync,
  manageOsService = home === os.homedir() && platform === process.platform,
} = {}) {
  const sub = args[0] ?? 'status';
  let flags;
  try {
    flags = parseInstallFlags(args);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      fix: '用法：baton service install [--scheduler task|startup] [--port N] [--host ADDR] [--read-only]',
    };
  }
  const paths = servicePaths({ platform, home, env });
  const cfg = loadConfig({ dir: batonDir });
  const hasCustomExec = exec !== execFileSync;

  if (sub === 'status') {
    const probe = await checkServiceHealth({ host: cfg.host, port: cfg.port, fetchImpl });
    if (platform === 'win32') {
      const checkTask = flags.scheduler === 'task' || manageOsService || hasCustomExec;
      const task = checkTask ? queryWindowsTask(exec, env) : { installed: false, state: null };
      const startupCmd = fs.existsSync(paths.unitPath);
      const legacyShortcuts = [paths.legacyDaemonLnk, paths.legacyWatchdogLnk].filter((p) => p && fs.existsSync(p));
      const installed = task.installed || startupCmd || legacyShortcuts.length > 0;
      const kind = task.installed
        ? 'windows-task'
        : startupCmd
          ? 'windows-startup'
          : legacyShortcuts.length > 0
            ? 'windows-legacy-lnk'
            : 'windows-task';
      const unitPath = task.installed
        ? `TaskScheduler:${WINDOWS_TASK_NAME}`
        : startupCmd
          ? paths.unitPath
          : legacyShortcuts[0] ?? `TaskScheduler:${WINDOWS_TASK_NAME}`;
      return {
        ok: true,
        action: 'status',
        platform,
        kind,
        installed,
        ...(task.state ? { taskState: task.state } : {}),
        ...(legacyShortcuts.length ? { legacyShortcuts } : {}),
        unitPath,
        healthy: probe.healthy,
        httpStatus: probe.status,
        url: probe.url,
      };
    }
    const installed = fs.existsSync(paths.unitPath);
    return {
      ok: true,
      action: 'status',
      platform,
      kind: paths.kind,
      installed,
      unitPath: paths.unitPath,
      healthy: probe.healthy,
      httpStatus: probe.status,
      url: probe.url,
    };
  }

  if (sub === 'install') {
    if (platform === 'win32') {
      const wantStartup = flags.scheduler === 'startup';
      const wantTask = !wantStartup;
      if (dryRun) {
        return {
          ok: true,
          action: 'install',
          dryRun: true,
          kind: wantTask ? 'windows-task' : 'windows-startup',
          unitPath: wantTask ? `TaskScheduler:${WINDOWS_TASK_NAME}` : paths.unitPath,
          windowless: true,
        };
      }
      if (wantTask && (manageOsService || hasCustomExec || flags.scheduler === 'task')) {
        try {
          registerWindowsTask({ exec, env, port: flags.port, host: flags.host, readOnly: flags.readOnly });
          try { fs.rmSync(paths.unitPath, { force: true }); } catch { /* ignore */ }
          const removedLegacy = removeLegacyWindowsShortcuts(paths.startupDir);
          return {
            ok: true,
            action: 'install',
            kind: 'windows-task',
            unitPath: `TaskScheduler:${WINDOWS_TASK_NAME}`,
            windowless: true,
            ...(removedLegacy.length ? { removedLegacy } : {}),
          };
        } catch (err) {
          if (flags.scheduler === 'task') {
            return {
              ok: false,
              error: `注册计划任务失败：${err instanceof Error ? err.message : String(err)}`,
              fix: '请改用 `baton service install --scheduler startup` 安装无窗口启动文件夹项。',
            };
          }
          // Fall through cleanly to windowless Startup folder launcher
        }
      }
      fs.mkdirSync(paths.startupDir, { recursive: true });
      const launcherArgs = buildWindowsLauncherArgs({
        wait: false,
        port: flags.port,
        host: flags.host,
        readOnly: flags.readOnly,
      });
      const cmd = `@echo off\r\nstart "" /b wscript.exe ${launcherArgs}\r\n`;
      fs.writeFileSync(paths.unitPath, cmd, 'utf8');
      const removedLegacy = removeLegacyWindowsShortcuts(paths.startupDir);
      return {
        ok: true,
        action: 'install',
        kind: 'windows-startup',
        unitPath: paths.unitPath,
        windowless: true,
        ...(removedLegacy.length ? { removedLegacy } : {}),
      };
    }

    if (dryRun) {
      return { ok: true, action: 'install', dryRun: true, kind: paths.kind, unitPath: paths.unitPath };
    }
    if (platform === 'darwin') {
      const resolvedDataDir = path.resolve(batonDir);
      const logDir = path.posix.join(resolvedDataDir, 'logs');
      fs.mkdirSync(path.dirname(paths.unitPath), { recursive: true });
      const cliEntry = path.join(ROOT, 'src', 'cli.js');
      const plist = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '  <key>Label</key>',
        `  <string>${LAUNCHD_LABEL}</string>`,
        '  <key>ProgramArguments</key>',
        '  <array>',
        `    <string>${xmlEscape(process.execPath)}</string>`,
        `    <string>${xmlEscape(cliEntry)}</string>`,
        '    <string>start</string>',
        '  </array>',
        '  <key>WorkingDirectory</key>',
        `  <string>${xmlEscape(ROOT)}</string>`,
        '  <key>EnvironmentVariables</key>',
        '  <dict>',
        '    <key>BATON_DIR</key>',
        `    <string>${xmlEscape(resolvedDataDir)}</string>`,
        '  </dict>',
        '  <key>RunAtLoad</key>',
        '  <true/>',
        '  <key>KeepAlive</key>',
        '  <true/>',
        '  <key>StandardOutPath</key>',
        `  <string>${xmlEscape(path.posix.join(logDir, 'baton.out.log'))}</string>`,
        '  <key>StandardErrorPath</key>',
        `  <string>${xmlEscape(path.posix.join(logDir, 'baton.err.log'))}</string>`,
        '</dict>',
        '</plist>',
        '',
      ].join('\n');
      fs.writeFileSync(paths.unitPath, plist, 'utf8');
      if (manageOsService) {
        try { exec('launchctl', ['load', '-w', paths.unitPath], { stdio: 'ignore' }); } catch { /* caller may load manually */ }
      }
      return { ok: true, action: 'install', kind: 'launchd', unitPath: paths.unitPath };
    }
    const resolvedDataDir = path.resolve(batonDir);
    const cliEntry = path.join(ROOT, 'src', 'cli.js');
    fs.mkdirSync(path.dirname(paths.unitPath), { recursive: true });
    const execStart = [process.execPath, cliEntry, 'start']
      .map((arg) => systemdQuote(arg.replaceAll('$', () => '$$')))
      .join(' ');
    const unit = [
      '[Unit]',
      'Description=Baton AI Session Daemon',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${ROOT.replaceAll('%', '%%')}`,
      `Environment=${systemdQuote(`BATON_DIR=${resolvedDataDir}`)}`,
      `ExecStart=${execStart}`,
      'Restart=on-failure',
      'RestartSec=3',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    fs.writeFileSync(paths.unitPath, unit, 'utf8');
    if (manageOsService) {
      try {
        exec('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
        exec('systemctl', ['--user', 'enable', '--now', 'baton.service'], { stdio: 'ignore' });
      } catch { /* systemd user session may not be active */ }
    }
    return { ok: true, action: 'install', kind: 'systemd', unitPath: paths.unitPath };
  }

  if (sub === 'uninstall') {
    if (dryRun) {
      return { ok: true, action: 'uninstall', dryRun: true, kind: paths.kind, unitPath: paths.unitPath };
    }
    if (platform === 'win32') {
      if (manageOsService || hasCustomExec || flags.scheduler === 'task') {
        const pwsh = resolvePwsh(env);
        try {
          exec(
            pwsh,
            ['-NoProfile', '-NonInteractive', '-Command', `Unregister-ScheduledTask -TaskName ${psSingleQuote(WINDOWS_TASK_NAME)} -Confirm:$false -ErrorAction SilentlyContinue`],
            { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
          );
        } catch { /* not installed */ }
      }
      try { fs.rmSync(paths.unitPath, { force: true }); } catch { /* ignore */ }
      const removedLegacy = removeLegacyWindowsShortcuts(paths.startupDir);
      return {
        ok: true,
        action: 'uninstall',
        kind: flags.scheduler === 'startup' ? 'windows-startup' : 'windows-task',
        unitPath: flags.scheduler === 'startup' ? paths.unitPath : `TaskScheduler:${WINDOWS_TASK_NAME}`,
        ...(removedLegacy.length ? { removedLegacy } : {}),
      };
    }
    if (manageOsService) {
      if (platform === 'darwin') {
        try { exec('launchctl', ['unload', paths.unitPath], { stdio: 'ignore' }); } catch { /* not loaded */ }
      } else if (platform === 'linux') {
        try { exec('systemctl', ['--user', 'disable', '--now', 'baton.service'], { stdio: 'ignore' }); } catch { /* not loaded */ }
      }
    }
    try { fs.rmSync(paths.unitPath, { force: true }); } catch { /* ignore */ }
    return { ok: true, action: 'uninstall', kind: paths.kind, unitPath: paths.unitPath };
  }

  if (sub === 'start' || sub === 'stop' || sub === 'restart') {
    if (dryRun) {
      return { ok: true, action: sub, dryRun: true, platform, kind: paths.kind };
    }
    if (platform === 'win32') {
      const pwsh = resolvePwsh(env);
      const task = (manageOsService || hasCustomExec) ? queryWindowsTask(exec, env) : { installed: false, state: null };
      if (sub === 'stop' || sub === 'restart') {
        stopWindowsProcesses({ exec, env, batonDir, taskInstalled: task.installed });
        if (sub === 'stop') {
          const probe = await checkServiceHealth({ host: cfg.host, port: cfg.port, fetchImpl });
          return { ok: true, action: 'stop', platform, kind: task.installed ? 'windows-task' : 'windows-startup', healthy: probe.healthy };
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (task.installed) {
        exec(pwsh, ['-NoProfile', '-NonInteractive', '-Command', `Start-ScheduledTask -TaskName ${psSingleQuote(WINDOWS_TASK_NAME)}`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        const vbs = path.join(ROOT, 'scripts', 'launch-hidden.vbs');
        exec('wscript.exe', ['//B', '//NoLogo', vbs, '--detach'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      }
      const probe = await waitForHealth({ host: cfg.host, port: cfg.port, fetchImpl });
      return {
        ok: probe.healthy,
        action: sub,
        platform,
        kind: task.installed ? 'windows-task' : 'windows-startup',
        healthy: probe.healthy,
        httpStatus: probe.status,
        url: probe.url,
      };
    }
    if (platform === 'darwin') {
      if (sub === 'stop' || sub === 'restart') {
        try { exec('launchctl', ['stop', LAUNCHD_LABEL], { stdio: 'ignore' }); } catch { /* ignore */ }
      }
      if (sub === 'start' || sub === 'restart') {
        exec('launchctl', ['start', LAUNCHD_LABEL], { stdio: 'ignore' });
      }
      const probe = sub === 'stop'
        ? await checkServiceHealth({ host: cfg.host, port: cfg.port, fetchImpl })
        : await waitForHealth({ host: cfg.host, port: cfg.port, fetchImpl });
      return { ok: sub === 'stop' ? true : probe.healthy, action: sub, platform, kind: 'launchd', healthy: probe.healthy, url: probe.url };
    }
    const sysAction = sub;
    exec('systemctl', ['--user', sysAction, 'baton.service'], { stdio: 'ignore' });
    const probe = sub === 'stop'
      ? await checkServiceHealth({ host: cfg.host, port: cfg.port, fetchImpl })
      : await waitForHealth({ host: cfg.host, port: cfg.port, fetchImpl });
    return { ok: sub === 'stop' ? true : probe.healthy, action: sub, platform, kind: 'systemd', healthy: probe.healthy, url: probe.url };
  }

  return {
    ok: false,
    error: `未知的 service 子命令：${sub}`,
    fix: '用法：baton service install|uninstall|status|start|stop|restart [--scheduler task|startup]',
  };
}
