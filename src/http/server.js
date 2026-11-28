import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import { finished } from 'node:stream';
import { errorBody } from './errors.js';
import { log } from '../infra/log.js';
import { postAsk } from './handlers/ask.js';
import { ASK_HEADER } from '../ask/protocol.js';
import { cancelAsk, resolveAskToken } from '../ask/store.js';
import { buildRoutes } from './routes.js';
import { isLocalRequest, isSecureRequest } from './auth.js';
import { appendAuditEvent } from '../audit.js';
import { scopeRepo } from '../scope.js';
import { cacheOf, isMobileUA, mimeOf, MISSING_UI_HTML, pickWebRoot, resolveStatic, webRootLabel } from './static.js';
import { MAX_BYTES } from '../upload.js';
import { hasCapability, isOwnerPrincipal } from '../security/capabilities.js';
import { validateBody } from '../protocol/schema.js';

const MAX_UPLOAD = MAX_BYTES + 1024 * 1024;
const ORIGIN_MARK = { 'X-Baton': '1' };
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', ...ORIGIN_MARK, ...SEC_HEADERS, ...headers,
  });
  res.end(JSON.stringify(body));
}

class BodyTooLarge extends Error {}
class BodyBudgetBusy extends Error {}
class BodyTimedOut extends Error {}

function bodyCapacity(req, limit) {
  const declared = req.headers['content-length'];
  const capacity = declared === undefined ? (req.headers['transfer-encoding'] ? limit : 0) : Number(declared);
  if (!Number.isSafeInteger(capacity) || capacity < 0 || capacity > limit) throw new BodyTooLarge();
  return capacity;
}

function receivePairBody(req, capacity, timeoutMs) {
  const bytes = Buffer.allocUnsafe(capacity);
  return new Promise((resolve, reject) => {
    let length = 0;
    const timer = setTimeout(() => finish(new BodyTimedOut()), timeoutMs);
    timer.unref();
    const unwatch = finished(req, { readable: true, writable: false }, finish);
    function append(chunk) {
      if (chunk.length > capacity - length) { finish(new BodyTooLarge()); return; }
      chunk.copy(bytes, length);
      length += chunk.length;
    }
    function finish(err) {
      clearTimeout(timer);
      unwatch();
      req.off('data', append);
      if (err) {
        req.pause();
        req.once('error', () => {});
        reject(err);
      } else {
        resolve(bytes.subarray(0, length));
      }
    }
    req.on('data', append);
  });
}

function bodyReader(budget) {
  let reserved = 0;
  return async function readBody(req, limit, consume) {
    const capacity = bodyCapacity(req, limit);
    if (capacity > budget - reserved) throw new BodyBudgetBusy();
    reserved += capacity;
    try {
      const bytes = Buffer.allocUnsafe(capacity);
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if (chunk.length > capacity - length) throw new BodyTooLarge();
        chunk.copy(bytes, length);
        length += chunk.length;
      }
      return await consume(bytes.subarray(0, length));
    } finally {
      reserved -= capacity;
    }
  };
}

const MAX_JSON = 2 * 1024 * 1024;
const MAX_PAIR_BODY = 1024;

