import {
  listSessions, getEvents, streamSession, sessionState, getEventFull, setSessionArchived,
} from './handlers/sessions.js';
import { sendMessage, stopTurn, cancelQueued, promoteQueued } from './handlers/turns.js';
import { createSession, creationStatus } from './handlers/create.js';
import {
  pushKey, pushSubscribeHandler, pushUnsubscribeHandler, pushLatest,
} from './handlers/push.js';
import {
  listModels, setSessionModel, setSessionEffort, readPermission, writePermission,
} from './handlers/settings.js';
import {
  uploadFile, uploadToCwd, sessionUploadDestination, cwdUploadDestination, downloadUpload, listSessionFiles, downloadSessionFile,
} from './handlers/files.js';
import { errorBody } from './errors.js';
import { browseDirs, makeDir, openDir } from './handlers/dirs.js';
import { answerAsk } from './handlers/ask.js';
import { OWNER_ID } from '../principals.js';
import { getModes } from '../permission.js';
import { readUsage } from '../usage.js';
import { listCommands } from './handlers/commands.js';
import { getSessionInfo } from './handlers/info.js';
import { setGoal } from './handlers/goal.js';
import { listDevices, revokeDevice, mintPairQr } from './handlers/devices.js';
import { exportSession } from './handlers/export.js';
import { openTerminal } from './handlers/terminal.js';
import { isLocalRequest } from './auth.js';
import { VERSION } from '../version.js';
import { collectDiagnostics } from '../infra/diagnostics.js';
import { allCapabilities, getAdapterHealth } from '../adapters/index.js';
import { CAPABILITIES, isOwnerPrincipal, principalCapabilities } from '../security/capabilities.js';
import { SCHEMAS } from '../protocol/schema.js';

/**
 * Single source of truth for all `/api/v1/*` routes (§9.1, §9.2, ADR-7).
 * Clean cutover: legacy `/api/*` paths are removed and handled with 404 + refresh fix in server.js.
 */

function sessionSub(pathname, suffix) {
  const m = new RegExp(`^/api/v1/sessions/(.+?)/${suffix}$`).exec(pathname);
  return m ? m[1] : null;
}

/**
 * @typedef {object} Route
 * @property {string} name
 * @property {'GET' | 'POST' | 'PATCH' | 'DELETE'} method
 * @property {'public' | 'device' | 'owner' | 'local-owner' | 'ask-token'} [auth]
 * @property {string} [capability]
 * @property {import('../protocol/schema.js').ObjectSchema} [schema]
 * @property {(pathname: string) => any} match
 * @property {boolean} [needsBody]
 * @property {boolean} [rawBody]
 * @property {(ctx: any) => { status?: number, body?: object, cwd?: string }} [preflight]
 * @property {(key: string) => string} [probe]
 * @property {(ctx: any) => Promise<{ status: number, body: unknown, headers?: Record<string, string> } | null>} run
 */

