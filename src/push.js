import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { BATON_DIR } from './config.js';
import { isCurrentPrincipal } from './principals.js';
import { getStoreRepos } from './infra/store/repos.js';

const MAX_SUBSCRIPTIONS = 32;
const deviceValid = (deviceId) => !getStoreRepos(BATON_DIR).devices.isRevoked(deviceId);

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function isDisallowedIp(rawHost) {
  const host = String(rawHost ?? '').replace(/^\[|\]$/g, '');
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127 || a === 0
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || a >= 224;
  }
  if (ipVer === 6) {
    const low = host.toLowerCase();
    if (low === '::1' || low === '::' || /^f[cd]/.test(low)
      || /^fe[89ab]/.test(low) || low.startsWith('::ffff:')) {
      return true;
    }
  }
  return false;
}

export async function resolvePublicTarget(endpoint, lookup = dns.promises.lookup) {
  const url = new URL(endpoint);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ipVer = net.isIP(host);
  if (ipVer) {
    if (isDisallowedIp(host)) throw new Error('推送 endpoint 解析到本机或私有 IP');
    return { url, host, address: host, family: ipVer };
  }
  if (!lookup) {
    return { url, host, address: null, family: 0 };
  }
  const addrs = await lookup(host, { all: true });
  if (!Array.isArray(addrs) || addrs.length === 0) {
    throw new Error('推送 endpoint 无法解析主机名');
  }
  for (const a of addrs) {
    if (isDisallowedIp(a?.address)) {
      throw new Error('推送 endpoint 解析到本机或私有 IP');
    }
  }
  const picked = addrs[0];
  const family = picked.family || net.isIP(picked.address) || 4;
  return { url, host, address: picked.address, family };
}

function sendPinnedPush({ url, target, headers, signal, requestImpl = https.request }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const reqOpts = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers,
      signal,
      ...(target.address
        ? {
          lookup(_hostname, opts, cb) {
            if (typeof opts === 'function') {
              opts(null, target.address, target.family);
              return;
            }
            if (opts?.all) cb(null, [{ address: target.address, family: target.family }]);
            else cb(null, target.address, target.family);
          },
        }
        : {}),
    };
    const req = requestImpl(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      res.destroy();
      done(null, { status, ok: status >= 200 && status < 300 });
    });
    req.on('error', (err) => done(err));
    req.end();
  });
}

export function ensureKeys({ dir = BATON_DIR } = {}) {
  const keys = getStoreRepos(dir).push.ensureKeys();
  return {
    ...keys,
    subscriptions: getStoreRepos(dir).push.listSubscriptions(),
  };
}

export function publicKey({ dir = BATON_DIR } = {}) {
  return ensureKeys({ dir }).publicKey;
}

function vapidJwt(endpoint, privateKeyPem, { now = Date.now(), subject = 'mailto:Baton@localhost' } = {}) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({
    aud,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  }));
  const data = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(data), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${data}.${b64url(sig)}`;
}

export { vapidJwt };

const ownerOf = (s) => s?.principalId ?? 'owner';

export function validatePushEndpoint(raw) {
  if (!raw || typeof raw !== 'string') throw new Error('订阅缺少 endpoint');
  if (Buffer.byteLength(raw) > 4096) throw new Error('订阅 endpoint 超过 4096 字节。');
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('推送 endpoint 不是合法 URL');
  }
  if (u.protocol !== 'https:') throw new Error('推送 endpoint 必须使用 https://');
  if (u.username || u.password) throw new Error('推送 endpoint 不允许携带账号密码');

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host.includes('%') || host === 'localhost'
    || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('推送 endpoint 不能指向本机或内网域名');
  }
  if (isDisallowedIp(host)) {
    throw new Error('推送 endpoint 不能指向本机或私有 IP');
  }
  return u;
}

export function listSubscriptions({ dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).push.listSubscriptions();
}

export function subscribe(sub, principalId, deviceId, generation = null, valid = deviceValid) {
  validatePushEndpoint(sub?.endpoint);
  const repos = getStoreRepos(BATON_DIR);
  repos.push.ensureKeys();
  return repos.push.subscribe({
    endpoint: sub.endpoint,
    principalId,
    deviceId,
    generation,
    maxSubscriptions: MAX_SUBSCRIPTIONS,
    isValidDevice: valid,
  });
}

export function removeDeviceSubscriptions(deviceId, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).push.removeByDevice(deviceId);
}

export function unsubscribe(endpoint, principalId = null, deviceId = null, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).push.unsubscribe(endpoint, principalId, deviceId);
}

export async function notify({
  principalId = 'owner', generation = null, principal = null, fetchImpl = fetch,
  lookup = fetchImpl === fetch ? dns.promises.lookup : null,
  requestImpl = https.request,
  now = Date.now(), ttl = 600, timeoutMs = 10_000,
} = {}) {
  const repos = getStoreRepos(BATON_DIR);
  const subs = repos.push.listSubscriptions()
    .filter((s) => s.deviceId && ownerOf(s) === principalId && (s.generation ?? null) === generation)
    .slice(0, MAX_SUBSCRIPTIONS);
  if (!subs.length) return { sent: 0, dropped: 0 };

  const keys = repos.push.ensureKeys();
  const stop = new AbortController();
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => { stop.abort(); resolve(null); }, timeoutMs);
  });
  const dead = [];
  let sent = 0;

  async function deliver(s) {
    validatePushEndpoint(s.endpoint);
    if (!isCurrentPrincipal(principal) || !deviceValid(s.deviceId)) return null;
    const target = await resolvePublicTarget(s.endpoint, lookup);
    if (stop.signal.aborted || !isCurrentPrincipal(principal) || !deviceValid(s.deviceId)
      || !listSubscriptions().some((current) => current.bindingId === s.bindingId && current.deviceId === s.deviceId && current.endpoint === s.endpoint)) return null;
    const headers = {
      TTL: String(ttl),
      Authorization: `vapid t=${vapidJwt(s.endpoint, keys.privateKeyPem, { now })}, k=${keys.publicKey}`,
      'Content-Length': '0',
    };
    if (fetchImpl === fetch) return sendPinnedPush({ url: target.url, target, headers, signal: stop.signal, requestImpl });
    const res = await fetchImpl(s.endpoint, { method: 'POST', redirect: 'error', signal: stop.signal, headers });
    res?.body?.cancel?.().catch(() => {});
    return res;
  }

  try {
    for (const s of subs) {
      if (stop.signal.aborted) break;
      try {
        const res = await Promise.race([deliver(s), expired]);
        if (res?.status === 404 || res?.status === 410) dead.push(s.bindingId);
        else if (res?.ok || res?.status === 201) sent++;
      } catch { /* Network and DNS failures leave the subscription intact. */ }
    }
  } finally { clearTimeout(timer); }
  const dropped = dead.length ? repos.push.removeByBindingIds(dead) : 0;
  return { sent, dropped };
}

export function setLatest(principalId, latest, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).push.setLatest(principalId, latest);
}

export function getLatest(principalId, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).push.getLatest(principalId);
}
