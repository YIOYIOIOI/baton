/**
 * Zero-dependency request body schema validator (§9.2, P3).
 *
 * Strict-mode clean: validates required/optional fields, types, enums, and lengths,
 * returning actionable P4 errors on mismatch.
 */

/**
 * @typedef {{
 *   type: string,
 *   required?: boolean,
 *   minLength?: number,
 *   maxLength?: number,
 *   enum?: readonly string[],
 *   pattern?: RegExp,
 * }} FieldSpec
 * @typedef {Record<string, FieldSpec>} ObjectSchema
 */

/** @type {Readonly<Record<string, ObjectSchema>>} */
export const SCHEMAS = Object.freeze({
  SendMessage: Object.freeze({
    text: { type: 'string', required: false, maxLength: 100_000 },
    message: { type: 'string', required: false, maxLength: 100_000 },
    when: { type: 'string', required: false, enum: ['auto', 'now', 'interrupt'] },
    fork: { type: 'boolean', required: false },
    requestId: { type: 'string', required: false, pattern: /^[A-Za-z0-9._:-]{1,128}$/ },
  }),
  CreateSession: Object.freeze({
    agent: { type: 'string', required: true, minLength: 1, maxLength: 32 },
    cwd: { type: 'string', required: true, minLength: 1 },
    message: { type: 'string', required: false, maxLength: 100_000 },
    text: { type: 'string', required: false, maxLength: 100_000 },
    model: { type: 'nullable_string', required: false, maxLength: 128 },
    effort: { type: 'nullable_string', required: false, maxLength: 32 },
  }),
  Pair: Object.freeze({
    code: { type: 'string', required: true, minLength: 1, maxLength: 64 },
    want: { type: 'string', required: false, enum: ['cookie', 'bearer'] },
  }),
  MintPairCode: Object.freeze({
    for: { type: 'string', required: false, maxLength: 64 },
  }),
  SetModel: Object.freeze({
    model: { type: 'nullable_string', required: false, maxLength: 128 },
    explicit: { type: 'boolean', required: false },
  }),
  SetEffort: Object.freeze({
    effort: { type: 'nullable_string', required: false, maxLength: 32 },
    explicit: { type: 'boolean', required: false },
  }),
  SetArchived: Object.freeze({
    archived: { type: 'boolean', required: true },
  }),
  WritePermission: Object.freeze({
    agent: { type: 'string', required: true, minLength: 1, maxLength: 32 },
    mode: { type: 'string', required: true, minLength: 1, maxLength: 32 },
  }),
  MakeDir: Object.freeze({
    path: { type: 'string', required: true, minLength: 1 },
  }),
  OpenDir: Object.freeze({
    path: { type: 'string', required: true, minLength: 1 },
  }),
  AnswerAsk: Object.freeze({
    askId: { type: 'string', required: false, maxLength: 128 },
    picked: { type: 'array', required: false },
    free: { type: 'nullable_string', required: false, maxLength: 10_000 },
  }),
  SetGoal: Object.freeze({
    objective: { type: 'nullable_string', required: false, maxLength: 10_000 },
    clear: { type: 'boolean', required: false },
  }),
});

/**
 * Validate a parsed JSON object against an ObjectSchema.
 *
 * @param {ObjectSchema} schema
 * @param {unknown} raw
 * @returns {{ ok: true, value: Record<string, any> } | { ok: false, code: string, field: string, message: string, fix: string }}
 */
export function validateBody(schema, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'invalid_body',
      field: '$',
      message: '请求体必须是 JSON 对象。',
      fix: '请传入合法的 JSON 对象（例如 {}）。',
    };
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  for (const [field, spec] of Object.entries(schema)) {
    const val = obj[field];
    if (val === undefined) {
      if (spec.required) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `缺少必填字段 ${field}。`,
          fix: `请在请求体中提供字段 ${field}。`,
        };
      }
      continue;
    }
    if (spec.type === 'nullable_string') {
      if (val !== null && typeof val !== 'string') {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 必须是字符串或 null。`,
          fix: `将 ${field} 改为字符串或 null 后重试。`,
        };
      }
      if (typeof val === 'string' && spec.maxLength !== undefined && val.length > spec.maxLength) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 超出长度上限（${spec.maxLength}）。`,
          fix: `缩短 ${field} 的内容后重试。`,
        };
      }
      continue;
    }
    if (spec.type === 'array') {
      if (!Array.isArray(val)) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 必须是数组。`,
          fix: `将 ${field} 改为数组格式。`,
        };
      }
      continue;
    }
    if (spec.type === 'object') {
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 必须是对象。`,
          fix: `将 ${field} 改为对象格式。`,
        };
      }
      continue;
    }
    if (typeof val !== spec.type) {
      return {
        ok: false,
        code: 'invalid_body',
        field,
        message: `字段 ${field} 类型应为 ${spec.type}。`,
        fix: `将 ${field} 改为合法的 ${spec.type} 值。`,
      };
    }
    if (typeof val === 'string') {
      if (spec.minLength !== undefined && val.length < spec.minLength) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 不能为空。`,
          fix: `填写非空的 ${field} 后重试。`,
        };
      }
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 超过上限（${spec.maxLength} 字符）。`,
          fix: `缩短 ${field} 后重试。`,
        };
      }
      if (spec.enum && !spec.enum.includes(val)) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 的值 ${JSON.stringify(val)} 无效。`,
          fix: `允许的值为：${spec.enum.join('、')}。`,
        };
      }
      if (spec.pattern && !spec.pattern.test(val)) {
        return {
          ok: false,
          code: 'invalid_body',
          field,
          message: `字段 ${field} 格式无效。`,
          fix: `请提供符合格式要求的 ${field}。`,
        };
      }
    }
  }
  return { ok: true, value: obj };
}
