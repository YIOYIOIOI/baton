import crypto from 'node:crypto';
import { OWNER, OWNER_ID, isCurrentPrincipal } from '../principals.js';
import { memoryRevocations } from '../revocations.js';
import { memoryDevices } from '../devices.js';
import { removeDeviceSubscriptions } from '../push.js';
import { log } from '../infra/log.js';

const COOKIE = 'baton_session';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // excludes confusing 0O1I
const DEVICE_V2_PREFIX = 'd2.';

/** Determine whether the incoming HTTP request arrived over TLS (directly or via reverse proxy). */
export function isSecureRequest(req) {
  if (req?.socket?.encrypted === true) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

const LOOPBACK_IP = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/i;
const LOOPBACK_HOSTNAME = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i;
const LOOPBACK_HOST_HEADER = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const PROXY_HEADER_NAMES = new Set([
  'forwarded',
  'via',
  'x-real-ip',
  'cdn-loop',
  'true-client-ip',
]);

function isProxyHeader(name) {
  const lower = String(name).toLowerCase();
  return PROXY_HEADER_NAMES.has(lower)
    || lower.startsWith('x-forwarded-')
    || lower.startsWith('cf-');
}

function isLoopbackUrl(raw) {
  try {
    const parsed = new URL(String(raw));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOOPBACK_HOSTNAME.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Determine whether the HTTP request came directly from a local loopback client
 * on the host machine (excluding tunnels, reverse proxies, and LAN/Tailscale peers).
 */
export function isLocalRequest(req) {
  const remote = String(req?.socket?.remoteAddress ?? '').trim();
  if (!LOOPBACK_IP.test(remote)) return false;
  const headers = req?.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && isProxyHeader(name)) return false;
  }
  const host = String(headers.host ?? '').trim();
  if (!LOOPBACK_HOST_HEADER.test(host)) return false;
  if (headers.origin !== undefined && !isLoopbackUrl(headers.origin)) return false;
  if (headers.referer !== undefined && !isLoopbackUrl(headers.referer)) return false;
  return true;
}

/**
 * Deterministic fallback generation when a principal (such as `OWNER` in standalone unit tests)
 * was not explicitly enrolled with a stored `generation` from `baton.db`.
 */
function effectiveGeneration(token, principal) {
  if (principal.generation) return String(principal.generation);
  return crypto.createHmac('sha256', token).update(`baton-default-gen:${principal.id}`).digest('hex').slice(0, 32);
}

/**
 * v0.3 device credential (§10.2): ALWAYS `d2.<deviceId>.<HMAC(token, principalId + generation + deviceId)>`.
 * Shared legacy credentials (`baton-session-v1`, `baton-principal-v1:*`) and `d1.*` are rejected in v0.3.
 */
function deviceMac(token, principalId, deviceId, generation) {
  return crypto.createHmac('sha256', token)
    .update(`baton-device-v2:${principalId}:${generation}:${deviceId}`)
    .digest('base64url');
}

function mintDeviceCredential(token, principal, generation) {
  const deviceId = crypto.randomBytes(12).toString('base64url');
  return {
    deviceId,
    credential: `${DEVICE_V2_PREFIX}${deviceId}.${deviceMac(token, principal.id, deviceId, generation)}`,
  };
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readCookie(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * @param {{ token: string, principals?: object[], now?: () => number, codeTtlMs?: number,
 *   maxFails?: number, globalMaxFails?: number, windowMs?: number,
 *   revocations?: ReturnType<typeof memoryRevocations>,
 *   devices?: ReturnType<typeof memoryDevices>, revokedQueueGrant?: (id: string, generation: string | null) => boolean }} opts
 */
export function createAuth({
  token, principals = [OWNER], now = () => Date.now(), codeTtlMs = 600000,
  maxFails = 10, globalMaxFails = 30, windowMs = 60000,
  revocations = memoryRevocations(), devices = memoryDevices(), revokedQueueGrant = null,
}) {
  if (!token) throw new Error('createAuth 需要 token');

  /** @type {Map<string, { principal: any, generation: string }>} */
  const byId = new Map();
  for (const p of principals) {
    const generation = effectiveGeneration(token, p);
    byId.set(p.id, { principal: p, generation });
  }

  const codes = new Map();
  const fails = new Map();
  let globalFails = [];

  /**
   * Verify v0.3 `d2.<deviceId>.<HMAC>` credentials only (§10.2).
   * Shared legacy credentials and `d1.*` return null -> 401.
   */
  function signedCredential(value) {
    const v = String(value ?? '');
    if (!v.startsWith(DEVICE_V2_PREFIX)) return null;
    const rest = v.slice(DEVICE_V2_PREFIX.length);
    const dot = rest.indexOf('.');
    if (dot <= 0) return null;
    const deviceId = rest.slice(0, dot);
    const mac = rest.slice(dot + 1);
    for (const { principal, generation } of byId.values()) {
      if (timingSafeEqual(mac, deviceMac(token, principal.id, deviceId, generation))) {
        return { principal, deviceId };
      }
    }
    return null;
  }

  function identify(value) {
    const hit = signedCredential(value);
    if (!hit || !isCurrentPrincipal(hit.principal)) return null;
    return revocations.isRevoked(hit.deviceId) ? null : hit;
  }

  function presented(req) {
    const fromCookie = readCookie(req?.headers?.cookie, COOKIE);
    const auth = String(req?.headers?.authorization ?? '');
    return [fromCookie, auth.startsWith('Bearer ') ? auth.slice(7) : null].filter(Boolean);
  }

  const revokeListeners = new Set();
  function currentPrincipal(id) {
    const p = byId.get(id)?.principal;
    return p && isCurrentPrincipal(p) ? p : null;
  }
  const emitRevoke = (ev) => {
    for (const fn of revokeListeners) {
      try { fn(ev); } catch { /* Non-fatal */ }
    }
  };

  function revokePairedDevice(deviceId, principalId) {
    const changed = revocations.revoke(deviceId, principalId) !== false;
    if (changed) emitRevoke({ deviceId, principalId });
    try { removeDeviceSubscriptions(deviceId); }
    catch (err) { log.error('device.revoke_push_cleanup_failed', { deviceId, err }); }
    try { devices.remove(deviceId); }
    catch (err) { log.error('device.revoke_registry_cleanup_failed', { deviceId, err }); }
    return changed;
  }

  return {
    principalIds() {
      return [...byId.keys()].filter(currentPrincipal);
    },

    principalOf(id, queuedGeneration = undefined) {
      const principal = currentPrincipal(id);
      if (!principal && queuedGeneration !== undefined && revokedQueueGrant && !revokedQueueGrant(id, queuedGeneration)) return undefined;
      return principal;
    },

    onRevoke(fn) {
      revokeListeners.add(fn);
      return () => revokeListeners.delete(fn);
    },

    isSessionValid({ deviceId = null, principalId = null } = {}) {
      if (principalId && !currentPrincipal(principalId)) return false;
      if (deviceId) return !revocations.isRevoked(deviceId);
      return true;
    },

    newPairingCode(principalId = OWNER_ID) {
      const t = now();
      for (const [c, entry] of codes) if (t > entry.expiresAt) codes.delete(c);
      if (!currentPrincipal(principalId)) {
        throw new Error(`没有这个身份：${principalId}`);
      }
      const bytes = crypto.randomBytes(12);
      let code = '';
      for (const b of bytes) code += ALPHABET[b % ALPHABET.length];
      codes.set(code, { expiresAt: t + codeTtlMs, principalId });
      return code;
    },

    pendingCodeCount() {
      return codes.size;
    },

    verifyPair(code, { secure = true, userAgent = '' } = {}) {
      const normalized = String(code ?? '').trim().toUpperCase();
      const entry = codes.get(normalized);
      if (entry === undefined) {
        return { ok: false, reason: '配对码无效或已被使用。请在电脑终端重新获取一个。' };
      }
      if (now() > entry.expiresAt) {
        codes.delete(normalized);
        return { ok: false, reason: '配对码已过期（有效期 10 分钟）。请在电脑终端重新获取。' };
      }
      const hit = byId.get(entry.principalId);
      if (!hit || !isCurrentPrincipal(hit.principal)) {
        return {
          ok: false,
          reason: `这个配对码属于已不存在的身份 "${entry.principalId}"。请重新取一个码。`,
        };
      }
      const { deviceId, credential } = mintDeviceCredential(token, hit.principal, hit.generation);
      devices.register({
        deviceId,
        principalId: hit.principal.id,
        generation: hit.principal.generation ?? hit.generation,
        userAgent,
        now: now(),
      });
      codes.delete(normalized);
      const secAttr = secure ? '; Secure' : '';
      const attrs = `${COOKIE}=${credential}; Path=/; HttpOnly${secAttr}; SameSite=Lax; Max-Age=31536000`;
      return { ok: true, setCookie: attrs, bearer: credential, principal: hit.principal, deviceId };
    },

    clearCookie({ secure = true } = {}) {
      const secAttr = secure ? '; Secure' : '';
      return `${COOKIE}=; Path=/; HttpOnly${secAttr}; SameSite=Lax; Max-Age=0`;
    },

    revoke(req) {
      let kind = 'none';
      for (const value of new Set(presented(req))) {
        if (timingSafeEqual(value, token)) continue;
        const hit = signedCredential(value);
        if (!hit) continue;
        if (hit.deviceId && revokePairedDevice(hit.deviceId, hit.principal.id)) {
          kind = 'device';
        }
      }
      return kind;
    },

    listDevices({ principalId = null } = {}) {
      return devices.list({ principalId }).filter((d) => {
        const hit = byId.get(d.principalId);
        const principal = hit?.principal;
        if (!principal || !isCurrentPrincipal(principal)) return false;
        const expectedGen = principal.generation ?? hit.generation;
        return (!d.generation || d.generation === expectedGen) && !revocations.isRevoked(d.id);
      });
    },

    revokeDevice(deviceId, principalId = OWNER_ID) {
      if (!deviceId) return false;
      revokePairedDevice(deviceId, principalId);
      return true;
    },

    authorize(req) {
      const fromCookie = readCookie(req?.headers?.cookie, COOKIE);
      if (fromCookie) {
        const hit = identify(fromCookie);
        if (hit) {
          devices.touch(hit.deviceId, now());
          return { ok: true, principal: hit.principal, deviceId: hit.deviceId };
        }
      }
      const auth = String(req?.headers?.authorization ?? '');
      if (auth.startsWith('Bearer ')) {
        const given = auth.slice(7);
        if (timingSafeEqual(given, token)) {
          const ownerEntry = byId.get(OWNER_ID);
          return { ok: true, principal: ownerEntry?.principal ?? OWNER, deviceId: null };
        }
        const hit = identify(given);
        if (hit) {
          devices.touch(hit.deviceId, now());
          return { ok: true, principal: hit.principal, deviceId: hit.deviceId };
        }
      }
      return {
        ok: false,
        reason: '未配对或旧版凭据已停用。请在电脑终端执行 `baton pair` 获取新配对码，重新配对即可访问。',
      };
    },

    noteFailure(ip) {
      const t = now();
      const cutoff = t - windowMs;
      if (!fails.has(ip) && fails.size >= 10_000) {
        for (const [k, v] of fails) {
          const fresh = v.filter((ts) => ts > cutoff);
          if (fresh.length === 0) fails.delete(k);
          else fails.set(k, fresh);
          if (fails.size < 10_000) break;
        }
        if (fails.size >= 10_000) {
          const oldestKey = fails.keys().next().value;
          if (oldestKey !== undefined) fails.delete(oldestKey);
        }
      }
      const list = fails.get(ip) ?? [];
      list.push(t);
      fails.set(ip, list);
      globalFails.push(t);
    },

    rateLimit(ip) {
      const cutoff = now() - windowMs;
      const retryFrom = (oldest) => Math.max(1, Math.ceil((oldest + windowMs - now()) / 1000));
      globalFails = globalFails.filter((t) => t > cutoff);
      if (globalFails.length >= globalMaxFails) {
        return { ok: false, retryAfterSec: retryFrom(globalFails[0]) };
      }
      const list = (fails.get(ip) ?? []).filter((t) => t > cutoff);
      if (list.length === 0) {
        fails.delete(ip);
        return { ok: true };
      }
      fails.set(ip, list);
      if (list.length < maxFails) return { ok: true };
      return { ok: false, retryAfterSec: retryFrom(list[0]) };
    },

    rateLimitBucketCount() {
      return fails.size;
    },
  };
}
