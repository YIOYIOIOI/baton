/**
 * Codex AgentAdapter (§7.1, §7.2, §7.5, §5.3).
 */

import fs from 'node:fs';
import os from 'node:os';
import { CODEX_ROOT, codexRolloutFiles } from '../../providers.js';
import { codexEvents, codexFirstUserText, codexHead } from '../../codex.js';
import { applyCodex, fileEdits } from '../../sessioninfo.js';
import { readHead, readTail, parseLines } from '../../jsonl.js';
import { buildCodexArgs, buildCodexNewArgs } from '../../agent/args.js';
import { summarizeTurn } from '../../agent/adapt.js';
import { buildInteractiveAgentCommand } from '../../agent/terminal.js';
import { runBuffered } from '../../agent/spawn.js';
import { codexCatalog } from '../../agent/catalog.js';
import { codexRateLimitsLive, latestCodexUsage } from '../../usage.js';
import { codexCommands } from '../../agent/commands.js';
import { readCodexGoal, setCodexGoal, clearCodexGoal } from '../../agent/codexGoal.js';
import { spawnSupervised } from '../../infra/process/supervisor.js';
import { statFileIdentity } from '../../infra/fs/follower.js';
import { checkVersionFingerprint } from '../registry.js';

export const CODEX_TESTED_VERSIONS = Object.freeze(['0.164', '0.165', '0.166', '0.167', '0.168', '0.169']);

export const CODEX_PERMISSIONS = Object.freeze([
  {
    id: 'default',
    label: '默认',
    body: '跟这台电脑上 Codex 自己的设置走。要用到沙箱。',
    flags: [],
    danger: false,
    needsSandbox: true,
  },
  {
    id: 'read',
    label: '只读',
    body: '能看不能动。写盘和联网都被沙箱挡住——Claude 那边没有对应的一档。',
    flags: ['--sandbox', 'read-only'],
    danger: false,
    needsSandbox: true,
  },
  {
    id: 'edits',
    label: '只能写工作区',
    body: '可以改文件、跑命令，但写入被锁在工作目录里，出不去。',
    flags: ['--sandbox', 'workspace-write'],
    danger: false,
    needsSandbox: true,
  },
  {
    id: 'bypass',
    label: '全部放行',
    body: '不再询问任何操作，也不沙箱化。包括跑命令、删文件、联网。',
    flags: ['--dangerously-bypass-approvals-and-sandbox'],
    danger: true,
    needsSandbox: false,
  },
]);

/**
 * Derive recovery outcome for an orphaned/restarted Codex turn (§5.3).
 * Per §5.3 & P8: until we can correlate per-turn Codex `turn_id` with rollout `task_complete`,
 * presence of `task_complete` in the rollout tail yields `detached` (derived: true), else `interrupted`.
 *
 * @param {{ file?: string | null }} turnRecord
 */
export async function recoverCodexTurn(turnRecord) {
  if (!turnRecord?.file || !fs.existsSync(turnRecord.file)) {
    return { outcome: 'interrupted', derived: true, evidence: 'transcript_missing' };
  }
  try {
    const records = parseLines(readTail(turnRecord.file, 256 * 1024).lines);
    const hasTaskComplete = records.some(
      (r) => r?.type === 'event_msg' && r?.payload?.type === 'task_complete',
    );
    if (hasTaskComplete) {
      return { outcome: 'detached', derived: true, evidence: 'rollout_task_complete' };
    }
  } catch {
    // unreadable -> interrupted
  }
  return { outcome: 'interrupted', derived: true, evidence: 'no_terminal_evidence' };
}

/** @type {Map<string, { at: number, result: any }>} */
const doctorCache = new Map();
const DOCTOR_TTL_MS = 5 * 60_000;

