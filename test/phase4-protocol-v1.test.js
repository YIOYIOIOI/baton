import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../src/http/server.js';
import { createAuth } from '../src/http/auth.js';
import { createRepo } from '../src/repo.js';
import { OWNER } from '../src/principals.js';
import { validateConfigObject, envConfigOverrides, HOT_RELOAD_KEYS } from '../src/protocol/config-schema.js';
import { runServiceCommand } from '../src/cli/service.js';
import { runGuestCommand } from '../src/cli/guest.js';
import { MISSING_UI_HTML, pickWebRoot } from '../src/http/static.js';
import { statFileIdentity } from '../src/infra/fs/follower.js';
import { parseCliArgs } from '../src/cli-args.js';
import { tmpDir, writeJsonl } from './helpers.js';

const TOKEN = 'a'.repeat(64);

async function startFixture({ allowSend = true, devCorsOrigin = null, principals = null } = {}) {
  const claudeRoot = tmpDir();
  const cwd = tmpDir();
  const id = crypto.randomUUID();
  const file = writeJsonl(claudeRoot, path.join('proj', `${id}.jsonl`), [
    {
      type: 'user', sessionId: id, uuid: 'u1', cwd, timestamp: '2026-11-28T01:00:00Z',
      message: { role: 'user', content: 'first prompt' },
    },
    {
      type: 'assistant', sessionId: id, uuid: 'a1', timestamp: '2026-11-28T01:00:02Z', isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
    },
  ]);
  const repo = createRepo({ claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: null });
  const auth = createAuth({ token: TOKEN, ...(principals ? { principals } : {}) });
  const server = createServer({
    repo,
    auth,
    config: { host: '127.0.0.1', port: 0, allowSend, devCorsOrigin },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = repo.listChains()[0].members[0].key;
  return {
    base,
    key,
    file,
    cwd,
    repo,
    auth,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

function parseSseFrames(text) {
  const frames = [];
  for (const chunk of text.split(/\n\n+/)) {
    const lines = chunk.split('\n').filter((l) => l && !l.startsWith(':'));
    if (!lines.length) continue;
    let id = null;
    let event = 'message';
    let data = '';
    for (const line of lines) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += (data ? '\n' : '') + line.slice(6);
    }
    frames.push({ id, event, data: data ? JSON.parse(data) : null });
  }
  return frames;
}

test('ADR-7 clean cutover: legacy /api/* returns 404 api_version_removed with refresh fix', async () => {
  const fx = await startFixture();
  try {
    for (const oldPath of ['/api/health', '/api/sessions', '/api/pair', '/api/devices']) {
      const res = await fetch(`${fx.base}${oldPath}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(res.status, 404, `expected 404 for ${oldPath}`);
      const body = await res.json();
      assert.equal(body.error.code, 'api_version_removed');
      assert.ok(body.error.fix, 'must include actionable refresh fix');
    }
  } finally {
    await fx.close();
  }
});

test('GET /api/v1/capabilities exposes server features, principal capabilities, and agent capabilities', async () => {
  const guest = { id: 'friend', name: 'Friend', roots: [tmpDir()], allowSend: false };
  const fx = await startFixture({ allowSend: true, principals: [OWNER, guest] });
  try {
    const ownerRes = await fetch(`${fx.base}/api/v1/capabilities`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(ownerRes.status, 200);
    const ownerCaps = await ownerRes.json();
    assert.equal(ownerCaps.server.protocol, 1);
    assert.ok(ownerCaps.server.features.includes('sse.v1'));
    assert.equal(ownerCaps.principal.isOwner, true);
    assert.ok(ownerCaps.principal.capabilities.includes('owner.pair'));
    assert.ok(ownerCaps.principal.capabilities.includes('session.send'));
    assert.equal(ownerCaps.agents.claude.mentionSigil, '/');
    assert.equal(ownerCaps.agents.codex.mentionSigil, '$');
    assert.equal(ownerCaps.agents.claude.fork, true);
    assert.equal(ownerCaps.agents.codex.fork, true);
    assert.equal(ownerCaps.agents.antigravity.fork, false);
    assert.ok(Array.isArray(ownerCaps.agents.claude.permissionModes));

    const guestBearer = fx.auth.verifyPair(fx.auth.newPairingCode('friend')).bearer;
    const guestRes = await fetch(`${fx.base}/api/v1/capabilities`, {
      headers: { Authorization: `Bearer ${guestBearer}` },
    });
    assert.equal(guestRes.status, 200);
    const guestCaps = await guestRes.json();
    assert.equal(guestCaps.principal.isOwner, false);
    assert.equal(guestCaps.principal.capabilities.includes('owner.pair'), false);
    assert.equal(guestCaps.principal.capabilities.includes('session.send'), false);
  } finally {
    await fx.close();
  }
});

test('SSE v1 emits snapshot, transcript.events with epoch.seq, replays via Last-Event-ID, and resyncs on epoch mismatch', async () => {
  const fx = await startFixture();
  try {
    const ctrl1 = new AbortController();
    const res1 = await fetch(`${fx.base}/api/v1/sessions/${encodeURIComponent(fx.key)}/stream`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: ctrl1.signal,
    });
    assert.equal(res1.status, 200);
    const reader1 = res1.body.getReader();
    const dec = new TextDecoder();
    let buf1 = '';
    while (!buf1.includes('event: snapshot')) {
      const { value, done } = await reader1.read();
      if (done) break;
      buf1 += dec.decode(value, { stream: true });
    }
    const snapFrames = parseSseFrames(buf1);
    const snap = snapFrames.find((f) => f.event === 'snapshot');
    assert.ok(snap, 'first SSE v1 frame must be snapshot');
    assert.equal(snap.data.v, 1);
    assert.equal(snap.data.snapshot.key, fx.key);
    assert.ok(snap.data.snapshot.cursor?.fileId);

    // Append a new transcript line and verify transcript.events arrives with id: <epoch>.<seq>
    fs.appendFileSync(
      fx.file,
      `${JSON.stringify({
        type: 'assistant', uuid: 'a2', timestamp: '2026-11-28T01:00:05Z', isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'streamed live' }] },
      })}\n`,
    );
    let bufLive = '';
    const deadline = Date.now() + 3000;
    while (!bufLive.includes('event: transcript.events') && Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader1.read(),
        new Promise((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 1500)),
      ]);
      if (done) break;
      bufLive += dec.decode(value, { stream: true });
    }
    const liveFrames = parseSseFrames(bufLive);
    const evFrame = liveFrames.find((f) => f.event === 'transcript.events');
    assert.ok(evFrame, 'should receive transcript.events after file append');
    assert.match(String(evFrame.id), /^[0-9a-f-]+\.\d+$/i);
    assert.equal(evFrame.data.events[0].text, 'streamed live');

    // Reconnect with mismatched epoch Last-Event-ID -> receives resync frame
    const ctrl2 = new AbortController();
    const res2 = await fetch(`${fx.base}/api/v1/sessions/${encodeURIComponent(fx.key)}/stream`, {
      headers: { Authorization: `Bearer ${TOKEN}`, 'Last-Event-ID': 'deadbeef.99' },
      signal: ctrl2.signal,
    });
    const reader2 = res2.body.getReader();
    let buf2 = '';
    while (!buf2.includes('event: resync')) {
      const { value, done } = await reader2.read();
      if (done) break;
      buf2 += dec.decode(value, { stream: true });
    }
    const resyncFrames = parseSseFrames(buf2);
    assert.ok(resyncFrames.some((f) => f.event === 'resync' && f.data.reason === 'epoch_mismatch'));

    ctrl1.abort();
    ctrl2.abort();
  } finally {
    await fx.close();
  }
});

test('GET /api/v1/sessions/:key/events?after=<fileId>:<offset> catches up forward and returns 409 cursor_stale on mismatch', async () => {
  const fx = await startFixture();
  try {
    const idBefore = statFileIdentity(fx.file);
    assert.ok(idBefore);

    fs.appendFileSync(
      fx.file,
      `${JSON.stringify({
        type: 'assistant', uuid: 'a-catchup', timestamp: '2026-11-28T01:00:08Z', isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'caught up reply' }] },
      })}\n`,
    );

    const afterParam = encodeURIComponent(`${idBefore.fileId}:${idBefore.size}`);
    const okRes = await fetch(
      `${fx.base}/api/v1/sessions/${encodeURIComponent(fx.key)}/events?after=${afterParam}`,
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.deepEqual(okBody.events.map((e) => e.text), ['caught up reply']);
    assert.equal(okBody.gap, false);
    assert.ok(okBody.cursor?.fileId);

    const staleRes = await fetch(
      `${fx.base}/api/v1/sessions/${encodeURIComponent(fx.key)}/events?after=${encodeURIComponent('wrong:1:0')}`,
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    );
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.error.code, 'cursor_stale');
  } finally {
    await fx.close();
  }
});

test('Cross-origin PATCH and DELETE are blocked under Cookie auth while CORS advertises PATCH & DELETE', async () => {
  const fx = await startFixture({ devCorsOrigin: 'http://localhost:5173' });
  try {
    const pair = fx.auth.verifyPair(fx.auth.newPairingCode());
    const cookie = pair.setCookie.split(';')[0];

    const patchBlocked = await fetch(`${fx.base}/api/v1/permission`, {
      method: 'PATCH',
      headers: { cookie, Origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude', mode: 'default' }),
    });
    assert.equal(patchBlocked.status, 403);
    assert.equal((await patchBlocked.json()).error.code, 'cross_origin');

    const delBlocked = await fetch(`${fx.base}/api/v1/devices/${encodeURIComponent(pair.deviceId)}`, {
      method: 'DELETE',
      headers: { cookie, Origin: 'https://evil.example' },
    });
    assert.equal(delBlocked.status, 403);
    assert.equal((await delBlocked.json()).error.code, 'cross_origin');

    const opt = await fetch(`${fx.base}/api/v1/permission`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(opt.status, 204);
    assert.match(opt.headers.get('access-control-allow-methods') ?? '', /PATCH/);
    assert.match(opt.headers.get('access-control-allow-methods') ?? '', /DELETE/);
  } finally {
    await fx.close();
  }
});

test('config-schema validates config, warns on unknown keys, and parses BATON_* env overrides', () => {
  assert.deepEqual([...HOT_RELOAD_KEYS], ['permissionMode', 'defaultEffort']);

  const ok = validateConfigObject({ port: 3002, allowSend: true, shutdownPolicy: 'detach', unknownFoo: 1 });
  assert.equal(ok.ok, true);
  assert.equal(ok.warnings.length, 1);
  assert.match(ok.warnings[0], /unknownFoo/);

  const bad = validateConfigObject({ port: 99999, shutdownPolicy: 'invalid', devCorsOrigin: '*' });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 3);
  assert.ok(bad.errors.every((e) => e.fix));

  const env = envConfigOverrides({
    BATON_HOST: '0.0.0.0',
    BATON_PORT: '4000',
    BATON_ALLOW_SEND: 'true',
    BATON_SHUTDOWN_POLICY: 'detach',
    BATON_AUDIT_RETENTION_DAYS: '90',
  });
  assert.deepEqual(env, {
    host: '0.0.0.0',
    port: 4000,
    allowSend: true,
    shutdownPolicy: 'detach',
    auditRetentionDays: 90,
  });
});

test('CLI service and guest subcommands parse cleanly and manage service/guest files idempotently', async () => {
  assert.deepEqual(parseCliArgs(['service', 'status']), { ok: true, cmd: 'service', args: ['status'] });
  assert.deepEqual(parseCliArgs(['guest', 'add', 'alice']), { ok: true, cmd: 'guest', args: ['add', 'alice'] });

  const home = tmpDir();
  const batonDir = tmpDir();
  const wsRoot = tmpDir();

  // Guest add -> list -> idempotent re-add -> remove
  const added = runGuestCommand(['add', 'alice', '--name', 'Alice', '--read-only'], { dir: batonDir, workspacesRoot: wsRoot });
  assert.equal(added.ok, true);
  assert.equal(added.updated, false);
  assert.equal(fs.existsSync(added.root), true);

  const listed = runGuestCommand(['list'], { dir: batonDir, workspacesRoot: wsRoot });
  assert.equal(listed.ok, true);
  assert.equal(listed.guests.length, 1);
  assert.equal(listed.guests[0].allowSend, false);

  const readded = runGuestCommand(['add', 'alice'], { dir: batonDir, workspacesRoot: wsRoot });
  assert.equal(readded.ok, true);
  assert.equal(readded.updated, true);

  const removed = runGuestCommand(['remove', 'alice'], { dir: batonDir, workspacesRoot: wsRoot });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);

  // Service install -> status -> uninstall in isolated home
  const inst = await runServiceCommand(['install'], {
    batonDir,
    platform: 'linux',
    home,
    fetchImpl: async () => new Response('{}', { status: 200, headers: { 'x-baton': '1' } }),
  });
  assert.equal(inst.ok, true);
  assert.equal(fs.existsSync(inst.unitPath), true);

  const st = await runServiceCommand(['status'], {
    batonDir,
    platform: 'linux',
    home,
    fetchImpl: async () => new Response('{}', { status: 200, headers: { 'x-baton': '1' } }),
  });
  assert.equal(st.installed, true);
  assert.equal(st.healthy, true);

  const uninst = await runServiceCommand(['uninstall'], { batonDir, platform: 'linux', home });
  assert.equal(uninst.ok, true);
  assert.equal(fs.existsSync(inst.unitPath), false);
});

test('ADR-11: static fallback serves inline MISSING_UI_HTML when both dist roots are absent', () => {
  const empty = tmpDir();
  const root = pickWebRoot({ mobile: false, webDist: path.join(empty, 'w'), appDist: path.join(empty, 'a') });
  assert.equal(root.kind, 'missing');
  assert.match(MISSING_UI_HTML, /npm run build/);
  assert.match(MISSING_UI_HTML, /<!doctype html>/i);
});
