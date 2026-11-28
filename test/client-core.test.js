import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BatonApiError,
  classifyProbe,
  createBatonClient,
  createConnectionMachine,
  createSessionStream,
  CONNECTION_STATES,
  formatCursor,
  parseCursor,
  parseSseV1Chunk,
  mergeEventsById,
  normalizeClientTurn,
  sendIntent,
  isSendAccepted,
  canRetrySend,
  watchCreation,
  kindOf,
  beadOf,
  summarizeTools,
  doingOf,
  tokenAt,
  replaceToken,
  mentionMarksFor,
  attachmentSuffix,
  splitAttachments,
} from '../packages/client-core/index.js';
import { lightPalette, darkPalette, brand } from '../packages/tokens/index.js';
import { resolveLocale, translate, createTranslator } from '../packages/i18n/index.js';
import { createServer } from '../src/http/server.js';
import { createAuth } from '../src/http/auth.js';
import { createRepo } from '../src/repo.js';
import { tmpDir, writeJsonl } from './helpers.js';

test('@baton/tokens and @baton/i18n expose shared palettes and bilingual translations in Node 24', () => {
  assert.equal(brand.accent, '#2455ff');
  assert.equal(lightPalette.coral, '#2455ff');
  assert.equal(darkPalette.coral, '#5c82ff');

  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh');
  assert.equal(resolveLocale('auto', 'en-US'), 'en');
  assert.equal(translate('en', 'conn.caughtUp', { n: 5 }), 'Caught up 5 new events');
  assert.equal(translate('zh', 'conn.caughtUp', { n: 5 }), '已补上 5 条');

  const tr = createTranslator({ custom: 'Hello {who}' }, { custom: '你好 {who}' });
  assert.equal(tr.t('en', 'custom', { who: 'Baton' }), 'Hello Baton');
  assert.equal(tr.t('zh', 'custom', { who: 'Baton' }), '你好 Baton');
});

test('ConnectionMachine transitions through all 6 explicit states and notifies subscribers', () => {
  const m = createConnectionMachine();
  const seen = [];
  const unsub = m.subscribe((s) => seen.push(s.state));

  m.markReconnecting('socket_drop');
  m.markResyncing('epoch_mismatch');
  m.markOnline(2000);
  m.markUnauthorized('revoked');
  m.markUnreachable('offline');
  m.markIntercepted('portal');
  unsub();
  m.markOnline(3000);

  assert.deepEqual(seen, [
    CONNECTION_STATES.RECONNECTING,
    CONNECTION_STATES.RESYNCING,
    CONNECTION_STATES.ONLINE,
    CONNECTION_STATES.UNAUTHORIZED,
    CONNECTION_STATES.UNREACHABLE,
    CONNECTION_STATES.INTERCEPTED,
  ]);
  assert.equal(m.getSnapshot().state, CONNECTION_STATES.ONLINE);
});

test('SSE v1 parser parses dotted events, id: epoch.seq, : ping heartbeats, and cursors', () => {
  const raw = ': ping\n\nid: ep1.42\nevent: transcript.events\ndata: {"v":1,"seq":42,"events":[{"id":"e1"}]}\n\nevent: turn.changed\ndata: {"v":1,"turn":{"turnId":"t1","state":"running"}}\n\npartial';
  const parsed = parseSseV1Chunk(raw);
  assert.equal(parsed.heardFromServer, true);
  assert.equal(parsed.lastId, 'ep1.42');
  assert.equal(parsed.rest, 'partial');
  assert.equal(parsed.frames.length, 2);
  assert.equal(parsed.frames[0].type, 'transcript.events');
  assert.equal(parsed.frames[1].type, 'turn.changed');

  const cur = { fileId: 'dev:123', offset: 4096 };
  assert.deepEqual(parseCursor(formatCursor(cur)), cur);
  assert.equal(parseCursor('invalid'), null);

  const merged = mergeEventsById([{ id: '1' }], [{ id: '1' }, { id: '2' }]);
  assert.deepEqual(merged.events.map((e) => e.id), ['1', '2']);
  assert.deepEqual(merged.added.map((e) => e.id), ['2']);

  assert.equal(normalizeClientTurn({ turnId: 't1', state: 'ended', outcome: 'ok', startedAt: 1 }).status, 'ok');
  assert.equal(normalizeClientTurn({ turnId: 't2', state: 'stopping', startedAt: 1 }).status, 'running');
});

