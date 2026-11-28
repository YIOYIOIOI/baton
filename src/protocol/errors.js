/**
 * Centralized error code catalog (§9.4, P4).
 *
 * Single source of truth for error codes, HTTP status, i18n keys, retryability,
 * and default human-readable `message` / `fix` strings. Exported into `@baton/protocol`
 * so clients map codes cleanly while still working with server-supplied prose (P4).
 */

/**
 * @typedef {{
 *   code: string,
 *   httpStatus: number,
 *   i18nKey: string,
 *   retryable: boolean,
 *   message: string,
 *   fix: string,
 * }} ErrorCatalogEntry
 */

/** @type {Readonly<Record<string, Readonly<ErrorCatalogEntry>>>} */
export const ERROR_CATALOG = Object.freeze({
  unauthorized: Object.freeze({
    code: 'unauthorized',
    httpStatus: 401,
    i18nKey: 'err.unauthorized',
    retryable: false,
    message: '未配对或设备凭据已失效。',
    fix: '在电脑终端执行 `baton pair` 获取新配对码，重新配对即可。',
  }),
  owner_only: Object.freeze({
    code: 'owner_only',
    httpStatus: 403,
    i18nKey: 'err.owner_only',
    retryable: false,
    message: '该操作只有这台电脑的主人（owner）可以执行。',
    fix: '请以 owner 身份操作。',
  }),
  local_only: Object.freeze({
    code: 'local_only',
    httpStatus: 403,
    i18nKey: 'err.local_only',
    retryable: false,
    message: '此操作仅允许从本机直接访问，不允许经隧道或代理触发。',
    fix: '请在宿主机浏览器中直接打开本机地址再试。',
  }),
  send_disabled: Object.freeze({
    code: 'send_disabled',
    httpStatus: 403,
    i18nKey: 'err.send_disabled',
    retryable: false,
    message: '当前为只读模式，写入操作已禁用。',
    fix: '在 ~/.baton/config.json 中设 "allowSend": true，然后重启 Baton 守护进程。',
  }),
  cross_origin: Object.freeze({
    code: 'cross_origin',
    httpStatus: 403,
    i18nKey: 'err.cross_origin',
    retryable: false,
    message: '拒绝跨源写入请求。',
    fix: '请从 Baton 自己的页面直接操作。',
  }),
  bad_path: Object.freeze({
    code: 'bad_path',
    httpStatus: 400,
    i18nKey: 'err.bad_path',
    retryable: false,
    message: '请求地址包含无法解析的字符。',
    fix: '检查链接是否被截断或修改。',
  }),
  invalid_body: Object.freeze({
    code: 'invalid_body',
    httpStatus: 400,
    i18nKey: 'err.invalid_body',
    retryable: false,
    message: '请求参数格式不正确。',
    fix: '核对必填字段与类型后重试。',
  }),
  unknown_agent: Object.freeze({
    code: 'unknown_agent',
    httpStatus: 400,
    i18nKey: 'err.unknown_agent',
    retryable: false,
    message: '不支持的 agent。',
    fix: '请从 /api/v1/capabilities 返回的已注册 agent 中选择。',
  }),
  unknown_session: Object.freeze({
    code: 'unknown_session',
    httpStatus: 404,
    i18nKey: 'err.unknown_session',
    retryable: false,
    message: '找不到该会话。',
    fix: '返回会话列表刷新一次——会话文件可能已被删除或换段。',
  }),
  unknown_turn: Object.freeze({
    code: 'unknown_turn',
    httpStatus: 404,
    i18nKey: 'err.unknown_turn',
    retryable: false,
    message: '未找到指定轮次。',
    fix: '刷新会话状态后再试。',
  }),
  creation_not_found: Object.freeze({
    code: 'creation_not_found',
    httpStatus: 404,
    i18nKey: 'err.creation_not_found',
    retryable: false,
    message: '未找到这次新建请求。',
    fix: '请使用创建时返回的 statusUrl 查询。',
  }),
  api_version_removed: Object.freeze({
    code: 'api_version_removed',
    httpStatus: 404,
    i18nKey: 'err.api_version_removed',
    retryable: false,
    message: '旧版 /api/* 接口已在 Baton v0.3 移除。',
    fix: '请刷新页面或重新加载 PWA 以切换到新版 /api/v1/* 界面。',
  }),
  not_found: Object.freeze({
    code: 'not_found',
    httpStatus: 404,
    i18nKey: 'err.not_found',
    retryable: false,
    message: '请求的端点不存在。',
    fix: '请刷新页面或检查 /api/v1/ 路径与方法。',
  }),
  cursor_stale: Object.freeze({
    code: 'cursor_stale',
    httpStatus: 409,
    i18nKey: 'err.cursor_stale',
    retryable: true,
    message: '续传游标已失效（会话文件已替换或截断）。',
    fix: '请使用响应中的最新 cursor 重新拉取历史窗口。',
  }),
  request_id_conflict: Object.freeze({
    code: 'request_id_conflict',
    httpStatus: 409,
    i18nKey: 'err.request_id_conflict',
    retryable: false,
    message: '这条发送标识已经用于不同的消息。',
    fix: '新消息请使用新的请求标识。',
  }),
  stop_unavailable: Object.freeze({
    code: 'stop_unavailable',
    httpStatus: 409,
    i18nKey: 'err.stop_unavailable',
    retryable: false,
    message: '当前轮次由桌面端控制，Baton 无法直接停止。',
    fix: '请在桌面端停止，或选择普通排队等待本轮结束。',
  }),
  rate_limited: Object.freeze({
    code: 'rate_limited',
    httpStatus: 429,
    i18nKey: 'err.rate_limited',
    retryable: true,
    message: '请求过于频繁。',
    fix: '稍等片刻后重试。',
  }),
  too_many_streams: Object.freeze({
    code: 'too_many_streams',
    httpStatus: 429,
    i18nKey: 'err.too_many_streams',
    retryable: true,
    message: '该会话的实时连接数已达到上限。',
    fix: '关闭多余的标签页或客户端窗口后再试。',
  }),
  queue_full: Object.freeze({
    code: 'queue_full',
    httpStatus: 429,
    i18nKey: 'err.queue_full',
    retryable: true,
    message: '排队消息数量或体积已达上限。',
    fix: '等待当前队列发出或撤回多余排队消息后重试。',
  }),
  missing_credentials: Object.freeze({
    code: 'missing_credentials',
    httpStatus: 503,
    i18nKey: 'err.missing_credentials',
    retryable: true,
    message: '缺少 agent 认证凭据。',
    fix: '请配置对应环境变量或在宿主机完成 CLI 登录后重试。',
  }),
  shutting_down: Object.freeze({
    code: 'shutting_down',
    httpStatus: 503,
    i18nKey: 'err.shutting_down',
    retryable: true,
    message: 'Baton 守护进程正在关闭。',
    fix: '等待重启完成后重新连接。',
  }),
  internal_error: Object.freeze({
    code: 'internal_error',
    httpStatus: 500,
    i18nKey: 'err.internal_error',
    retryable: true,
    message: '服务端出了一个没预料到的错。',
    fix: '再试一次；还不行的话运行 `baton doctor --bundle` 导出诊断包排查。',
  }),
});

/**
 * Look up catalog metadata for an error code.
 * @param {string} code
 * @returns {Readonly<ErrorCatalogEntry> | null}
 */
export function errorEntry(code) {
  return Object.hasOwn(ERROR_CATALOG, code) ? ERROR_CATALOG[code] : null;
}

/**
 * Construct canonical P4 wire error envelope `{ error: { code, message, fix } }`.
 * Falls back to ERROR_CATALOG defaults when `message` or `fix` is omitted.
 *
 * @param {string} code
 * @param {string} [message]
 * @param {string} [fix]
 * @param {Record<string, unknown>} [extra]
 */
export function errorBody(code, message, fix, extra = undefined) {
  const entry = errorEntry(code);
  return {
    error: {
      code,
      message: message ?? entry?.message ?? code,
      fix: fix ?? entry?.fix ?? '请检查参数后重试。',
      ...(entry ? { retryable: entry.retryable } : {}),
      ...extra,
    },
  };
}
