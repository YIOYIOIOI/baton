import { parseSseV1Chunk, readSseV1Frames } from '@baton/client-core';
import type { StreamFrame } from './types';

export type ParseResult = {
  frames: StreamFrame[];
  heardFromServer: boolean;
  rest: string;
  lastId: string | null;
};

/**
 * SSE frame parser delegated to `@baton/client-core` (§11.1 SSOT).
 * Supports both SSE v1 dotted event names (`snapshot`, `transcript.events`,
 * `turn.changed`, `queue.changed`, `ask.opened`, `ask.closed`, `host.changed`,
 * `session.superseded`, `resync`, `gap`) and legacy frame types for tests.
 */
export function parseChunk(buffered: string): ParseResult {
  const r = parseSseV1Chunk(buffered);
  return {
    frames: r.frames.map((f) => ({ type: f.type, data: f.data }) as StreamFrame),
    heardFromServer: r.heardFromServer,
    rest: r.rest,
    lastId: r.lastId,
  };
}

export async function* readFrames(
  body: ReadableStream<Uint8Array>,
  onHeartbeat?: () => void,
  onId?: (id: string) => void,
): AsyncGenerator<StreamFrame> {
  for await (const f of readSseV1Frames(body, onHeartbeat, onId)) {
    yield { type: f.type, data: f.data } as StreamFrame;
  }
}
