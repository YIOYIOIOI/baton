/**
 * Antigravity AgentAdapter (§7.1, §7.2, §7.4, §7.5, §5.3).
 */

import fs from 'node:fs';
import os from 'node:os';
import { antigravityApp, antigravityEvents, antigravityFirstUserText, antigravityHead, antigravityTail, GEMINI_ROOT } from '../../antigravity.js';
import { antigravitySessionFiles } from '../../providers.js';
import { applyAntigravity, fileEdits } from '../../sessioninfo.js';
import { readHead, readTail, parseLines } from '../../jsonl.js';
import { runAntigravityTurn } from '../../agent/antigravityRun.js';
import { agyLaunch } from '../../agent/agy.js';
import { buildInteractiveAgentCommand } from '../../agent/terminal.js';
import { runBuffered } from '../../agent/spawn.js';
import { antigravityCatalog } from '../../agent/catalog.js';
import { antigravityUsage } from '../../usage.js';
import { antigravityCommands } from '../../agent/commands.js';
import { createEventStream } from '../../infra/process/supervisor.js';
import { statFileIdentity } from '../../infra/fs/follower.js';
import { checkVersionFingerprint } from '../registry.js';
import { selectAntigravityChannel } from './select.js';

export const ANTIGRAVITY_TESTED_VERSIONS = Object.freeze(['1.']);

export const ANTIGRAVITY_PERMISSIONS = Object.freeze([
  {
    id: 'default',
    label: '默认',
    body: '跟随 Antigravity 当前工作区的默认审批策略。',
    flags: [],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'plan',
    label: '只出方案',
    body: '只分析代码并给出方案，不直接改写工作区文件。',
    flags: ['--mode', 'plan'],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'edits',
    label: '放行改文件',
    body: '直接修改工作区文件，高风险终端命令仍受审批策略约束。',
    flags: ['--mode', 'accept-edits'],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'auto',
    label: '自动执行',
    body: '自动放行改文件与常规安全命令，仅在高风险操作前询问。',
    flags: ['--mode', 'auto'],
    danger: false,
    needsSandbox: false,
  },
  {
    id: 'bypass',
    label: '全部放行',
    body: '跳过所有工具与终端命令审批，请谨慎开启。',
    flags: ['--dangerously-skip-permissions'],
    danger: true,
    needsSandbox: false,
  },
]);

/**
 * Derive recovery outcome for an orphaned/restarted Antigravity turn (§5.3).
 * Checks summary DB status == CASCADE_RUN_STATUS_IDLE AND transcript tail contains PLANNER_RESPONSE -> `detached`;
 * otherwise `interrupted`.
 *
 * @param {{ file?: string | null, providerId?: string | null }} turnRecord
 * @param {{ geminiRoot?: string | null }} [opts]
 */
export async function recoverAntigravityTurn(turnRecord, { geminiRoot = GEMINI_ROOT } = {}) {
  if (!turnRecord?.file || !fs.existsSync(turnRecord.file)) {
    return { outcome: 'interrupted', derived: true, evidence: 'transcript_missing' };
  }
  try {
    let summaryIdle = true;
    if (geminiRoot && turnRecord.providerId) {
      const { summaries } = antigravityApp({ root: geminiRoot });
      const row = summaries.get(turnRecord.providerId);
      if (row) summaryIdle = row.status === 'CASCADE_RUN_STATUS_IDLE';
    }
    const records = parseLines(readTail(turnRecord.file, 256 * 1024).lines);
    const hasPlannerResponse = records.some((r) => r?.type === 'PLANNER_RESPONSE');
    if (summaryIdle && hasPlannerResponse) {
      return { outcome: 'detached', derived: true, evidence: 'idle_and_planner_response' };
    }
  } catch {
    // unreadable -> interrupted
  }
  return { outcome: 'interrupted', derived: true, evidence: 'no_terminal_evidence' };
}

/**
 * Probe live Antigravity conversations from `conversation_summaries.db` (§6.5).
 */
