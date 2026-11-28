/**
 * Headless Baton `/api/v1/*` HTTP + SSE v1 Client (§9.1, §11.1).
 * Works in Node 24, browsers, and React Native (`expo/fetch`).
 */

import { BatonApiError, BatonLinkError, classifyProbe, probeOf } from './errors.js';
import { readSseV1Frames } from './stream.js';

const enc = encodeURIComponent;

export function createBatonClient({
  baseUrl = '',
  fetchImpl = globalThis.fetch,
  getToken = () => null,
  credentials = 'same-origin',
  isActive = () => true,
  onHeard,
  onLink,
  onUnauthorized,
  onHealth,
} = {}) {
  const buildHeaders = (extra = {}) => {
    const token = getToken?.() ?? null;
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  };

  async function raw(path, init = {}) {
    if (!isActive()) throw new BatonApiError(401, 'locked', 'HTTP 401', '');
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        credentials: getToken?.() ? 'omit' : credentials,
        redirect: 'error',
        ...init,
        headers: buildHeaders(init.headers ?? {}),
      });
    } catch (err) {
      onLink?.('offline');
      throw new BatonLinkError('offline', err instanceof Error ? err.message : '网络不可达');
    }

    if (!isActive()) throw new BatonApiError(401, 'locked', 'HTTP 401', '');
    const link = classifyProbe(probeOf(res));
    onLink?.(link);
    onHeard?.();

    if (link !== 'ok') {
      throw new BatonLinkError(link, `到不了 Baton（${link}，HTTP ${res.status}）`);
    }
    return res;
  }

  async function json(path, init = {}) {
    const res = await raw(path, init);
    if (res.status === 204) return undefined;
    const body = await res.json().catch(() => null);
    if (!isActive()) throw new BatonApiError(401, 'locked', 'HTTP 401', '');
    if (!res.ok) {
      if (res.status === 401) onUnauthorized?.(path);
      const e = body?.error;
      throw new BatonApiError(
        res.status,
        e?.code ?? 'http_error',
        e?.message ?? `HTTP ${res.status}`,
        e?.fix ?? '',
        Boolean(e?.retryable),
      );
    }
    return body;
  }

  const postJson = (path, body, extra = {}) => json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body ?? {}),
  });

  const patchJson = (path, body, extra = {}) => json(path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body ?? {}),
  });

  return {
    baseUrl,
    raw,
    json,

    async health() {
      const h = await json('/api/v1/health');
      onHealth?.(h);
      return h;
    },
    capabilities: () => json('/api/v1/capabilities'),
    diagnostics: () => json('/api/v1/diagnostics'),

    pair: (code, want) => postJson('/api/v1/pair', {
      code: String(code ?? '').trim().toUpperCase(),
      ...(want ? { want } : {}),
    }),
    unpair: () => postJson('/api/v1/unpair', {}),
    mintPairCode: (forId) => postJson('/api/v1/pair/codes', forId ? { for: forId } : {}),
    mintPairQr: (forId, baseUrlOverride) => postJson('/api/v1/pair/qr', {
      ...(forId ? { for: forId } : {}),
      ...(baseUrlOverride ? { baseUrl: baseUrlOverride } : {}),
    }),

    devices: () => json('/api/v1/devices'),
    revokeDevice: (deviceId) => json(`/api/v1/devices/${enc(deviceId)}`, { method: 'DELETE' }),

    sessions: () => json('/api/v1/sessions'),
    createSession: (input) => postJson('/api/v1/sessions', input),
    creationStatus: (url, signal) => json(url, { signal }),

    events: (key, opts = {}) => {
      const q = new URLSearchParams();
      if (opts.before != null) q.set('before', String(opts.before));
      if (opts.after != null) q.set('after', String(opts.after));
      if (opts.limit != null) q.set('limit', String(opts.limit));
      const qs = q.toString();
      return json(`/api/v1/sessions/${enc(key)}/events${qs ? `?${qs}` : ''}`);
    },
    eventsAfter: (key, afterCursor) => json(`/api/v1/sessions/${enc(key)}/events?after=${enc(afterCursor)}`),
    eventFull: (key, eventId, o) => {
      const q = new URLSearchParams({ offset: String(o.offset) });
      if (o.from != null) q.set('from', String(o.from));
      if (o.to != null) q.set('to', String(o.to));
      return json(`/api/v1/sessions/${enc(key)}/events/${enc(eventId)}/full?${q}`);
    },
    state: (key) => json(`/api/v1/sessions/${enc(key)}/state`),

    send: (key, { message, text, fork = false, when = 'auto', requestId } = {}) =>
      postJson(`/api/v1/sessions/${enc(key)}/messages`, {
        text: text ?? message,
        message: message ?? text,
        fork,
        when,
        ...(requestId ? { requestId } : {}),
      }),
    stop: (key, turnId) => postJson(`/api/v1/sessions/${enc(key)}/turns/${enc(turnId)}/stop`, {}),
    cancelQueued: (key, id) => json(`/api/v1/sessions/${enc(key)}/queue/${enc(id)}`, { method: 'DELETE' }),
    promoteQueued: (key, id) => postJson(`/api/v1/sessions/${enc(key)}/queue/${enc(id)}/promote`, {}),

    setModel: (key, model) => patchJson(`/api/v1/sessions/${enc(key)}/model`, { model }),
    setEffort: (key, effort) => patchJson(`/api/v1/sessions/${enc(key)}/effort`, { effort }),
    models: (refresh = false) => json(`/api/v1/models${refresh ? '?refresh=1' : ''}`),
    permission: () => json('/api/v1/permission'),
    setPermission: (agent, mode) => patchJson('/api/v1/permission', { agent, mode }),
    usage: (refresh = false) => json(`/api/v1/usage${refresh ? '?refresh=1' : ''}`),

    dirs: (p) => json(`/api/v1/dirs${p ? `?path=${enc(p)}` : ''}`),
    makeDir: (p) => postJson('/api/v1/dirs', { path: p }),
    files: (key, p = '') => json(`/api/v1/sessions/${enc(key)}/files?path=${enc(p)}`),
    commands: (key, probe = false) => json(`/api/v1/sessions/${enc(key)}/commands${probe ? '?probe=1' : ''}`),
    info: (key) => json(`/api/v1/sessions/${enc(key)}/info`),
    fileEdits: (key, file) => json(`/api/v1/sessions/${enc(key)}/info?file=${enc(file)}`),
    setGoal: (key, objective) => postJson(`/api/v1/sessions/${enc(key)}/goal`, { objective }),
    clearGoal: (key) => postJson(`/api/v1/sessions/${enc(key)}/goal`, { clear: true }),
    answer: (key, input) => postJson(`/api/v1/sessions/${enc(key)}/answer`, input),
    openTerminal: (key) => postJson(`/api/v1/sessions/${enc(key)}/terminal`, {}),

    upload: (key, name, data) => json(`/api/v1/sessions/${enc(key)}/uploads?name=${enc(name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: data,
    }),
    uploadToCwd: (cwd, name, data) => json(`/api/v1/uploads?cwd=${enc(cwd)}&name=${enc(name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: data,
    }),
    uploadUrl: (key, name) => `${baseUrl}/api/v1/sessions/${enc(key)}/uploads/${enc(name)}`,
    fileUrl: (key, p) => `${baseUrl}/api/v1/sessions/${enc(key)}/file?path=${enc(p)}`,
    exportUrl: (key) => `${baseUrl}/api/v1/sessions/${enc(key)}/export`,

    pushKey: () => json('/api/v1/push/key'),
    pushSubscribe: (endpoint) => postJson('/api/v1/push/subscribe', { endpoint }),
    pushUnsubscribe: (endpoint) => postJson('/api/v1/push/unsubscribe', { endpoint }),

    stream(key, onFrame, onError, opts = {}) {
      const ctrl = new AbortController();
      if (!isActive()) return () => {};
      (async () => {
        try {
          const qs = opts?.lastEventId ? `?lastEventId=${enc(opts.lastEventId)}` : '';
          const res = await fetchImpl(`${baseUrl}/api/v1/sessions/${enc(key)}/stream${qs}`, {
            credentials: getToken?.() ? 'omit' : credentials,
            redirect: 'error',
            headers: buildHeaders({
              Accept: 'text/event-stream',
              ...(opts?.lastEventId ? { 'Last-Event-ID': opts.lastEventId } : {}),
            }),
            signal: ctrl.signal,
          });
          const link = classifyProbe(probeOf(res));
          onLink?.(link);
          if (link !== 'ok') {
            onError?.(new BatonLinkError(link, `流建立失败（HTTP ${res.status}）`));
            return;
          }
          if (!res.ok) {
            if (res.status === 401) onUnauthorized?.(`/api/v1/sessions/${enc(key)}/stream`);
            const body = await res.json().catch(() => null);
            const e = body?.error;
            onError?.(new BatonApiError(
              res.status,
              e?.code ?? 'http_error',
              e?.message ?? `流建立失败（HTTP ${res.status}）`,
              e?.fix ?? '',
              Boolean(e?.retryable),
            ));
            return;
          }
          if (!res.body) {
            onError?.(new BatonLinkError('retrying', `流建立失败（HTTP ${res.status}）`));
            return;
          }
          onHeard?.();
          for await (const frame of readSseV1Frames(res.body, onHeard, opts?.onId)) {
            onFrame(frame);
          }
          onError?.(new BatonLinkError('retrying', '流已结束'));
        } catch (err) {
          if (ctrl.signal.aborted) return;
          const link = err instanceof BatonLinkError ? err.link : 'offline';
          onLink?.(link);
          onError?.(new BatonLinkError(link, err instanceof Error ? err.message : '流中断'));
        }
      })();
      return () => ctrl.abort();
    },
  };
}