test('Shared pure helpers (sendIntent, watchCreation, runs, slash, attachments) work headless in Node', async () => {
  const first = sendIntent(null, 'hello', false, 'auto');
  const same = sendIntent(first, 'hello', false, 'auto');
  const diff = sendIntent(first, 'hello', true, 'auto');
  assert.equal(same.id, first.id);
  assert.notEqual(diff.id, first.id);
  assert.equal(isSendAccepted({ queued: false, turnId: 't1' }), true);
  assert.equal(isSendAccepted({ queued: true, queueId: 'q1' }), true);
  assert.equal(isSendAccepted({}), false);
  assert.equal(canRetrySend(Date.now() - 1000), true);
  assert.equal(canRetrySend(Date.now() - 25 * 3600 * 1000), false);

  assert.equal(classifyProbe({ networkError: true }), 'offline');
  assert.equal(classifyProbe({ status: 200, header: (h) => (h === 'x-baton' ? '1' : null) }), 'ok');
  assert.equal(classifyProbe({ status: 502, header: (h) => (h === 'cf-ray' ? 'abc' : null) }), 'origin');

  assert.equal(kindOf('Bash', { command: 'npm test' }), 'shell');
  assert.equal(beadOf('search'), 'read');
  assert.equal(summarizeTools([{ id: '1', call: { tool: { name: 'Bash', input: { command: 'ls' } } } }], 'en'), 'Ran 1 command');
  assert.equal(doingOf([{ kind: 'thinking', text: '...' }]), '在思考');

  assert.equal(mentionMarksFor({ mentionSigil: '/' }), '/');
  assert.equal(mentionMarksFor({ mentionSigil: '$' }), '/$');
  const tok = tokenAt('check $my-skill', 15, mentionMarksFor({ mentionSigil: '$' }));
  assert.equal(tok?.query, 'my-skill');
  assert.equal(replaceToken('check $my', tok, '$my-skill').value, 'check $my-skill ');

  const suff = attachmentSuffix([{ relative: '.baton-uploads/demo.png', bytes: 2048 }]);
  const split = splitAttachments(`hi${suff}`);
  assert.equal(split.body, 'hi');
  assert.equal(split.files[0].isImage, true);

  let identifiedKey = null;
  const stopWatch = watchCreation(
    { turnId: 'c1', statusUrl: '/api/v1/creations/c1' },
    async () => ({ turnId: 'c1', status: 'landed', key: 'claude:k1', sessionId: 's1' }),
    (k) => { identifiedKey = k; },
    () => {},
  );
  await new Promise((r) => setImmediate(r));
  stopWatch();
  assert.equal(identifiedKey, 'claude:k1');
});

test('createBatonClient and createSessionStream talk end-to-end against real /api/v1/* server', async () => {
  const claudeRoot = tmpDir();
  const id = crypto.randomUUID();
  const file = writeJsonl(claudeRoot, path.join('proj', `${id}.jsonl`), [
    { type: 'user', sessionId: id, uuid: 'u1', cwd: tmpDir(), timestamp: '2026-11-28T00:00:00Z', message: { role: 'user', content: 'start' } },
  ]);
  const repo = createRepo({ claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: null });
  const token = 'c'.repeat(64);
  const auth = createAuth({ token });
  const server = createServer({ repo, auth, config: { host: '127.0.0.1', port: 0, allowSend: true } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const key = repo.listChains()[0].members[0].key;

  try {
    const client = createBatonClient({ baseUrl, getToken: () => token });
    const caps = await client.capabilities();
    assert.equal(caps.server.protocol, 1);
    assert.equal(caps.agents.codex.mentionSigil, '$');

    const list = await client.sessions();
    assert.equal(list.chains.length, 1);

    await assert.rejects(() => client.json('/api/v1/nope'), (err) => err instanceof BatonApiError && err.status === 404);

    // Live SSE v1 stream + catchup via createSessionStream
    const received = [];
    let gotSnap = false;
    const stream = createSessionStream({
      key,
      openStream: ({ key: k, lastEventId, onFrame, onId, onError }) =>
        client.stream(k, onFrame, onError, { lastEventId, onId }),
      fetchEventsAfter: (cur) => client.eventsAfter(key, cur),
      fetchLatestEvents: () => client.events(key, { limit: 50 }),
      onSnapshot: () => { gotSnap = true; },
      onEvents: (evs) => received.push(...evs),
    });

    for (let i = 0; i < 40 && !gotSnap; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(gotSnap, true);

    fs.appendFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant', uuid: 'a-live', timestamp: '2026-11-28T00:00:02Z', isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'client-core live' }] },
      })}\n`,
    );
    for (let i = 0; i < 60 && !received.some((e) => e.text === 'client-core live'); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(received.some((e) => e.text === 'client-core live'));
    stream.stop();
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
