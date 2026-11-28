import { fetch as expoFetch } from 'expo/fetch';
import { Platform } from 'react-native';
import { classifyProbe, probeOf } from './classify';
import { readFrames } from './sse';
import type { CreationStatus } from './creationStatus';
import type {
  Agent,
  ApiError, CapabilitiesResponse, DeviceItem, DirCreated, DirListing, Effort, EventFull, EventPage, Health, LinkAxis,
  PairQrResult, Permission, PermissionMode, SendResult, SessionList, SessionState, StreamFrame,
  ModelList, ModelSet, Upload, FileListing, SlashList, Usage,
} from './types';

/**
 * 与 Baton 守护进程通信。
 *
 * 用 `expo/fetch` 而不是全局 fetch：它是 WinterCG 兼容实现，**`response.body`
 * 是真的 ReadableStream**，这是 SSE 能在 RN 上跑起来的前提（RN 自带的 fetch
 * 在 iOS/Android 上不给流式 body）。SDK 57 起它在原生端本来就是默认的全局
 * fetch，显式引入只是为了让这条依赖在代码里看得见。
 */

export class BatonError extends Error {
  code: string;
  fix: string;
  status: number;
  constructor(status: number, body: ApiError | null) {
    const e = body?.error;
    super(e?.message ?? `HTTP ${status}`);
    this.code = e?.code ?? 'http_error';
    // 修复指引一律用服务端给的。客户端自己编一句，很快就会和后端说的不一致——
    // 而「两处说法不同」比「没有指引」更让人不知所措。
    this.fix = e?.fix ?? '';
    this.status = status;
  }
}

/** 传输层故障。它带着判别结果，调用方直接拿去点亮传输轴。 */
export class LinkError extends Error {
  link: LinkAxis;
  constructor(link: LinkAxis, message: string) {
    super(message);
    this.link = link;
  }
}

export type ClientConfig = {
  baseUrl: string;
  token: string | null;
  isActive?: () => boolean;
  onHealth?: (health: Health) => void;
  /** 收到任何服务器响应时调用，用于刷新"最后一次听到服务器"——秒表活性靠它 */
  onHeard?: () => void;
  /** 传输轴变化时调用 */
  onLink?: (link: LinkAxis) => void;
  /** 收到 401 未授权响应时调用 */
  onUnauthorized?: () => void;
};