export function createCodexAdapter({ root = CODEX_ROOT, home = os.homedir(), env = process.env } = {}) {
  return {
    id: 'codex',
    displayName: 'Codex',
    testedVersions: CODEX_TESTED_VERSIONS,
    permissions: CODEX_PERMISSIONS,

    capabilities() {
      return {
        stop: true,
        ask: false,
        hostProbe: false,
        fork: true,
        handoff: true,
        goal: { supported: true, driver: 'baton' },
        effort: true,
        mentionSigil: '$',
        titleTier1: true,
        usage: true,
        terminal: true,
      };
    },

    discovery: {
      roots() { return [{ kind: 'dir', path: root }]; },
      async listMembers() { return codexRolloutFiles({ root }); },
      head(ref) {
        const records = parseLines(readHead(ref.file).lines);
        return { ...codexHead(records), parentId: null, firstUserText: codexFirstUserText(ref.file) };
      },
      tail() { return { customTitle: null, lastTs: null }; },
      lineage(ref) { return { parentId: null, providerId: ref.providerId }; },
      isHidden(_ref, head) {
        const src = head?.threadSource ?? null;
        return src !== null && src !== 'user';
      },
    },

    transcript: {
      locate(ref) {
        const id = statFileIdentity(ref.file);
        return { file: ref.file, fileId: id?.fileId ?? null, size: id?.size ?? 0 };
      },
      normalize(record, anchor) {
        const list = Array.isArray(record) ? record : [record];
        return codexEvents(list).map((ev) => (anchor?.offset !== undefined ? { ...ev, offset: anchor.offset } : ev));
      },
      info: { apply: applyCodex },
      async fileEdits(ref) { return fileEdits(ref); },
    },

    runner: {
      plan(intent) {
        const args = intent.isNew
          ? buildCodexNewArgs({
            model: intent.model,
            permissionMode: intent.permissionMode,
            effort: intent.effort,
          })
          : buildCodexArgs({
            threadId: intent.providerId,
            fork: intent.fork,
            model: intent.model,
            permissionMode: intent.permissionMode,
            effort: intent.effort,
          });
        return {
          ok: true,
          command: 'codex',
          args,
          cwd: intent.cwd,
          message: intent.text ?? intent.message ?? '',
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
          summarize: (raw) => summarizeTurn('codex', raw.lines, raw.stderr),
        });
      },

      /** Extract thread_id from stdout `thread.started` event for single-session landing (§5.4). */
      expectedSession(_plan, ev) {
        if (!ev) return null;
        if (ev.type === 'line' && typeof ev.line === 'string') {
          try {
            const j = JSON.parse(ev.line);
            if (j?.type === 'thread.started' && typeof j.thread_id === 'string') {
              return { agent: 'codex', providerId: j.thread_id };
            }
          } catch {
            return null;
          }
        }
        if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
          return { agent: 'codex', providerId: ev.thread_id };
        }
        return null;
      },

      recover: recoverCodexTurn,
    },

    catalog: {
      models: (o) => codexCatalog(o),
    },

    usage: {
      read: async (o) => {
        try { return await codexRateLimitsLive(o); }
        catch { return latestCodexUsage({ home, ...o }); }
      },
    },

    commands: {
      list: (cwd) => codexCommands({ cwd }),
    },

    goal: {
      driver: /** @type {'baton'} */ ('baton'),
      read: (ref) => readCodexGoal(typeof ref === 'string' ? ref : ref.providerId),
      set: (ref, objective) => setCodexGoal({ threadId: typeof ref === 'string' ? ref : ref.providerId, objective }),
      clear: (ref) => clearCodexGoal({ threadId: typeof ref === 'string' ? ref : ref.providerId }),
    },

    terminal: {
      interactiveArgv(ref, prefs) {
        return buildInteractiveAgentCommand({
          member: { ...ref, agent: 'codex' },
          permissionMode: prefs?.permissionMode ?? 'default',
          model: prefs?.model ?? null,
          effort: prefs?.effort ?? null,
        });
      },
    },

    async doctor({ force = false, probe = null } = {}) {
      if (!probe && process.env.BATON_NO_CLI_PROBES === '1') {
        return {
          agent: 'codex',
          available: false,
          version: null,
          degraded: null,
          testedVersions: [...CODEX_TESTED_VERSIONS],
        };
      }
      const hit = doctorCache.get('codex');
      if (!force && hit && Date.now() - hit.at < DOCTOR_TTL_MS) return hit.result;
      let rawVersion = null;
      let available = false;
      try {
        const r = probe
          ? await probe('codex')
          : await runBuffered('codex', ['--version'], { timeoutMs: 3000 });
        available = Boolean(r?.ok ?? r?.code === 0);
        rawVersion = r?.version ?? (r?.stdout || r?.stderr || '').trim().split(/\r?\n/)[0] ?? null;
      } catch {
        available = false;
      }
      const fp = checkVersionFingerprint(rawVersion, CODEX_TESTED_VERSIONS);
      const result = {
        agent: 'codex',
        available,
        version: fp.version,
        degraded: fp.degraded,
        testedVersions: [...CODEX_TESTED_VERSIONS],
      };
      doctorCache.set('codex', { at: Date.now(), result });
      return result;
    },
  };
}
