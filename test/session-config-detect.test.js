import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectSessionConfig, parseAntigravityModelLabel } from '../src/session-config-detect.js';
import { sessionState } from '../src/http/handlers/sessions.js';
import { setSessionModel, setSessionEffort } from '../src/http/handlers/settings.js';
import { getModel, getEffort, getSessionPref, setModel, setEffort } from '../src/runtime/prefs.js';
import { assertModel } from '../src/agent/args.js';
import { closeStore } from '../src/infra/store/db.js';
import { getStoreRepos } from '../src/infra/store/repos.js';
import { tmpDir } from './helpers.js';

test('parseAntigravityModelLabel distinguishes fixed-effort models from configurable effort suffixes', () => {
  const catalog = [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [] },
  ];

  assert.deepEqual(
    parseAntigravityModelLabel('Gemini 4 Neon (XHigh)', catalog),
    { model: 'gemini-4-neon', effort: 'xhigh' },
  );
  assert.deepEqual(
    parseAntigravityModelLabel('GPT-OSS 120B (Medium)', catalog),
    { model: 'gpt-oss-120b-medium', effort: null },
  );
  assert.deepEqual(
    parseAntigravityModelLabel('Gemini 4 Neon', catalog),
    { model: 'gemini-4-neon', effort: null },
  );
});

test('detectSessionConfig reads Claude transcript model (stripping [1m] & skipping <synthetic>) and registry effort', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'claude-sess.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-6[1m]' } }),
    JSON.stringify({ type: 'assistant', message: { model: '<synthetic>' } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-4-5' } }),
  ].join('\n'));

  const fakeClaudeApp = () => ({
    sessions: new Map([['prov-c1', { model: 'claude-sonnet-4-6', effort: 'high' }]]),
    lineage: new Map(),
  });

  // Without registry file mtime (0 < transcript mtime), transcript model wins and registry supplies effort fallback
  const detected = detectSessionConfig(
    { agent: 'claude', providerId: 'prov-c1', file },
    { claudeAppFn: fakeClaudeApp },
  );
  assert.deepEqual(detected, { model: 'claude-opus-4-6', effort: 'high' });
});

test('detectSessionConfig reads Codex turn_context model and effort (including collaboration_mode fallback)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'codex-sess.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex', effort: 'low' } }),
    JSON.stringify({
      type: 'turn_context',
      payload: {
        model: 'gpt-5.4',
        collaboration_mode: { settings: { reasoning_effort: 'xhigh' } },
      },
    }),
  ].join('\n'));

  assert.deepEqual(
    detectSessionConfig({ agent: 'codex', providerId: 'prov-x1', file }),
    { model: 'gpt-5.4', effort: 'xhigh' },
  );
});

test('detectSessionConfig reads Antigravity USER_SETTINGS_CHANGE model & effort from transcript', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'agy-sess.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_SETTINGS_CHANGE>The user changed `Model Selection` from Gemini 4 Neon (Medium) to Gemini 4 Carbon (High).</USER_SETTINGS_CHANGE>',
    }),
  ].join('\n'));

  const agCatalogFn = () => ({
    models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
  });

  assert.deepEqual(
    detectSessionConfig({ agent: 'antigravity', providerId: 'prov-a1', file }, { agCatalogFn }),
    { model: 'gemini-4-carbon', effort: 'high' },
  );
});

test('sessionState exposes detectedModel/detectedEffort and explicit null override persists via setSessionModel/Effort', () => {
  const storeDir = tmpDir();
  const key = 'codex:explicit-test';
  const member = { key, agent: 'codex', providerId: 'p-exp', file: null };
  const repo = { getSession: (k) => (k === key ? member : null) };
  const config = { allowSend: true };

  try {
    const initial = sessionState({
      repo,
      key,
      turns: () => [],
      queue: () => [],
      live: () => new Map(),
      prefs: {
        get: (k) => getModel(k, { dir: storeDir }),
        effort: (k) => getEffort(k, { dir: storeDir }),
        full: (k) => getSessionPref(k, { dir: storeDir }),
      },
      detect: () => ({ model: 'gpt-5.4', effort: 'high' }),
    });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.model, null);
    assert.equal(initial.body.effort, null);
    assert.equal(initial.body.detectedModel, 'gpt-5.4');
    assert.equal(initial.body.detectedEffort, 'high');
    assert.equal(initial.body.modelExplicit, false);
    assert.equal(initial.body.effortExplicit, false);

    // Explicitly resetting back to agent default (model: null, explicit: true) must mark modelExplicit = true
    const mRes = setSessionModel({
      repo,
      config,
      key,
      model: null,
      explicit: true,
      latest: () => null,
      prefs: {
        set: (k, v, o) => setModel(k, v, { dir: storeDir, ...o }),
        get: (k) => getModel(k, { dir: storeDir }),
      },
    });
    assert.equal(mRes.status, 200);
    assert.equal(mRes.body.model, null);
    assert.equal(mRes.body.modelExplicit, true);

    const afterExplicitNull = sessionState({
      repo,
      key,
      turns: () => [],
      queue: () => [],
      live: () => new Map(),
      prefs: {
        get: (k) => getModel(k, { dir: storeDir }),
        effort: (k) => getEffort(k, { dir: storeDir }),
        full: (k) => getSessionPref(k, { dir: storeDir }),
      },
      detect: () => ({ model: 'gpt-5.4', effort: 'high' }),
    });
    assert.equal(afterExplicitNull.body.modelExplicit, true);

    // setSessionEffort also records effortExplicit in the isolated storeDir
    const eRes = setSessionEffort({
      repo,
      config,
      key,
      effort: 'xhigh',
      explicit: true,
      prefs: {
        set: (k, v, o) => setEffort(k, v, { dir: storeDir, ...o }),
      },
    });
    assert.equal(eRes.status, 200);
    assert.equal(eRes.body.effort, 'xhigh');
    assert.equal(eRes.body.effortExplicit, true);

    const afterEffort = sessionState({
      repo,
      key,
      turns: () => [],
      queue: () => [],
      live: () => new Map(),
      prefs: {
        get: (k) => getModel(k, { dir: storeDir }),
        effort: (k) => getEffort(k, { dir: storeDir }),
        full: (k) => getSessionPref(k, { dir: storeDir }),
      },
      detect: () => ({ model: 'gpt-5.4', effort: 'high' }),
    });
    assert.equal(afterEffort.body.effort, 'xhigh');
    assert.equal(afterEffort.body.effortExplicit, true);

    // Corrupted effort/model in store must NOT mark explicit=true or suppress fallbacks
    const corruptedKey = 'codex:corrupted-prefs';
    getStoreRepos(storeDir).prefs.patch(corruptedKey, {
      model: '--dangerously-skip-permissions',
      effort: 'bogus; rm -rf',
      modelExplicit: true,
      effortExplicit: true,
    });
    assert.deepEqual(getSessionPref(corruptedKey, { dir: storeDir }), {
      model: null,
      effort: null,
      modelExplicit: false,
      effortExplicit: false,
    });
  } finally {
    closeStore(storeDir);
  }
});

test('leading-dash model IDs are rejected by both assertModel and detectSessionConfig', () => {
  assert.throws(() => assertModel('--dangerously-skip-permissions'));
  assert.throws(() => assertModel('-c'));
  const dir = tmpDir();
  const file = path.join(dir, 'malicious-codex.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'turn_context', payload: { model: '--dangerously-skip-permissions', effort: 'high' } })}\n`);
  assert.deepEqual(detectSessionConfig({ agent: 'codex', providerId: 'bad', file }), { model: null, effort: 'high' });
});
