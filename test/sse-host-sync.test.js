import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { streamSessionV1, clearSseV1Hubs, tickSseV1HubForTests } from '../src/http/sse/hub-gateway.js';
import { createSessionStream } from '../packages/client-core/stream.js';
import { tmpDir } from './helpers.js';

function fakeSseResponse() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writableLength = 0;
  res.destroyed = false;
  res.writableEnded = false;
  res.statusCode = 0;
  res.headers = {};
  res.writeHead = (code, headers) => {
    res.statusCode = code;
    res.headers = headers;
  };
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit('close');
  };
  return res;
}

function parseSseFrames(chunks) {
  const raw = chunks.join('');
  const frames = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n').filter((l) => l && !l.startsWith(':'));
    if (lines.length === 0) continue;
    let id = null;
    let event = null;
    let data = null;
    for (const line of lines) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
    }
    if (event) frames.push({ id, event, data });
  }
  return frames;
}

test('Issue #26: single transient idle poll does not drop host busy state; 2 consecutive idle polls do', async (t) => {
  t.after(() => clearSseV1Hubs());
  const dir = tmpDir();
  const file = path.join(dir, 'sess-1.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);

  const member = { key: 'claude:issue26-hysteresis', agent: 'claude', providerId: 'prov-hyst', file };
  const repo = { getSession: (k) => (k === member.key ? member : null) };

  let currentHost = 'busy';
  const fakeLive = () => new Map([[member.providerId, currentHost]]);
  const res = fakeSseResponse();

  const isolatedStore = { latest: () => null, queue: () => [], ask: () => null };
  streamSessionV1(repo, member.key, res, { live: fakeLive, pingMs: 60_000, ...isolatedStore });
  t.after(() => res.destroy());

  const initial = parseSseFrames(res.chunks);
  assert.equal(initial[0].event, 'snapshot');
  assert.equal(initial[0].data.snapshot.host, 'busy');
  assert.equal(initial[0].data.snapshot.running, true);
  assert.equal(typeof initial[0].data.snapshot.hostStartedAt, 'number');

  // Let the initial subscribe reactivation microtask settle while host is still busy.
  await Promise.resolve();

  // Transient single-poll glitch: host momentarily reads idle, then recovers to busy on next poll.
  currentHost = 'idle';
  await tickSseV1HubForTests(member.key);
  let hostEvents = parseSseFrames(res.chunks).filter((f) => f.event === 'host.changed');
  assert.equal(hostEvents.length, 0, 'single transient idle miss must be debounced');

  currentHost = 'busy';
  await tickSseV1HubForTests(member.key);
  hostEvents = parseSseFrames(res.chunks).filter((f) => f.event === 'host.changed');
  assert.equal(hostEvents.length, 0, 'recovery back to busy must reset miss counter without idle flicker');

  // Genuine completion: 2 consecutive idle polls transition host -> idle.
  currentHost = 'idle';
  await tickSseV1HubForTests(member.key);
  assert.equal(parseSseFrames(res.chunks).filter((f) => f.event === 'host.changed').length, 0);
  await tickSseV1HubForTests(member.key);
  hostEvents = parseSseFrames(res.chunks).filter((f) => f.event === 'host.changed');
  assert.equal(hostEvents.length, 1);
  assert.equal(hostEvents[0].data.host, 'idle');
  assert.equal(hostEvents[0].data.hostStartedAt, null);

  // Transition back to busy happens immediately on the first poll (no delay on start).
  currentHost = 'busy';
  await tickSseV1HubForTests(member.key);
  hostEvents = parseSseFrames(res.chunks).filter((f) => f.event === 'host.changed');
  assert.equal(hostEvents.length, 2);
  assert.equal(hostEvents[1].data.host, 'busy');
  assert.equal(typeof hostEvents[1].data.hostStartedAt, 'number');
});

test('Issue #26: reactivating an idle hub with Last-Event-ID replays missed host.changed transition', async (t) => {
  t.after(() => clearSseV1Hubs());
  const dir = tmpDir();
  const file = path.join(dir, 'sess-2.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);

  const member = { key: 'claude:issue26-reconnect', agent: 'claude', providerId: 'prov-reconn', file };
  const repo = { getSession: (k) => (k === member.key ? member : null) };

  let currentHost = 'idle';
  const fakeLive = () => new Map([[member.providerId, currentHost]]);

  const isolatedStore = { latest: () => null, queue: () => [], ask: () => null };

  // 1. First client connects while idle, gets a numbered event, then disconnects (hub becomes idle).
  const res1 = fakeSseResponse();
  streamSessionV1(repo, member.key, res1, { live: fakeLive, pingMs: 60_000, ...isolatedStore });
  currentHost = 'busy';
  await tickSseV1HubForTests(member.key);
  const frames1 = parseSseFrames(res1.chunks);
  const busyEv = frames1.find((f) => f.event === 'host.changed' && f.data.host === 'busy');
  assert.ok(busyEv?.id, 'must emit numbered host.changed event');
  res1.destroy();

  // 2. While no subscribers are attached (hub idle, follower stopped), host finishes to idle.
  currentHost = 'idle';

  // 3. Client reconnects with Last-Event-ID from the busy event: must receive the idle transition!
  const res2 = fakeSseResponse();
  streamSessionV1(repo, member.key, res2, { lastEventId: busyEv.id, live: fakeLive, pingMs: 60_000, ...isolatedStore });
  t.after(() => res2.destroy());

  const frames2 = parseSseFrames(res2.chunks);
  const idleReplay = frames2.find((f) => f.event === 'host.changed' && f.data.host === 'idle');
  assert.ok(idleReplay, `reconnected stream must replay host.changed -> idle (got ${JSON.stringify(frames2)})`);
});

test('createSessionStream catches up events written between initial GET /events and SSE snapshot', async () => {
  const received = [];
  let onFrameCb = null;
  const stream = createSessionStream({
    key: 'claude:snap-race',
    initialCursor: { fileId: '1:42', offset: 100 },
    openStream: ({ onFrame }) => {
      onFrameCb = onFrame;
      return () => {};
    },
    fetchEventsAfter: async (after) => {
      assert.equal(after, '1:42:100');
      return {
        events: [{ id: 'ev-missed', kind: 'text', role: 'agent', text: 'written during handshake' }],
        cursor: { fileId: '1:42', offset: 250 },
        hasMore: false,
        gap: false,
      };
    },
    onEvents: (evs) => received.push(...evs),
  });

  // Deliver a snapshot whose cursor has already advanced past initialCursor (offset 250 > 100)
  onFrameCb({
    id: 'ep.0',
    type: 'snapshot',
    data: { snapshot: { host: 'idle', running: false, cursor: { fileId: '1:42', offset: 250 } } },
  });

  // Allow microtasks from async handleFrame/fetchEventsAfter to settle
  await new Promise((r) => setImmediate(r));
  stream.stop();

  assert.deepEqual(received.map((e) => e.id), ['ev-missed']);
});