/** @returns {Route[]} */
export function buildRoutes({ auth, terminalLauncher = null, folderLauncher = null }) {
  return [
    {
      name: 'health',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/health' ? true : null),
      probe: () => '/api/v1/health',
      run: async ({ req, config, principal, deviceId }) => {
        const isOwner = isOwnerPrincipal(principal);
        const isLocal = isLocalRequest(req);
        const adapterHealth = getAdapterHealth();
        /** @type {Record<string, string | null>} */
        const degraded = {};
        for (const [id, info] of Object.entries(adapterHealth)) {
          if (info?.degraded) degraded[id] = info.degraded;
        }
        const modes = getModes();
        return {
          status: 200,
          body: {
            ok: true,
            version: VERSION,
            protocol: 1,
            deviceId: deviceId ?? null,
            allowSend: config.allowSend,
            isLocal,
            canOpenTerminal: isLocal && isOwner,
            permissionModes: modes,
            permissionMode: modes.claude ?? 'default',
            canSetPermissionMode: isOwner,
            degraded,
            principal: {
              id: principal?.id ?? OWNER_ID,
              ...(principal?.generation ? { generation: principal.generation } : {}),
              isOwner,
            },
          },
        };
      },
    },
    {
      name: 'capabilities',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/capabilities' ? true : null),
      probe: () => '/api/v1/capabilities',
      run: async ({ req, config, principal }) => {
        const isOwner = isOwnerPrincipal(principal);
        const isLocal = isLocalRequest(req);
        const adapterHealth = getAdapterHealth();
        /** @type {Record<string, string | null>} */
        const degradedByAgent = {};
        /** @type {Record<string, boolean>} */
        const availableByAgent = {};
        for (const [id, info] of Object.entries(adapterHealth)) {
          degradedByAgent[id] = info?.degraded ?? null;
          if (typeof info?.available === 'boolean') availableByAgent[id] = info.available;
        }
        return {
          status: 200,
          headers: { 'Cache-Control': 'private, max-age=60' },
          body: {
            server: {
              version: VERSION,
              protocol: 1,
              readOnly: config.allowSend !== true,
              features: ['sse.v1', 'creations.all'],
            },
            principal: {
              id: principal?.id ?? OWNER_ID,
              isOwner,
              capabilities: principalCapabilities(principal, config, { isLocal }),
            },
            agents: allCapabilities({ degradedByAgent, availableByAgent }),
          },
        };
      },
    },
    {
      name: 'diagnostics',
      method: 'GET',
      auth: 'owner',
      capability: CAPABILITIES.OWNER_DIAGNOSTICS,
      match: (p) => (p === '/api/v1/diagnostics' ? true : null),
      probe: () => '/api/v1/diagnostics',
      run: async ({ repo, config }) => ({ status: 200, body: collectDiagnostics({ repo, config }) }),
    },
    {
      name: 'listDevices',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/devices' ? true : null),
      probe: () => '/api/v1/devices',
      run: async ({ principal, deviceId }) => listDevices({ auth, principal, deviceId }),
    },
    {
      name: 'revokeDevice',
      method: 'DELETE',
      auth: 'device',
      match: (p) => {
        const m = /^\/api\/v1\/devices\/([^/]+)$/.exec(p);
        return m ? m[1] : null;
      },
      probe: () => '/api/v1/devices/probe-device',
      run: async ({ principal, match, deviceId }) => revokeDevice({ auth, principal, body: { deviceId: match }, deviceId }),
    },
    {
      name: 'mintPairQr',
      method: 'POST',
      auth: 'owner',
      capability: CAPABILITIES.OWNER_PAIR,
      match: (p) => (p === '/api/v1/pair/qr' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/pair/qr',
      run: async ({ principal, config, req, body, interfaces }) => mintPairQr({ auth, principal, config, req, body, interfaces }),
    },
    {
      name: 'mintPairingCode',
      method: 'POST',
      auth: 'owner',
      capability: CAPABILITIES.OWNER_PAIR,
      schema: SCHEMAS.MintPairCode,
      match: (p) => (p === '/api/v1/pair/codes' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/pair/codes',
      run: async ({ body }) => {
        const want = body?.for ?? OWNER_ID;
        const ids = auth.principalIds();
        if (!ids.includes(want)) {
          return {
            status: 400,
            body: errorBody('unknown_principal', `没有这个身份：${want}`,
              `可用的身份：${ids.join('、')}。要新增访客，请运行 baton guest add <id> 并重启 Baton。`),
          };
        }
        return { status: 200, body: { code: auth.newPairingCode(want), for: want } };
      },
    },
    {
      name: 'pushKey',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/push/key' ? true : null),
      probe: () => '/api/v1/push/key',
      run: async () => pushKey(),
    },
    {
      name: 'pushSubscribeHandler',
      method: 'POST',
      auth: 'device',
      match: (p) => (p === '/api/v1/push/subscribe' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/push/subscribe',
      run: async ({ body, principal, deviceId }) => pushSubscribeHandler(body, principal, deviceId,
        (id) => auth.isSessionValid({ deviceId: id, principalId: principal.id })),
    },
    {
      name: 'pushUnsubscribeHandler',
      method: 'POST',
      auth: 'device',
      match: (p) => (p === '/api/v1/push/unsubscribe' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/push/unsubscribe',
      run: async ({ body, principal, deviceId }) => pushUnsubscribeHandler(body, principal, deviceId),
    },
    {
      name: 'pushLatest',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/push/latest' ? true : null),
      probe: () => '/api/v1/push/latest',
      run: async ({ principal, repo }) => pushLatest(principal, repo),
    },
    {
      name: 'listModels',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/models' ? true : null),
      probe: () => '/api/v1/models',
      run: async ({ query }) => listModels({ force: query.get('refresh') === '1' }),
    },
    {
      name: 'getUsage',
      method: 'GET',
      auth: 'owner',
      capability: CAPABILITIES.OWNER_USAGE,
      match: (p) => (p === '/api/v1/usage' ? true : null),
      probe: () => '/api/v1/usage',
      run: async ({ query }) => ({ status: 200, body: await readUsage({ force: query.get('refresh') === '1' }) }),
    },
    {
      name: 'browseDirs',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/dirs' ? true : null),
      probe: () => '/api/v1/dirs',
      run: async ({ repo, principal, query }) => browseDirs({
        repo, principal, path: query.get('path'),
      }),
    },
    {
      name: 'makeDir',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.DIRS_CREATE,
      match: (p) => (p === '/api/v1/dirs' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/dirs',
      run: async ({ config, principal, body }) => makeDir({
        config, principal, path: body.path,
      }),
    },
    {
      name: 'openDir',
      method: 'POST',
      auth: 'local-owner',
      capability: CAPABILITIES.OWNER_TERMINAL,
      schema: SCHEMAS.OpenDir,
      match: (p) => (p === '/api/v1/dirs/open' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/dirs/open',
      run: async ({ principal, req, body }) => openDir({
        principal,
        req,
        path: body.path,
        ...(folderLauncher ? { launcher: folderLauncher } : {}),
      }),
    },
    {
      name: 'readPermission',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/permission' ? true : null),
      probe: () => '/api/v1/permission',
      run: async ({ principal }) => readPermission({ principal }),
    },
    {
      name: 'writePermission',
      method: 'PATCH',
      auth: 'owner',
      capability: CAPABILITIES.OWNER_PERMISSION,
      match: (p) => (p === '/api/v1/permission' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/permission',
      run: async ({ principal, body }) => writePermission({ principal, agent: body.agent, mode: body.mode }),
    },
    {
      name: 'listSessions',
      method: 'GET',
      auth: 'device',
      match: (p) => (p === '/api/v1/sessions' ? true : null),
      probe: () => '/api/v1/sessions',
      run: async ({ repo, principal }) => ({ status: 200, body: listSessions(repo, { principal }) }),
    },
    {
      name: 'createSession',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.SESSION_CREATE,
      match: (p) => (p === '/api/v1/sessions' ? true : null),
      needsBody: true,
      probe: () => '/api/v1/sessions',
      run: async ({ repo, config, principal, body }) => createSession({
        repo, config, principal, principalOf: auth?.principalOf ?? null,
        agent: body.agent, cwd: body.cwd, message: body.text ?? body.message, model: body.model,
        effort: body.effort,
      }),
    },
    {
      name: 'creationStatus',
      method: 'GET',
      auth: 'device',
      match: (p) => /^\/api\/v1\/creations\/([0-9a-f-]{36})$/.exec(p)?.[1] ?? null,
      probe: () => '/api/v1/creations/00000000-0000-0000-0000-000000000000',
      run: async ({ match, principal, repo }) => creationStatus({ turnId: match, principal, repo }),
    },
    {
      name: 'setSessionModel',
      method: 'PATCH',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      schema: SCHEMAS.SetModel,
      match: (p) => sessionSub(p, 'model'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/model`,
      run: async ({ repo, config, match, body }) => setSessionModel({
        repo, config, key: match, model: body.model, explicit: body.explicit === true,
      }),
    },
    {
      name: 'setSessionEffort',
      method: 'PATCH',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      schema: SCHEMAS.SetEffort,
      match: (p) => sessionSub(p, 'effort'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/effort`,
      run: async ({ repo, config, match, body }) => setSessionEffort({
        repo, config, key: match, effort: body.effort, explicit: body.explicit === true,
      }),
    },
    {
      name: 'setSessionArchived',
      method: 'PATCH',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      schema: SCHEMAS.SetArchived,
      match: (p) => sessionSub(p, 'archive'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/archive`,
      run: async ({ repo, config, match, body }) => setSessionArchived({
        repo, config, key: match, archived: body.archived === true,
      }),
    },
    {
      name: 'getEvents',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'events'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/events?limit=3`,
      run: async ({ repo, match, query }) => getEvents(repo, match, {
        before: query.get('before'), after: query.get('after'), limit: query.get('limit'),
      }),
    },
    {
      name: 'getEventFull',
      method: 'GET',
      auth: 'device',
      match: (p) => {
        const m = /^\/api\/v1\/sessions\/(.+?)\/events\/(.+?)\/full$/.exec(p);
        return m ? { key: m[1], eventId: m[2] } : null;
      },
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/events/${encodeURIComponent('x#0')}/full?offset=0`,
      run: async ({ repo, match, query }) => getEventFull(repo, match.key, match.eventId, {
        offset: query.get('offset'), from: query.get('from'), to: query.get('to'),
      }),
    },
    {
      name: 'sessionState',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'state'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/state`,
      run: async ({ repo, match }) => sessionState({ repo, key: match }),
    },
    {
      name: 'streamSession',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'stream'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/stream`,
      run: async ({ repo, match, res, req, query, principal, deviceId }) => streamSession(repo, match, res, {
        resume: { header: req.headers['last-event-id'] ?? null, query: query.get('lastEventId') ?? query.get('from') },
        auth,
        deviceId,
        principalId: principal?.id ?? null,
      }),
    },
    {
      name: 'sendMessage',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      match: (p) => sessionSub(p, 'messages'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/messages`,
      run: async ({ repo, config, principal, match, body }) => sendMessage({
        repo,
        config,
        principal,
        principalOf: auth?.principalOf ?? null,
        key: match,
        message: body.text ?? body.message,
        requestId: body.requestId,
        fork: body.fork === true,
        when: body.when === 'now' || body.when === 'interrupt' ? body.when : 'auto',
      }),
    },
    {
      name: 'cancelQueued',
      method: 'DELETE',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      match: (p) => {
        const m = /^\/api\/v1\/sessions\/(.+?)\/queue\/([^/]+)$/.exec(p);
        return m ? { key: m[1], id: m[2] } : null;
      },
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/queue/probe-id`,
      run: async ({ repo, config, match }) => cancelQueued({ repo, config, key: match.key, id: match.id }),
    },
    {
      name: 'promoteQueued',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      match: (p) => {
        const m = /^\/api\/v1\/sessions\/(.+?)\/queue\/([^/]+)\/promote$/.exec(p);
        return m ? { key: m[1], id: m[2] } : null;
      },
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/queue/probe-id/promote`,
      run: async ({ repo, config, principal, match }) => promoteQueued({
        repo, config, principal, principalOf: auth?.principalOf ?? null, key: match.key, id: match.id,
      }),
    },
    {
      name: 'stopTurn',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.SESSION_STOP,
      match: (p) => {
        const m = /^\/api\/v1\/sessions\/(.+?)\/turns\/([^/]+)\/stop$/.exec(p);
        return m ? { key: m[1], turnId: m[2] } : null;
      },
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/turns/probe-turn/stop`,
      run: async ({ repo, config, match }) => stopTurn({ repo, config, key: match.key, turnId: match.turnId }),
    },
    {
      name: 'uploadFile',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.FILES_WRITE,
      match: (p) => sessionSub(p, 'uploads'),
      rawBody: true,
      preflight: ({ repo, config, principal, match }) => sessionUploadDestination({ repo, config, principal, key: match }),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/uploads?name=probe.txt`,
      run: async ({ repo, config, principal, match, raw, query }) => uploadFile({
        repo, config, principal, key: match, name: query.get('name'), bytes: raw,
      }),
    },
    {
      name: 'uploadToCwd',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.FILES_WRITE,
      match: (p) => (p === '/api/v1/uploads' ? true : null),
      rawBody: true,
      preflight: ({ config, principal, query }) => cwdUploadDestination({ config, principal, cwd: query.get('cwd') }),
      probe: () => '/api/v1/uploads?cwd=/tmp&name=probe.txt',
      run: async ({ config, principal, raw, query }) => uploadToCwd({
        config, principal, cwd: query.get('cwd'), name: query.get('name'), bytes: raw,
      }),
    },
    {
      name: 'downloadUpload',
      method: 'GET',
      auth: 'device',
      match: (p) => {
        const m = /^\/api\/v1\/sessions\/(.+?)\/uploads\/([^/]+)$/.exec(p);
        return m ? { key: m[1], name: m[2] } : null;
      },
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/uploads/probe.txt`,
      run: async ({ repo, principal, match, res }) => downloadUpload({
        repo, principal, key: match.key, name: match.name, res,
      }),
    },
    {
      name: 'listCommands',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'commands'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/commands`,
      run: async ({ repo, match, query }) => listCommands({ repo, key: match, query }),
    },
    {
      name: 'getSessionInfo',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'info'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/info`,
      run: async ({ repo, match, query }) => getSessionInfo({ repo, key: match, query }),
    },
    {
      name: 'setGoal',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      schema: SCHEMAS.SetGoal,
      match: (p) => sessionSub(p, 'goal'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/goal`,
      run: async ({ repo, config, principal, match, body }) => setGoal({
        repo, config, principal, principalOf: auth?.principalOf ?? null, key: match,
        objective: body?.objective, clear: body?.clear === true,
      }),
    },
    {
      name: 'listSessionFiles',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'files'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/files`,
      run: async ({ repo, principal, match, query }) => listSessionFiles({
        repo, principal, key: match, path: query.get('path'),
      }),
    },
    {
      name: 'downloadSessionFile',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'file'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/file?path=probe.txt`,
      run: async ({ repo, principal, match, query, res }) => downloadSessionFile({
        repo, principal, key: match, path: query.get('path'), res,
      }),
    },
    {
      name: 'answerAsk',
      method: 'POST',
      auth: 'device',
      capability: CAPABILITIES.SESSION_SEND,
      schema: SCHEMAS.AnswerAsk,
      match: (p) => sessionSub(p, 'answer'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/answer`,
      run: async ({ repo, config, match, body }) => {
        if (!repo.getSession(match)) {
          return {
            status: 404,
            body: errorBody('unknown_session', `找不到会话 ${match}。`, '返回列表刷新一次。'),
          };
        }
        return answerAsk({
          config, key: match, askId: body.askId, picked: body.picked, free: body.free,
        });
      },
    },
    {
      name: 'exportSession',
      method: 'GET',
      auth: 'device',
      match: (p) => sessionSub(p, 'export'),
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/export`,
      run: async ({ repo, match, res }) => exportSession({ repo, key: match, res }),
    },
    {
      name: 'openTerminal',
      method: 'POST',
      auth: 'local-owner',
      capability: CAPABILITIES.OWNER_TERMINAL,
      match: (p) => sessionSub(p, 'terminal'),
      needsBody: true,
      probe: (key) => `/api/v1/sessions/${encodeURIComponent(key)}/terminal`,
      run: async ({ repo, principal, req, match }) => openTerminal({
        repo,
        principal,
        req,
        key: match,
        ...(terminalLauncher ? { launcher: terminalLauncher } : {}),
      }),
    },
  ];
}

export const ROUTED_HANDLERS = [
  'health', 'capabilities', 'diagnostics', 'mintPairingCode', 'mintPairQr', 'listDevices', 'revokeDevice',
  'listSessions', 'createSession', 'creationStatus', 'getEvents',
  'sessionState', 'streamSession', 'exportSession', 'openTerminal', 'sendMessage', 'cancelQueued', 'promoteQueued', 'stopTurn', 'getEventFull',
  'pushKey', 'pushSubscribeHandler', 'pushUnsubscribeHandler', 'pushLatest',
  'listModels', 'setSessionModel', 'setSessionArchived', 'uploadFile', 'uploadToCwd', 'downloadUpload', 'browseDirs', 'makeDir', 'openDir',
  'listSessionFiles', 'downloadSessionFile',
  'readPermission', 'writePermission', 'setSessionEffort', 'answerAsk', 'getUsage', 'listCommands', 'getSessionInfo', 'setGoal',
];
