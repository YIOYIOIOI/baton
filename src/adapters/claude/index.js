/**
 * Claude Code AgentAdapter (§7.1, §7.2, §7.5, §5.3).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLAUDE_ROOT, claudeSessionFiles, encodeKey } from '../../providers.js';
import { claudeEvents, claudeFirstUserText, claudeHead, claudeTail } from '../../claude.js';
import { applyClaude, fileEdits } from '../../sessioninfo.js';
import { readHead, readTail, parseLines } from '../../jsonl.js';
import { buildClaudeArgs, buildClaudeNewArgs } from '../../agent/args.js';
import { summarizeTurn } from '../../agent/adapt.js';
import { missingCredentials, CREDENTIAL_FIX } from '../../agent/preflight.js';
import { buildInteractiveAgentCommand } from '../../agent/terminal.js';
import { runBuffered } from '../../agent/spawn.js';
import { claudeUsage } from '../../usage.js';
import { claudeCommands } from '../../agent/commands.js';
import { claudeDefaults } from '../../agent/defaults.js';
import { spawnSupervised } from '../../infra/process/supervisor.js';
import { statFileIdentity } from '../../infra/fs/follower.js';
import { CLAUDE_SESSIONS_DIR, pidAlive } from '../../runtime/live.js';
import { checkVersionFingerprint } from '../registry.js';

export const CLAUDE_TESTED_VERSIONS = Object.freeze(['2.0.', '2.1.']);

export const CLAUDE_PERMISSIONS = Object.freeze([
  {
    id: 'default',
    label: '默认',
    body: '能读代码、能回答，但改文件和跑命令都会被拒绝。',
    flags: [],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'plan',
    label: '只出方案',
    body: '只给方案，一个字都不改。适合在手机上先问「该怎么做」。',
    flags: ['--permission-mode', 'plan'],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'edits',
    label: '放行改文件',
    body: '改文件不再询问。跑命令仍然会被拒绝。',
    flags: ['--permission-mode', 'acceptEdits'],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'bypass',
    label: '全部放行',
    body: '不再询问任何操作，包括跑命令、删文件、联网。',
    flags: ['--dangerously-skip-permissions'],
    danger: true,
    needsSandbox: false,
  },
]);

/**
 * Derive recovery outcome for an orphaned/restarted Claude turn (§5.3).
 * Claude transcripts carry no explicit terminal record, so if the tail shows an
 * assistant reply after a user record with no `is_api_error_message`, return `detached`
 * (never over-claiming `ok`); otherwise return `interrupted`.
 *
 * @param {{ file?: string | null, prompt?: string | null, startedAt?: number }} turnRecord
 */
export async function recoverClaudeTurn(turnRecord) {
  if (!turnRecord?.file || !fs.existsSync(turnRecord.file)) {
    return { outcome: 'interrupted', derived: true, evidence: 'transcript_missing' };
  }
  try {
    const records = parseLines(readTail(turnRecord.file, 256 * 1024).lines);
    let sawUser = false;
    let sawCleanAssistant = false;
    for (const r of records) {
      if (r?.type === 'user') {
        sawUser = true;
        sawCleanAssistant = false;
      } else if (sawUser && r?.type === 'assistant') {
        if (r.isApiErrorMessage || r.is_api_error_message) {
          sawCleanAssistant = false;
        } else {
          sawCleanAssistant = true;
        }
      }
    }
    if (sawCleanAssistant) {
      return { outcome: 'detached', derived: true, evidence: 'assistant_reply_after_user' };
    }
  } catch {
    // unreadable transcript -> interrupted
  }
  return { outcome: 'interrupted', derived: true, evidence: 'no_terminal_evidence' };
}

/**
 * Probe live Claude CLI sessions from `~/.claude/sessions/<pid>.json` (§6.5).
 */
export function probeClaudeHost({ dir = CLAUDE_SESSIONS_DIR, alive = pidAlive } = {}) {
  const RANK = { waiting: 1, busy: 2 };
  /** @type {Map<string, 'busy' | 'waiting'>} */
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    const state = raw?.status === 'busy' ? 'busy' : (raw?.status === 'waiting' ? 'waiting' : null);
    if (!state || !Number.isInteger(raw.pid) || raw.pid <= 0 || !alive(raw.pid)) continue;
    const ids = [];
    if (typeof raw.sessionId === 'string' && raw.sessionId) ids.push(raw.sessionId);
    if (typeof raw.hostSessionId === 'string' && raw.hostSessionId.startsWith('local_')) {
      ids.push(raw.hostSessionId.slice('local_'.length));
    }
    for (const id of ids) {
      const had = out.get(id);
      if (!had || RANK[state] > RANK[had]) out.set(id, state);
    }
  }
  return out;
}

/**
 * Compute Claude's project slug directory for a given cwd (matches Claude CLI convention).
 * @param {string} cwd
 */
export function claudeProjectSlug(cwd) {
  return String(cwd ?? '').replace(/[:\\/]/g, '-');
}

/** @type {Map<string, { at: number, result: any }>} */
const doctorCache = new Map();
const DOCTOR_TTL_MS = 5 * 60_000;