export function probeAntigravityHost({ geminiRoot = GEMINI_ROOT, now = Date.now() } = {}) {
  /** @type {Map<string, 'busy' | 'waiting'>} */
  const out = new Map();
  if (!geminiRoot) return out;
  const { summaries } = antigravityApp({ root: geminiRoot });
  for (const [id, s] of summaries) {
    if (s.nestingDepth > 0 || s.killed) continue;
    if (s.lastModifiedMs && now - s.lastModifiedMs > 30 * 60_000) continue;
    const state = s.status === 'CASCADE_RUN_STATUS_RUNNING'
      ? 'busy'
      : (s.status && /WAITING/i.test(s.status) ? 'waiting' : null);
    if (state) out.set(id, state);
  }
  return out;
}

/** @type {Map<string, { at: number, result: any }>} */
const doctorCache = new Map();
const DOCTOR_TTL_MS = 5 * 60_000;

export function createAntigravityAdapter({ root = GEMINI_ROOT, home = os.homedir(), env = process.env } = {}) {
  return {
    id: 'antigravity',
    displayName: 'Antigravity',
    testedVersions: ANTIGRAVITY_TESTED_VERSIONS,
    permissions: ANTIGRAVITY_PERMISSIONS,

    capabilities() {
      return {
        stop: true,
        ask: false,
        hostProbe: true,
        fork: false,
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
      roots() { return root ? [{ kind: 'dir', path: root }] : []; },
      async listMembers() { return root ? antigravitySessionFiles({ root }) : []; },
      head(ref) {
        const records = parseLines(readHead(ref.file).lines);
        return { ...antigravityHead(records), firstUserText: antigravityFirstUserText(records) };
      },
      tail(ref) {
        return { customTitle: null, ...antigravityTail(parseLines(readTail(ref.file).lines)) };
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
        return antigravityEvents(list).map((ev) => (anchor?.offset !== undefined ? { ...ev, offset: anchor.offset } : ev));
      },
      info: { apply: applyAntigravity },
      async fileEdits(ref) { return fileEdits(ref); },
    },

    runner: {
      selectChannel: selectAntigravityChannel,

      plan(intent, ctx = {}) {
        const sel = selectAntigravityChannel({
          product: intent.product ?? 'antigravity',
          permissionMode: intent.permissionMode ?? 'default',
          model: intent.model ?? null,
          effort: intent.effort ?? null,
          bridgeLive: Boolean(ctx.bridgeLive),
          agyAvailable: Boolean(ctx.agyAvailable ?? agyLaunch({ env: ctx.env ?? env, home })),
        });
        if (!sel.channel) {
          return {
            ok: false,
            code: 'channel_unavailable',
            httpStatus: 503,
            message: '当前没有可用的 Antigravity 执行通道（桌面桥接离线且未检测到 agy CLI）。',
            fix: '请打开 Antigravity 桌面端或安装 agy CLI 后重试。',
            transient: true,
          };
        }
        return {
          ok: true,
          channel: sel.channel,
          reason: sel.reason,
          member: intent.member ?? { agent: 'antigravity', providerId: intent.providerId, cwd: intent.cwd },
          message: intent.text ?? intent.message ?? '',
          model: intent.model ?? null,
          effort: intent.effort ?? null,
          permissionMode: intent.permissionMode ?? 'default',
          isNew: Boolean(intent.isNew),
        };
      },

      launch(plan) {
        const stream = createEventStream();
        const idRes = Promise.withResolvers();
        let activeHandle = null;
        let idResolved = false;

        const done = runAntigravityTurn({
          member: plan.member,
          message: plan.message,
          model: plan.model,
          effort: plan.effort,
          permissionMode: plan.permissionMode,
          isNew: plan.isNew,
          onStart: (h) => {
            activeHandle = h;
            if (h.canStop === false) {
              if (!idResolved) { idResolved = true; idRes.resolve(null); }
              stream.push({
                type: 'progress',
                subState: 'monitored',
                canStop: false,
                evidence: h.monitor ? { monitor: h.monitor } : null,
              });
            } else if (typeof h.onPid === 'function') {
              h.onPid((pid, birth) => {
                const id = { pid, birth: birth ?? null, pgid: process.platform !== 'win32' ? pid : null };
                if (!idResolved) { idResolved = true; idRes.resolve(id); }
                stream.push({ type: 'started', identity: id, channel: plan.channel, canStop: true });
              });
            }
          },
          onLine: (line) => {
            stream.push({ type: 'line', line });
          },
        }).then((r) => {
          if (!idResolved) { idResolved = true; idRes.resolve(null); }
          stream.close();
          const s = r.summary ?? {};
          return {
            outcome: s.status ?? (r.code === 0 ? 'ok' : 'failed'),
            status: s.status ?? (r.code === 0 ? 'ok' : 'failed'),
            error: s.error ?? null,
            tokens: s.tokens ?? null,
            eventCount: s.eventCount ?? 0,
          };
        }).catch((err) => {
          if (!idResolved) { idResolved = true; idRes.resolve(null); }
          stream.close();
          return { outcome: 'failed', status: 'failed', error: err instanceof Error ? err.message : String(err), tokens: null, eventCount: 0 };
        });

        return {
          channel: plan.channel,
          canStop: plan.channel !== 'bridge',
          identity: idRes.promise,
          events: stream.iterable,
          done,
          async stop() {
            if (activeHandle?.canStop === false) {
              return { ok: false, code: 'desktop_control' };
            }
            activeHandle?.kill?.();
            return { ok: true };
          },
        };
      },

      expectedSession(_plan, ev) {
        if (!ev) return null;
        if (ev.type === 'line' && typeof ev.line === 'string') {
          try {
            const j = JSON.parse(ev.line);
            const cid = j?.conversation_id ?? j?.init?.conversation_id;
            if (cid) {
              return { agent: 'antigravity', providerId: String(cid), ...(j.key ? { key: String(j.key) } : {}) };
            }
          } catch {
            return null;
          }
        }
        return null;
      },

      recover: (turnRecord) => recoverAntigravityTurn(turnRecord, { geminiRoot: root }),
    },

    host: {
      probe: () => Promise.resolve(probeAntigravityHost({ geminiRoot: root })),
    },

    catalog: {
      models: (o) => antigravityCatalog(o),
    },

    usage: {
      read: (o) => antigravityUsage(o),
    },

    commands: {
      list: (cwd) => antigravityCommands({ cwd, home }),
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
          member: { ...ref, agent: 'antigravity' },
          permissionMode: prefs?.permissionMode ?? 'default',
          model: prefs?.model ?? null,
          effort: prefs?.effort ?? null,
        });
      },
    },

    async doctor({ force = false, probe = null } = {}) {
      if (!probe && process.env.BATON_NO_CLI_PROBES === '1') {
        return {
          agent: 'antigravity',
          available: false,
          version: null,
          degraded: null,
          testedVersions: [...ANTIGRAVITY_TESTED_VERSIONS],
        };
      }
      const hit = doctorCache.get('antigravity');
      if (!force && hit && Date.now() - hit.at < DOCTOR_TTL_MS) return hit.result;
      const runtime = agyLaunch({ env, home });
      let rawVersion = null;
      let available = false;
      try {
        const r = probe
          ? await probe('agy', runtime)
          : (runtime ? await runBuffered(runtime.file, ['--version'], { timeoutMs: 3000, runtime }) : { code: 1 });
        available = Boolean(r?.ok ?? r?.code === 0);
        rawVersion = r?.version ?? (r?.stdout || r?.stderr || '').trim().split(/\r?\n/)[0] ?? null;
      } catch {
        available = false;
      }
      const fp = checkVersionFingerprint(rawVersion, ANTIGRAVITY_TESTED_VERSIONS);
      const result = {
        agent: 'antigravity',
        available,
        version: fp.version,
        degraded: fp.degraded,
        testedVersions: [...ANTIGRAVITY_TESTED_VERSIONS],
      };
      doctorCache.set('antigravity', { at: Date.now(), result });
      return result;
    },
  };
}
