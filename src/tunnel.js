import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BATON_DIR } from './config.js';
import { pidAlive } from './runtime/live.js';

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;
const EXACT_URL_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?$/i;

export function tunnelStateFile(dir = BATON_DIR) {
  return path.join(dir, 'tunnel-state.json');
}

/**
 * Write shared Quick Tunnel runtime metadata (`~/.baton/tunnel-state.json`) so source CLI and
 * Baton Desktop exe share the same active Cloudflare tunnel visibility.
 */
export function writeTunnelState({ dir = BATON_DIR, url, pid, targetUrl = null, source = 'cli' }) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = tunnelStateFile(dir);
    const tmp = `${file}.${process.pid}.tmp`;
    const body = JSON.stringify({
      mode: 'quick',
      url: String(url),
      pid: Number(pid) || null,
      targetUrl: targetUrl ? String(targetUrl) : null,
      source,
      startedAt: new Date().toISOString(),
    }, null, 2);
    fs.writeFileSync(tmp, `${body}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // Non-fatal
  }
}

export function clearTunnelState({ dir = BATON_DIR, pid = null } = {}) {
  try {
    const file = tunnelStateFile(dir);
    if (!fs.existsSync(file)) return;
    if (pid != null) {
      const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cur?.pid && Number(cur.pid) !== Number(pid)) return;
    }
    fs.rmSync(file, { force: true });
  } catch {
    // Non-fatal
  }
}

/**
 * Read active Quick Tunnel state if present and its owner process is still alive.
 * @param {{ dir?: string, alive?: (pid: unknown) => boolean }} [opts]
 * @returns {{ mode: string, url: string, pid: number | null, targetUrl: string | null, source: string | null, startedAt: string | null } | null}
 */
export function readActiveTunnelState({ dir = BATON_DIR, alive = pidAlive } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(tunnelStateFile(dir), 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.url !== 'string' || !EXACT_URL_RE.test(raw.url.trim())) return null;
    if (raw.pid != null && !alive(raw.pid)) return null;
    return {
      mode: String(raw.mode ?? 'quick'),
      url: raw.url.trim().replace(/\/+$/, ''),
      pid: Number.isInteger(raw.pid) ? raw.pid : null,
      targetUrl: typeof raw.targetUrl === 'string' ? raw.targetUrl : null,
      source: typeof raw.source === 'string' ? raw.source : null,
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
    };
  } catch {
    return null;
  }
}

/** Extract the assigned Cloudflare Quick Tunnel URL from cloudflared output. */
export function parseTunnelUrl(text) {
  const m = URL_RE.exec(String(text ?? ''));
  return m ? m[0] : null;
}

function installHint(platform = process.platform) {
  if (platform === 'win32') return 'Install cloudflared: winget install --id Cloudflare.cloudflared';
  if (platform === 'darwin') return 'Install cloudflared: brew install cloudflared';
  return 'Install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';
}

/**
 * Start a temporary Cloudflare Quick Tunnel (`trycloudflare.com`) pointing at a local HTTP target.
 * Resolves with `{ url, pid, stop }` once the tunnel URL is published on stderr/stdout.
 * @param {{ targetUrl: string, spawnFn?: typeof spawn, timeoutMs?: number }} opts
 * @returns {Promise<{ url: string, pid: number | null, stop: () => void }>}
 */
export function startQuickTunnel({ targetUrl, spawnFn = spawn, timeoutMs = 30_000 }) {
  return new Promise((resolve, reject) => {
    const args = ['tunnel', '--url', targetUrl, '--no-autoupdate'];
    const child = spawnFn('cloudflared', args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    let buf = '';
    const stop = () => {
      try {
        child.kill?.('SIGTERM');
      } catch {
        // already exited
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stop();
      reject(new Error('cloudflared Quick Tunnel timed out waiting for a public URL. Check outbound internet access and try again.'));
    }, timeoutMs);
    timer.unref?.();

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      reject(err);
    };

    const onChunk = (chunk) => {
      if (settled) return;
      buf += String(chunk);
      if (buf.length > 32_768) buf = buf.slice(-16_384);
      const url = parseTunnelUrl(buf);
      if (url) {
        settled = true;
        clearTimeout(timer);
        resolve({ url, pid: child.pid ?? null, stop });
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('error', (err) => {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') {
        finishErr(new Error(`cloudflared binary not found in PATH. ${installHint()}`));
      } else {
        finishErr(new Error(`Failed to launch cloudflared: ${err?.message || err}`));
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        finishErr(new Error(`cloudflared exited unexpectedly (code ${code ?? 'unknown'}) before publishing a tunnel URL.`));
      }
    });
  });
}
