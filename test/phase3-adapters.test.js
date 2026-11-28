import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  registerAdapter,
  unregisterAdapter,
  getAdapter,
  requireAdapter,
  listAdapters,
  agentIds,
  allCapabilities,
  listPermissionModes,
  isPermissionMode,
  permissionFlags,
  checkVersionFingerprint,
  refreshAdapterHealth,
} from '../src/adapters/index.js';
import { selectAntigravityChannel } from '../src/adapters/antigravity/select.js';
import { createRuntime } from '../src/app/runtime.js';
import { createEventStream } from '../src/infra/process/supervisor.js';
import { tmpDir, writeJsonl } from './helpers.js';

// ── 1. Zero Agent-Name Literal Guard Across Generic Layers (§7.3, §13.2) ─────

test('Generic layers (src/core, src/app, src/adapters/registry.js, src/infra/store, src/infra/fs) contain zero agent literal comparisons', () => {
  const dirs = [
    'src/core',
    'src/app',
    'src/infra/fs',
  ];
  const singleFiles = [
    'src/adapters/registry.js',
    'src/infra/log.js',
    'src/infra/diagnostics.js',
    'src/infra/process/supervisor.js',
  ];
  const files = [...singleFiles];
  for (const d of dirs) {
    for (const f of fs.readdirSync(d)) {
      if (f.endsWith('.js')) files.push(path.join(d, f));
    }
  }
  const literalComparison = /(?:===|!==|==|!=)\s*['"](claude|codex|antigravity)['"]|['"](claude|codex|antigravity)['"]\s*(?:===|!==|==|!=)/;
  for (const rel of files) {
    const content = fs.readFileSync(rel, 'utf8');
    assert.equal(literalComparison.test(content), false, `Found agent literal comparison in ${rel}`);
  }
});

// ── 2. Unknown Agent Rejects with `unknown_agent` (Q8) ───────────────────────

test('Unknown agent throws unknown_agent and never falls back to codex/claude (Q8)', () => {
  assert.equal(getAdapter('nonexistent'), null);
  assert.throws(
    () => requireAdapter('nonexistent'),
    (err) => err?.code === 'unknown_agent' && err?.httpStatus === 400 && Boolean(err?.fix),
  );
  assert.deepEqual(agentIds().slice(0, 3), ['claude', 'codex', 'antigravity']);
  assert.equal(listAdapters().length >= 3, true);
});

// ── 3. Fake 4th Agent Adapter End-to-End Integration (§14 Phase 3 Exit Gate) ─

test('Registering a synthetic 4th AgentAdapter works end-to-end with zero generic code changes', async (t) => {
  const dir = tmpDir();
  const transcriptFile = path.join(dir, 'synth-session.jsonl');
  fs.writeFileSync(transcriptFile, `${JSON.stringify({ id: 's0', role: 'user', text: 'hello' })}\n`);

  const synthAdapter = {
    id: 'synth',
    displayName: 'Synthetic Agent',
    testedVersions: ['1.0.'],
    permissions: [
      { id: 'default', label: 'Default', body: 'Safe default', flags: [], danger: false, needsSandbox: false },
      { id: 'turbo', label: 'Turbo', body: 'Full access', flags: ['--turbo'], danger: true, needsSandbox: false },
    ],
    capabilities() {
      return {
        stop: true,
        ask: false,
        hostProbe: false,
        fork: true,
        handoff: false,
        goal: { supported: false, driver: 'agent' },
        effort: false,
        mentionSigil: '!',
        titleTier1: false,
        usage: false,
        terminal: false,
      };
    },
    transcript: {
      normalize(record, anchor) {
        const list = Array.isArray(record) ? record : [record];
        return list.map((r, i) => ({
          id: `${r.id ?? 'ev'}#${i}`,
          kind: r.role === 'user' ? 'user' : 'assistant',
          role: r.role ?? 'assistant',
          text: String(r.text ?? ''),
          offset: anchor?.offset ?? 0,
        }));
      },
    },
    runner: {
      expectedSession(plan, ev) {
        if (ev?.type === 'synth.ready') return { agent: 'synth', key: plan.expectedKey, providerId: ev.id };
        return null;
      },
      async recover(turnRec) {
        return turnRec.file && fs.existsSync(turnRec.file)
          ? { outcome: 'detached', derived: true, evidence: 'synth_file_present' }
          : { outcome: 'interrupted', derived: true, evidence: 'missing' };
      },
    },
    async doctor() {
      return { agent: 'synth', available: true, version: '1.0.3', degraded: null, testedVersions: ['1.0.'] };
    },
  };

  registerAdapter(synthAdapter);
  t.after(() => unregisterAdapter('synth'));

  // 1. Capabilities & permissions automatically reflect the 4th adapter
  const caps = allCapabilities();
  assert.ok(caps.synth);
  assert.equal(caps.synth.mentionSigil, '!');
  assert.deepEqual(caps.synth.permissionModes, ['default', 'turbo']);
  assert.equal(isPermissionMode('synth', 'turbo'), true);
  assert.deepEqual(permissionFlags('synth', 'turbo'), ['--turbo']);
  assert.equal(listPermissionModes('synth').length, 2);

  // 2. Runtime (Actor + Hub + Follower + CreationRunner) operates on 'synth' without generic changes
  const key = 'synth:demo-1';
  const member = { key, agent: 'synth', providerId: 'p-synth', file: transcriptFile, cwd: dir };
  let landed = false;
  const launches = [];

  const runtime = createRuntime({
    repo: { getSession: (k) => (landed && k === key ? member : null) },
    storeDir: dir,
    normalize: (m, records, anchor) => requireAdapter(m.agent).transcript.normalize(records, anchor),
    launcherFor: (agentId) => {
      assert.equal(agentId, 'synth');
      return {
        async launch(intent) {
          launches.push(intent.text);
          return {
            channel: 'cli',
            canStop: true,
            done: Promise.resolve({ outcome: 'ok', eventCount: 1 }),
            async stop() { return { ok: true }; },
          };
        },
      };
    },
  });

  // Creation + Adopt via expectedSession
  const stream = createEventStream();
  const creationDone = Promise.withResolvers();
  const creationPromise = runtime.creationRunner.startCreation(
    { agent: 'synth', cwd: dir, text: 'first prompt' },
    {
      plan: { expectedKey: key },
      expectedSession: synthAdapter.runner.expectedSession,
      launch: async () => ({
        channel: 'cli',
        canStop: true,
        events: stream.iterable,
        done: creationDone.promise,
        stop: async () => ({ ok: true }),
      }),
      pollMs: 15,
      landWaitMs: 2000,
    },
  );
  landed = true;
  stream.push({ type: 'synth.ready', id: 'p-synth' });
  const created = await creationPromise;
  assert.equal(created.kind, 'Accepted');
  assert.equal(created.key, key);

  // Queue a second prompt while creation turn is active, then finish creation turn -> auto-drains!
  const qRes = await runtime.registry.dispatch(key, { type: 'Send', text: 'second prompt', principalId: 'owner' }, { agent: 'synth' });
  assert.equal(qRes.kind, 'Accepted');
  assert.equal(qRes.queued, true);

  creationDone.resolve({ outcome: 'ok', eventCount: 1 });
  stream.close();
  for (let i = 0; i < 400 && launches.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.deepEqual(launches, ['second prompt']);

  // Recovery verdict works generically
  const verdict = await requireAdapter('synth').runner.recover({ file: transcriptFile });
  assert.equal(verdict.outcome, 'detached');
  assert.equal(verdict.derived, true);

  await runtime.shutdown();
});

// ── 4. Antigravity Channel Selection Table (§7.4) ────────────────────────────

test('selectAntigravityChannel implements §7.4 explicit channel selection table', () => {
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity', permissionMode: 'default', bridgeLive: true, agyAvailable: true }).channel,
    'bridge',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity', permissionMode: 'edits', bridgeLive: true, agyAvailable: true }).channel,
    'acp',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity', model: 'gemini-3-pro', bridgeLive: true, agyAvailable: true }).channel,
    'acp',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity', effort: 'high', bridgeLive: true, agyAvailable: true }).channel,
    'acp',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity-ide', permissionMode: 'default', bridgeLive: true, agyAvailable: true }).channel,
    'acp',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity', permissionMode: 'default', bridgeLive: false, agyAvailable: true }).channel,
    'acp',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity-cli', permissionMode: 'default', bridgeLive: true, agyAvailable: true }).channel,
    'cli',
  );
  assert.equal(
    selectAntigravityChannel({ product: 'antigravity', permissionMode: 'default', bridgeLive: false, agyAvailable: false }).channel,
    null,
  );
});

// ── 5. Version Fingerprinting & Degraded Health (§7.5) ───────────────────────

test('Version fingerprint marks tested versions clean and untested versions degraded', async () => {
  assert.deepEqual(checkVersionFingerprint('2.1.322 (Claude Code)', ['2.0.', '2.1.']), {
    version: '2.1.322',
    degraded: null,
  });
  assert.deepEqual(checkVersionFingerprint('codex-cli 0.170.0', ['0.164', '0.165']), {
    version: '0.170.0',
    degraded: 'untested_version:0.170.0',
  });
  assert.deepEqual(checkVersionFingerprint(null, ['1.']), {
    version: null,
    degraded: null,
  });

  const health = await refreshAdapterHealth({
    force: true,
    probe: async (cmd) => {
      if (cmd === 'claude') return { ok: true, version: '2.1.400 (Claude Code)' };
      if (cmd === 'codex') return { ok: true, version: 'codex-cli 0.199.0' };
      return { ok: false, version: null };
    },
  });
  assert.equal(health.claude.available, true);
  assert.equal(health.claude.degraded, null);
  assert.equal(health.codex.available, true);
  assert.equal(health.codex.degraded, 'untested_version:0.199.0');

  // With BATON_NO_CLI_PROBES=1 and no custom probe, refreshAdapterHealth skips CLI spawning.
  const skipped = await refreshAdapterHealth({ force: true });
  assert.deepEqual(skipped, {});
});

// ── 6. Recovery Outcome Derivation & Golden Contracts (§5.3, §7.5) ───────────

test('All 3 built-in adapters derive detached vs interrupted accurately on recover() and satisfy golden contracts', async () => {
  const dir = tmpDir();

  // Claude: assistant reply after user -> detached; missing or error -> interrupted
  const claudeOk = path.join(dir, 'claude-ok.jsonl');
  writeJsonl(dir, 'claude-ok.jsonl', [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ]);
  assert.equal((await requireAdapter('claude').runner.recover({ file: claudeOk })).outcome, 'detached');
  assert.equal((await requireAdapter('claude').runner.recover({ file: path.join(dir, 'nope.jsonl') })).outcome, 'interrupted');

  // Claude expectedSession returns direct key+file without scanning
  const claudeExp = requireAdapter('claude').runner.expectedSession({ sessionId: 'aaaaaaaa-0000-4000-8000-000000000001', cwd: 'C:\\proj' });
  assert.ok(claudeExp.key.startsWith('claude:'));
  assert.equal(claudeExp.providerId, 'aaaaaaaa-0000-4000-8000-000000000001');

  // Codex: task_complete -> detached; without -> interrupted
  const codexOk = path.join(dir, 'codex-ok.jsonl');
  writeJsonl(dir, 'codex-ok.jsonl', [
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ]);
  assert.equal((await requireAdapter('codex').runner.recover({ file: codexOk })).outcome, 'detached');
  const codexPartial = path.join(dir, 'codex-partial.jsonl');
  writeJsonl(dir, 'codex-partial.jsonl', [{ type: 'event_msg', payload: { type: 'user_message' } }]);
  assert.equal((await requireAdapter('codex').runner.recover({ file: codexPartial })).outcome, 'interrupted');

  // Codex expectedSession parses thread.started line
  const codexExp = requireAdapter('codex').runner.expectedSession({}, {
    type: 'line',
    line: JSON.stringify({ type: 'thread.started', thread_id: 'th-123' }),
  });
  assert.equal(codexExp?.providerId, 'th-123');

  // Antigravity: PLANNER_RESPONSE -> detached; user-only -> interrupted
  const agOk = path.join(dir, 'ag-ok.jsonl');
  writeJsonl(dir, 'ag-ok.jsonl', [
    { type: 'USER_INPUT', content: 'go' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', response: 'finished' },
  ]);
  assert.equal((await requireAdapter('antigravity').runner.recover({ file: agOk })).outcome, 'detached');
  const agPartial = path.join(dir, 'ag-partial.jsonl');
  writeJsonl(dir, 'ag-partial.jsonl', [{ type: 'USER_INPUT', content: 'go' }]);
  assert.equal((await requireAdapter('antigravity').runner.recover({ file: agPartial })).outcome, 'interrupted');

  // Golden fixtures normalize cleanly via adapter.transcript.normalize
  for (const [agent, fixture] of [
    ['claude', 'test/fixtures/claude/v2/transcript.jsonl'],
    ['codex', 'test/fixtures/codex/v0.164/transcript.jsonl'],
    ['antigravity', 'test/fixtures/antigravity/v1.5/transcript.jsonl'],
  ]) {
    const adapter = requireAdapter(agent);
    const lines = fs.readFileSync(fixture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const events = adapter.transcript.normalize(lines, { offset: 0 });
    assert.ok(events.length > 0, `${agent} adapter normalized golden transcript`);
  }
});