export function createClient(cfg: ClientConfig) {
  const { baseUrl } = cfg;
  const token = Platform.OS === 'web' ? null : cfg.token;

  const headers = (extra?: Record<string, string>) => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  async function raw(path: string, init?: RequestInit): Promise<Response> {
    if (cfg.isActive && !cfg.isActive()) throw new BatonError(401, null);
    let res: Response;
    try {
      res = (await expoFetch(`${baseUrl}${path}`, {
        credentials: token ? 'omit' : 'same-origin',
        redirect: 'error',
        ...init,
        headers: headers(init?.headers as Record<string, string> | undefined),
      })) as unknown as Response;
    } catch (err) {
      // 一个字节都没出去
      cfg.onLink?.('offline');
      throw new LinkError('offline', (err as Error)?.message ?? '网络不可达');
    }

    if (cfg.isActive && !cfg.isActive()) throw new BatonError(401, null);
    const link = classifyProbe(probeOf(res));
    cfg.onLink?.(link);
    cfg.onHeard?.();

    if (link !== 'ok') {
      throw new LinkError(link, `到不了 Baton（${link}，HTTP ${res.status}）`);
    }
    return res;
  }

  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await raw(path, init);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as ApiError | null;
      throw new BatonError(res.status, body);
    }
    const result = await res.json() as T;
    if (cfg.isActive && !cfg.isActive()) throw new BatonError(401, null);
    return result;
  }

  const enc = encodeURIComponent;

  return {
    /**
     * 配对：拿一次性短码换长期凭据，返回可存进 Keychain 的 bearer。
     *
     * 必须传 `want: 'bearer'`。后端默认只下发 HttpOnly cookie——**RN 读不到它**
     * （iOS 的 NSURLSession 把 cookie 收进自己的存储，fetch 层看不见）。
     * 显式索取而不是无条件返回，是为了让 HttpOnly 对网页那条路径仍然作数。
     *
     * 配对码 12 位，字母表去掉了易混的 0O1I，所以这里可以放心 toUpperCase()。
     */
    async pairForBearer(code: string): Promise<string> {
      if (Platform.OS === 'web') throw new Error('Browser pairing requires a cookie');
      const res = await raw('/api/v1/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: code.trim().toUpperCase(), want: 'bearer' }),
      });
      if (!res.ok) {
        throw new BatonError(res.status, (await res.json().catch(() => null)) as ApiError | null);
      }
      const body = (await res.json()) as { ok: boolean; bearer?: string };
      if (!body.bearer) {
        throw new Error('配对成功但服务端没给出凭据——Baton 版本可能过旧，请更新后重试。');
      }
      return body.bearer;
    },

    pairWithCookie: (code: string) => json<{ ok: true; deviceId?: string }>('/api/v1/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code.trim().toUpperCase() }),
    }),

    async health() {
      const health = await json<Health>('/api/v1/health');
      cfg.onHealth?.(health);
      return health;
    },

    capabilities: () => json<CapabilitiesResponse>('/api/v1/capabilities'),

    devices: () => json<{ devices: DeviceItem[] }>('/api/v1/devices'),

    revokeDevice: (deviceId: string) =>
      json<{ ok: boolean; id?: string; revoked?: boolean; self?: boolean }>(`/api/v1/devices/${enc(deviceId)}`, {
        method: 'DELETE',
      }),

    mintPairQr: (forId?: string, baseUrlOverride?: string) =>
      json<PairQrResult>('/api/v1/pair/qr', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(forId ? { for: forId } : {}),
          ...(baseUrlOverride ? { baseUrl: baseUrlOverride } : {}),
        }),
      }),

    async exportMarkdown(key: string): Promise<{ filename: string; markdown: string }> {
      const res = await raw(`/api/v1/sessions/${enc(key)}/export`);
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as ApiError | null;
        throw new BatonError(res.status, body);
      }
      const cd = res.headers?.get?.('content-disposition') ?? '';
      let filename = `${key.replace(/[^a-zA-Z0-9._-]+/g, '-')}.md`;
      const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(cd);
      const asciiMatch = /filename="([^"]+)"/i.exec(cd);
      if (utf8Match?.[1]) {
        try { filename = decodeURIComponent(utf8Match[1]); } catch { /* fallback below */ }
      } else if (asciiMatch?.[1]) {
        filename = asciiMatch[1];
      }
      if (!filename.toLowerCase().endsWith('.md')) filename += '.md';
      const markdown = await res.text();
      return { filename, markdown };
    },

    permission: () => json<Permission>('/api/v1/permission'),

    setPermission: (agent: Agent, mode: PermissionMode) =>
      json<Permission>('/api/v1/permission', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent, mode }),
      }),

    // ── 网页推送 ──
    pushKey: () => json<{ publicKey: string }>('/api/v1/push/key'),

    pushSubscribe: (endpoint: string) =>
      json<{ ok: boolean }>('/api/v1/push/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      }),

    pushUnsubscribe: (endpoint: string) =>
      json<{ ok: boolean }>('/api/v1/push/unsubscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      }),

    sessions: () => json<SessionList>('/api/v1/sessions'),

    dirs: (path?: string | null) =>
      json<DirListing>(`/api/v1/dirs${path ? `?path=${enc(path)}` : ''}`),

    makeDir: (path: string) =>
      json<DirCreated>('/api/v1/dirs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path }),
      }),

    usage: (refresh = false) => json<Usage>(`/api/v1/usage${refresh ? '?refresh=1' : ''}`),

    models: (refresh = false) => json<ModelList>(`/api/v1/models${refresh ? '?refresh=1' : ''}`),

    setEffort: (key: string, effort: Effort | null) =>
      json<{ effort: Effort | null }>(`/api/v1/sessions/${enc(key)}/effort`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ effort }),
      }),

    setModel: (key: string, model: string | null) =>
      json<ModelSet>(`/api/v1/sessions/${enc(key)}/model`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model }),
      }),

    upload: (key: string, name: string, data: Blob | ArrayBuffer | Uint8Array) =>
      json<Upload>(`/api/v1/sessions/${enc(key)}/uploads?name=${enc(name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: data as BodyInit,
      }),

    uploadToCwd: (cwd: string, name: string, data: Blob | ArrayBuffer | Uint8Array) =>
      json<Upload>(`/api/v1/uploads?cwd=${enc(cwd)}&name=${enc(name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: data as BodyInit,
      }),

    uploadSource: (key: string, name: string) => ({
      uri: `${baseUrl}/api/v1/sessions/${enc(key)}/uploads/${enc(name)}`,
      headers: headers() as Record<string, string>,
    }),

    files: (key: string, path = '') =>
      json<FileListing>(`/api/v1/sessions/${enc(key)}/files?path=${enc(path)}`),

    commands: (key: string, probe = false) =>
      json<SlashList>(`/api/v1/sessions/${enc(key)}/commands${probe ? '?probe=1' : ''}`),

    fileSource: (key: string, path: string) => ({
      uri: `${baseUrl}/api/v1/sessions/${enc(key)}/file?path=${enc(path)}`,
      headers: headers() as Record<string, string>,
    }),

    events: (key: string, opts: { before?: number | null; after?: string | null; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (opts.after) q.set('after', opts.after);
      else if (opts.before != null) q.set('before', String(opts.before));
      if (opts.limit != null) q.set('limit', String(opts.limit));
      const qs = q.toString();
      return json<EventPage>(`/api/v1/sessions/${enc(key)}/events${qs ? `?${qs}` : ''}`);
    },

    eventsAfter: (key: string, after: string, limit = 200) => {
      const q = new URLSearchParams({ after, limit: String(limit) });
      return json<EventPage>(`/api/v1/sessions/${enc(key)}/events?${q}`);
    },

    eventFull: (key: string, eventId: string, offset: number, range?: { from?: number; to?: number }) => {
      const q = new URLSearchParams({ offset: String(offset) });
      if (range?.from != null) q.set('from', String(range.from));
      if (range?.to != null) q.set('to', String(range.to));
      return json<EventFull>(`/api/v1/sessions/${enc(key)}/events/${enc(eventId)}/full?${q}`);
    },

    state: (key: string) => json<SessionState>(`/api/v1/sessions/${enc(key)}/state`),

    send: (key: string, message: string, fork = false, when: 'auto' | 'now' | 'interrupt' = 'auto', requestId?: string) =>
      json<SendResult>(`/api/v1/sessions/${enc(key)}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message, fork, when, requestId }),
      }),

    promoteQueued: (key: string, id: string) =>
      json<SendResult>(`/api/v1/sessions/${enc(key)}/queue/${enc(id)}/promote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),

    cancelQueued: (key: string, id: string) =>
      json<{ cancelled: true; id: string; text: string }>(`/api/v1/sessions/${enc(key)}/queue/${enc(id)}`, {
        method: 'DELETE',
      }),

    answer: (
      key: string,
      input: { askId: string; picked: string[]; free: string | null },
    ) =>
      json<{ ok: true }>(`/api/v1/sessions/${enc(key)}/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),

    stop: (key: string, turnId: string) =>
      json<{ turnId: string; stopped: boolean; stopping?: boolean; note?: string }>(`/api/v1/sessions/${enc(key)}/turns/${enc(turnId)}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),

    creationStatus: (url: string, signal: AbortSignal) => json<CreationStatus>(url, { signal }),
    createSession: (
      agent: Agent, cwd: string, message: string,
      model?: string | null, effort?: Effort | null,
    ) =>
      json<{ sessionId: string | null; key?: string | null; status?: 'unconfirmed'; turnId?: string; statusUrl?: string; agent: string; cwd: string; registered: boolean; note: string }>(
        '/api/v1/sessions',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agent, cwd, message, model: model ?? null, effort: effort ?? null }),
        },
      ),

    stream(
      key: string,
      onFrame: (f: StreamFrame) => void,
      onError?: (e: LinkError | BatonError) => void,
      opts?: { lastEventId?: string | null; onId?: (id: string) => void },
    ): () => void {
      const ctrl = new AbortController();
      if (cfg.isActive && !cfg.isActive()) return () => {};

      (async () => {
        try {
          const res = (await expoFetch(`${baseUrl}/api/v1/sessions/${enc(key)}/stream`, {
            credentials: token ? 'omit' : 'same-origin',
            redirect: 'error',
            headers: headers({
              Accept: 'text/event-stream',
              ...(opts?.lastEventId ? { 'Last-Event-ID': opts.lastEventId } : {}),
            }),
            signal: ctrl.signal,
          })) as unknown as Response;

          const link = classifyProbe(probeOf(res));
          cfg.onLink?.(link);
          if (link !== 'ok') {
            onError?.(new LinkError(link, `流建立失败（HTTP ${res.status}）`));
            return;
          }
          if (!res.ok) {
            if (res.status === 401) cfg.onUnauthorized?.();
            const body = (await res.json().catch(() => null)) as ApiError | null;
            onError?.(new BatonError(res.status, body));
            return;
          }
          if (!res.body) {
            onError?.(new LinkError('retrying', `流建立失败（HTTP ${res.status}）`));
            return;
          }

          cfg.onHeard?.();
          for await (const f of readFrames(
            res.body as unknown as ReadableStream<Uint8Array>,
            cfg.onHeard,
            opts?.onId,
          )) {
            onFrame(f);
          }
          onError?.(new LinkError('retrying', '流已结束'));
        } catch (err) {
          if (ctrl.signal.aborted) return;
          const link = err instanceof LinkError ? err.link : 'offline';
          cfg.onLink?.(link);
          onError?.(new LinkError(link, (err as Error)?.message ?? '流中断'));
        }
      })();

      return () => ctrl.abort();
    },
  };
}

export type Client = ReturnType<typeof createClient>;