function parseBodyJson(bytes) {
  let v;
  try {
    v = JSON.parse(bytes.toString('utf8') || '{}');
  } catch {
    return {};
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

/**
 * Dev CORS headers (§9.1: supports GET, POST, PATCH, DELETE, OPTIONS; never `*`, never credentials).
 */
function corsHeaders(config, req) {
  const allow = config.devCorsOrigin;
  if (!allow || allow === '*') return null;
  const origin = req.headers.origin;
  if (!origin || origin !== allow) return null;
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, last-event-id',
    'Access-Control-Expose-Headers': 'X-Baton, X-Request-Id',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

/**
 * Cross-origin write protection (§9.1: covers POST, PATCH, DELETE, PUT).
 */
function isCrossOriginWrite(req, pathname, config) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  if (pathname === '/api/v1/ask') return false;
  if (req.headers.authorization && pathname !== '/api/v1/pair' && pathname !== '/api/v1/unpair') return false;
  if (config.devCorsOrigin && config.devCorsOrigin !== '*'
    && req.headers.origin === config.devCorsOrigin && !req.headers.cookie) {
    return false;
  }

  const sfs = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return true;

  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin === 'null') return true;
    try {
      const u = new URL(origin);
      const host = String(req.headers.host ?? '').toLowerCase();
      if (!host || u.host.toLowerCase() !== host) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function createServer({ repo, auth, config, terminalLauncher = null, folderLauncher = null, maxBodyBytesInFlight = 64 * 1024 * 1024,
  maxPairBodiesInFlight = 8, pairBodyTimeoutMs = 10_000 }) {
  const routes = buildRoutes({ auth, terminalLauncher, folderLauncher });
  const readBody = bodyReader(maxBodyBytesInFlight);
  let pendingPairBodies = 0;

  async function readPairBody(req) {
    const capacity = bodyCapacity(req, MAX_PAIR_BODY);
    if (pendingPairBodies >= maxPairBodiesInFlight) throw new BodyBudgetBusy();
    pendingPairBodies += 1;
    try {
      return parseBodyJson(await receivePairBody(req, capacity, pairBodyTimeoutMs));
    } finally {
      pendingPairBodies -= 1;
    }
  }

  const readJson = (req) => readBody(req, MAX_JSON, parseBodyJson);
  const unauthorized = (reason) => errorBody('unauthorized', reason,
    '在跑着 Baton 的电脑上执行 baton pair 取得配对码，在页面顶部的输入框里录入即可。');

  function accessContext(authorized) {
    const principal = authorized.principal;
    return {
      principal,
      deviceId: authorized.deviceId ?? null,
      repo: scopeRepo(repo, principal),
      config: { ...config, allowSend: config.allowSend === true && (principal.allowSend ?? true) },
    };
  }

  function checkRouteAuthorization(route, req, context) {
    const owner = isOwnerPrincipal(context.principal);
    const local = isLocalRequest(req);
    if (route.auth === 'owner' && !owner) {
      return { status: 403, body: errorBody('owner_only') };
    }
    if (route.auth === 'local-owner') {
      if (!owner) return { status: 403, body: errorBody('owner_only') };
      if (!local) return { status: 403, body: errorBody('local_only') };
    }
    if (route.capability && !hasCapability(context.principal, context.config, route.capability, { isLocal: local })) {
      if (!owner && route.capability.startsWith('owner.')) {
        return { status: 403, body: errorBody('owner_only') };
      }
      if (route.capability === 'owner.terminal' && !local) {
        return { status: 403, body: errorBody('local_only') };
      }
      return { status: 403, body: errorBody('send_disabled') };
    }
    return null;
  }

  async function handle(req, res, reqId) {
    res.setHeader('X-Request-Id', reqId);
    let parsed;
    let pathname;
    try {
      parsed = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      send(res, 400, errorBody('bad_path', '请求地址里有解不开的字符。', '检查链接是不是被截断、或者被手动改坏了。'));
      return;
    }
    const ip = req.socket.remoteAddress ?? 'unknown';

    const cors = corsHeaders(config, req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...ORIGIN_MARK, ...cors });
      res.end();
      return;
    }
    if (cors) for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);

    // Static assets (unauthenticated; serves inline build instructions when both dists are absent, ADR-11)
    if ((req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/')) {
      const webRoot = pickWebRoot({ mobile: isMobileUA(req.headers['user-agent']) });
      if (webRoot.kind === 'missing') {
        res.writeHead(503, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          ...ORIGIN_MARK,
          ...SEC_HEADERS,
        });
        res.end(req.method === 'HEAD' ? undefined : MISSING_UI_HTML);
        return;
      }
      const file = resolveStatic(webRoot.dir, pathname, { spa: webRoot.kind === 'spa' });
      if (file) {
        try {
          const buf = fs.readFileSync(file);
          res.writeHead(200, {
            'Content-Type': mimeOf(file),
            'Cache-Control': cacheOf(file),
            ...ORIGIN_MARK,
            ...SEC_HEADERS,
          });
          res.end(req.method === 'HEAD' ? undefined : buf);
        } catch {
          send(res, 500, errorBody('asset_missing', '静态资源读不到。',
            `确认 ${webRootLabel(webRoot.kind)} 下的文件完整；请运行 npm run build。`));
        }
        return;
      }
    }

    // ADR-7 (§9.1): clean cutover — reject legacy /api/* (non-/api/v1/) with 404 + refresh fix
    if (pathname.startsWith('/api/') && !pathname.startsWith('/api/v1/')) {
      send(res, 404, errorBody('api_version_removed'));
      return;
    }

    if (isCrossOriginWrite(req, pathname, config)) {
      send(res, 403, errorBody('cross_origin'));
      return;
    }

    // Public auth route: POST /api/v1/pair
    if (pathname === '/api/v1/pair' && req.method === 'POST') {
      const limited = auth.rateLimit(ip);
      if (!limited.ok) {
        send(res, 429, errorBody('rate_limited', '配对尝试过于频繁。', `等 ${limited.retryAfterSec} 秒后再试。`),
          { 'Retry-After': String(limited.retryAfterSec) });
        return;
      }
      const secure = isSecureRequest(req);
      const { code, want } = await readPairBody(req);
      const r = auth.verifyPair(code, { secure, userAgent: String(req.headers['user-agent'] ?? '') });
      if (!r.ok) {
        auth.noteFailure(ip);
        try { appendAuditEvent({ type: 'pair_fail', ip }); } catch { /* ignore */ }
        send(res, 400, errorBody('bad_pairing_code', r.reason,
          '在跑着 Baton 的电脑上执行 baton pair 取一个新的，10 分钟内有效。'));
        return;
      }
      try {
        appendAuditEvent({ type: 'pair_ok', principal: r.principal.id, deviceId: r.deviceId ?? null });
      } catch { /* ignore */ }
      const body = { ok: true, deviceId: r.deviceId, ...(want === 'bearer' ? { bearer: r.bearer } : {}) };
      send(res, 200, body, { 'Set-Cookie': r.setCookie });
      return;
    }

    // Public auth route: POST /api/v1/unpair
    if (pathname === '/api/v1/unpair' && req.method === 'POST') {
      const secure = isSecureRequest(req);
      const revoked = auth.revoke(req);
      if (revoked === 'device') {
        try { appendAuditEvent({ type: 'unpair', kind: revoked }); } catch { /* ignore */ }
      }
      send(res, 200, { ok: true, revoked }, { 'Set-Cookie': auth.clearCookie({ secure }) });
      return;
    }

    // Ask-token route: POST /api/v1/ask
    if (pathname === '/api/v1/ask' && req.method === 'POST') {
      const who = resolveAskToken(req.headers[ASK_HEADER]);
      if (!who) {
        const denied = await postAsk({ headers: req.headers, body: {} });
        send(res, denied.status, denied.body, { Connection: 'close' });
        return;
      }
      const body = await readJson(req);
      let settled = false;
      res.on('close', () => {
        if (!settled) cancelAsk(who.key);
      });
      const r = await postAsk({ headers: req.headers, body });
      settled = true;
      if (!res.writableEnded && !res.destroyed) send(res, r.status, r.body);
      return;
    }

    const authed = auth.authorize(req);
    if (!authed.ok) {
      send(res, 401, unauthorized(authed.reason), {
        'Cache-Control': 'private, no-store', ...(req.method !== 'GET' ? { Connection: 'close' } : {}),
      });
      return;
    }

    for (const route of routes) {
      if (route.method !== req.method) continue;
      const match = route.match(pathname);
      if (match === null) continue;
      const context = {
        match, query: parsed.searchParams, req, res, reqId,
        ...accessContext(authed),
      };
      const authDenied = checkRouteAuthorization(route, req, context);
      if (authDenied) {
        send(res, authDenied.status, authDenied.body, { Connection: 'close' });
        return;
      }
      const pre = route.preflight?.(context);
      if (pre?.status) {
        send(res, pre.status, pre.body, { Connection: 'close' });
        return;
      }
      const runAfterRead = (body, raw = undefined) => {
        const current = auth.authorize(req);
        if (!current.ok || current.principal.id !== context.principal.id || current.principal.generation !== context.principal.generation
            || (current.deviceId ?? null) !== context.deviceId) {
          return { status: 401, body: unauthorized('设备配对状态已改变。') };
        }
        const fresh = { ...context, ...accessContext(current), body, raw };
        const reAuthDenied = checkRouteAuthorization(route, req, fresh);
        if (reAuthDenied) return reAuthDenied;
        if (route.schema) {
          const checked = validateBody(route.schema, body);
          if (checked.ok === false) {
            return { status: 400, body: errorBody(checked.code, checked.message, checked.fix) };
          }
        }
        const denied = route.preflight?.(fresh);
        return denied?.status ? denied : route.run(fresh);
      };
      let out;
      if (route.rawBody) out = await readBody(req, MAX_UPLOAD, (raw) => runAfterRead({}, raw));
      else if (route.needsBody) out = await runAfterRead(await readJson(req));
      else out = await route.run({ ...context, body: {} });
      if (out) send(res, out.status, out.body, out.headers);
      return;
    }

    send(res, 404, errorBody('not_found', `没有这个端点：${req.method} ${pathname}`,
      '检查请求路径与方法；全部端点位于 /api/v1/*。'));
  }

  return http.createServer((req, res) => {
    const reqId = crypto.randomUUID();
    handle(req, res, reqId).catch((err) => {
      if (res.destroyed) return;
      if (!res.headersSent && err instanceof BodyTooLarge) {
        send(res, 413, errorBody('body_too_large', '请求正文超过上限。', '缩小文件或消息后重试。'), { Connection: 'close' });
        return;
      }
      if (!res.headersSent && err instanceof BodyBudgetBusy) {
        send(res, 503, errorBody('body_budget_busy', '其他请求正在传输数据。', '稍后重试。'), { Connection: 'close', 'Retry-After': '1' });
        return;
      }
      if (!res.headersSent && err instanceof BodyTimedOut) {
        send(res, 408, errorBody('body_timeout', '配对请求未在限定时间内传完。', '请重新提交配对码。'), { Connection: 'close' });
        return;
      }
      log.error('http.unhandled_error', {
        reqId,
        method: req.method,
        route: String(req.url ?? '').split('?')[0],
        code: err?.code ?? 'internal_error',
        err,
      });
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(res, 500, errorBody('internal_error'));
    });
  });
}