export function createClaudeAdapter({ root = CLAUDE_ROOT, home = os.homedir(), env = process.env } = {}) {
  return {
    id: 'claude',
    displayName: 'Claude Code',
    testedVersions: CLAUDE_TESTED_VERSIONS,
    permissions: CLAUDE_PERMISSIONS,

    capabilities() {
      return {
        stop: true,
        ask: true,
        hostProbe: true,
        fork: true,
        handoff: true,
        goal: { supported: true, driver: 'agent' },
        effort: true,
        mentionSigil: '/',
        titleTier1: true,
        usage: true,
        terminal: true,
      };
    },

    discovery: {
      roots() { return [{ kind: 'dir', path: root }]; },
      async listMembers() { return claudeSessionFiles({ root }); },
      head(ref) {
        const records = parseLines(readHead(ref.file).lines);
        return { ...claudeHead(records, ref.providerId), firstUserText: claudeFirstUserText(records) };
      },
      tail(ref) {
        return claudeTail(parseLines(readTail(ref.file).lines));
      },
      lineage(ref, head) {
        return { parentId: head?.parentId ?? null, providerId: ref.providerId };
      },
      isHidden(_ref, _head) { return false; },
    },

    transcript: {
      locate(ref) {
        const id = statFileIdentity(ref.file);
        return { file: ref.file, fileId: id?.fileId ?? null, size: id?.size ?? 0 };
      },
      normalize(record, anchor) {
        const list = Array.isArray(record) ? record : [record];
        return claudeEvents(list).map((ev) => (anchor?.offset !== undefined ? { ...ev, offset: anchor.offset } : ev));
      },
      info: { apply: applyClaude },
      async fileEdits(ref) { return fileEdits(ref); },
    },

    runner: {
      plan(intent, ctx = {}) {
        const missing = missingCredentials('claude', ctx.env ?? env);
        if (missing) {
          return {
            ok: false,
            code: 'missing_credentials',
            httpStatus: 503,
            message: `缺少环境变量 ${missing}，claude 无法认证。`,
            fix: CREDENTIAL_FIX,
            transient: true,
          };
        }
        const args = intent.isNew
          ? buildClaudeNewArgs({
            sessionId: intent.sessionId,
            model: intent.model,
            permissionMode: intent.permissionMode,
            effort: intent.effort,
          })
          : buildClaudeArgs({
            sessionId: intent.providerId,
            fork: intent.fork,
            model: intent.model,
            permissionMode: intent.permissionMode,
            effort: intent.effort,
            ask: intent.ask,
          });
        return {
          ok: true,
          command: 'claude',
          args,
          cwd: intent.cwd,
          message: intent.text ?? intent.message ?? '',
          sessionId: intent.sessionId ?? intent.providerId ?? null,
          channel: 'cli',
        };
      },

      launch(plan, opts = {}) {
        return spawnSupervised({
          command: plan.command,
          args: plan.args,
          cwd: plan.cwd,
          message: plan.message,
          env: opts.env ?? env,
          detachable: opts.detachable ?? false,
          channel: 'cli',
          summarize: (raw) => summarizeTurn('claude', raw.lines, raw.stderr),
        });
      },

      /** Single-path expected session locator for newly created Claude sessions (§5.4). */
      expectedSession(plan) {
        if (!plan?.sessionId || !plan?.cwd) return null;
        const rel = `${claudeProjectSlug(plan.cwd)}/${plan.sessionId}.jsonl`;
        return {
          agent: 'claude',
          providerId: plan.sessionId,
          key: encodeKey('claude', rel),
          file: path.join(root, rel),
        };
      },

      recover: recoverClaudeTurn,
    },

    host: {
      probe: () => Promise.resolve(probeClaudeHost()),
    },

    catalog: {
      defaults: () => claudeDefaults(),
    },

    usage: {
      read: (o) => claudeUsage({ home, env, ...o }),
    },

    commands: {
      list: (cwd) => claudeCommands({ cwd }),
    },

    goal: {
      driver: /** @type {'agent'} */ ('agent'),
      async read() { return null; },
      async set() {},
      async clear() {},
    },

    terminal: {
      interactiveArgv(ref, prefs) {
        return buildInteractiveAgentCommand({
          member: { ...ref, agent: 'claude' },
          permissionMode: prefs?.permissionMode ?? 'default',
          model: prefs?.model ?? null,
          effort: prefs?.effort ?? null,
        });
      },
    },

    async doctor({ force = false, probe = null } = {}) {
      if (!probe && process.env.BATON_NO_CLI_PROBES === '1') {
        return {
          agent: 'claude',
          available: false,
          version: null,
          degraded: null,
          testedVersions: [...CLAUDE_TESTED_VERSIONS],
        };
      }
      const cacheKey = 'claude';
      const hit = doctorCache.get(cacheKey);
      if (!force && hit && Date.now() - hit.at < DOCTOR_TTL_MS) return hit.result;
      let rawVersion = null;
      let available = false;
      try {
        const r = probe
          ? await probe('claude')
          : await runBuffered('claude', ['--version'], { timeoutMs: 3000 });
        available = Boolean(r?.ok ?? r?.code === 0);
        rawVersion = r?.version ?? (r?.stdout || r?.stderr || '').trim().split(/\r?\n/)[0] ?? null;
      } catch {
        available = false;
      }
      const fp = checkVersionFingerprint(rawVersion, CLAUDE_TESTED_VERSIONS);
      const result = {
        agent: 'claude',
        available,
        version: fp.version,
        degraded: fp.degraded,
        testedVersions: [...CLAUDE_TESTED_VERSIONS],
      };
      doctorCache.set(cacheKey, { at: Date.now(), result });
      return result;
    },
  };
}
