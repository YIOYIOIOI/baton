import type { BatonEvent } from './types';
import {
  argOf as coreArgOf,
  coerce,
  doingOf as coreDoingOf,
  failedOf as coreFailedOf,
  kindOf as coreKindOf,
  liveLabel as coreLiveLabel,
  segmentEvents,
  summarizeTools,
  type ToolKind,
} from '@baton/client-core';

/**
 * 会话流分段、工具分类与状态摘要，统一委托给 `@baton/client-core`（§11.1 单一真源）。
 */
export type Pair = { call: BatonEvent; result?: BatonEvent };
export type Step = { t: 'call'; pair: Pair } | { t: 'think'; event: BatonEvent };
export type Seg =
  | { kind: 'calls'; steps: Step[]; ids: string[] }
  | { kind: 'one'; event: BatonEvent; ids: string[] };
export type Kind = ToolKind;

export function segment(events: BatonEvent[]): Seg[] {
  return segmentEvents(events) as Seg[];
}

export function kindOf(name: string | null | undefined, input: unknown): Kind {
  return coreKindOf(name, input);
}

export function summarize(pairs: Pair[], locale: 'en' | 'zh' = 'zh'): string {
  return summarizeTools(pairs, locale);
}

export function liveLabel(steps: Step[]): string {
  return coreLiveLabel(steps);
}

export function doingOf(events: BatonEvent[]): string | null {
  return coreDoingOf(events);
}

export function failedOf(p: Pair): boolean {
  return coreFailedOf(p);
}

export function argOf(name: string | null | undefined, input: unknown): string {
  return coreArgOf(name, input);
}

export { coerce };
