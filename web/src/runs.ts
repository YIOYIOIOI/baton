import type { Ev } from './api';
import {
  beadOf as coreBeadOf,
  coerce,
  commandOf,
  doingOf as coreDoingOf,
  filesOf,
  groupEvents,
  kindOf as coreKindOf,
  shortPath,
  summarizeTools,
  webQuery,
  type Bead,
  type ToolKind,
} from '@baton/client-core';
import { pathOf, peekOf } from './tools.ts';

/**
 * 会话里「一段活」：分段、工具归类、折叠行摘要、运行状态由 `@baton/client-core` 提供统一真源。
 * 这里保留桌面端单行摘要 `peekFor`（依赖 `./tools.ts` 的结构化视图）与强类型别名。
 */

export type ToolCall = Extract<Ev, { kind: 'tool_call' }>;
export type ToolResult = Extract<Ev, { kind: 'tool_result' }>;
export type Thinking = Extract<Ev, { kind: 'thinking' }>;
export type Tool = { id: string; call: ToolCall; result?: ToolResult };
export type Step = { t: 'tool'; tool: Tool } | { t: 'think'; ev: Thinking };
export type Run = { t: 'run'; id: string; steps: Step[] };
export type Item = { t: 'ev'; ev: Ev } | Run;
export type Kind = ToolKind;
export type { Bead };

export function group(events: Ev[]): Item[] {
  return groupEvents(events) as Item[];
}

export function kindOf(name: string | null | undefined, input: unknown): Kind {
  return coreKindOf(name, input);
}

export function beadOf(kind: Kind): Bead {
  return coreBeadOf(kind);
}

export function summarize(tools: Tool[], locale: 'en' | 'zh' = 'zh'): string {
  return summarizeTools(tools, locale);
}

export function doingOf(events: Ev[]): string | null {
  return coreDoingOf(events);
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 120 ? `${t.slice(0, 120)}…` : t;
}

export function peekFor(name: string | null | undefined, input: unknown): { text: string; path: string | null } {
  if (typeof coerce(input) === 'string') {
    const kind = kindOf(name, input);
    if (kind === 'read' || kind === 'edit') {
      const files = filesOf(name, input);
      if (files.length) {
        const first = shortPath(files[0]);
        return { text: files.length > 1 ? `${first} 等 ${files.length} 个文件` : first, path: files[0] };
      }
    }
    const got = kind === 'shell' ? commandOf(name, input) : kind === 'web' ? webQuery(name, input, null) : null;
    if (got) return { text: oneLine(got), path: null };
  }
  return { text: peekOf(name, input), path: pathOf(input) };
}
