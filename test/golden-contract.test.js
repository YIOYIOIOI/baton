import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLines } from '../src/jsonl.js';
import { claudeEvents } from '../src/claude.js';
import { codexEvents } from '../src/codex.js';
import { antigravityEvents } from '../src/antigravity.js';
import { summarizeTurn } from '../src/agent/adapt.js';
import { getUnknownRecordCounts, resetUnknownRecordCounts } from '../src/infra/diagnostics.js';

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));

function readJsonlFixture(...parts) {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, ...parts), 'utf8');
  return raw.split(/\r?\n/).filter((l) => l.trim());
}

test('golden contract: Claude v2 transcript normalize & stdout verdict', () => {
  resetUnknownRecordCounts();
  const records = parseLines(readJsonlFixture('claude', 'v2', 'transcript.jsonl'));
  const events = claudeEvents(records);
  assert.deepEqual(
    events.map((e) => [e.role, e.kind]),
    [
      ['user', 'text'],
      ['agent', 'thinking'],
      ['agent', 'tool_call'],
      ['system', 'tool_result'],
      ['agent', 'text'],
    ],
  );
  assert.equal(events[0].text, 'Fix the parser bug');
  assert.equal(events[4].text, 'Parser fixed.');
  assert.deepEqual(getUnknownRecordCounts(), {});

  const stdout = readJsonlFixture('claude', 'v2', 'stdout.jsonl');
  const summary = summarizeTurn('claude', stdout, '');
  assert.equal(summary.status, 'ok');
  assert.equal(summary.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(summary.eventCount, 1);
  assert.equal(summary.tokens?.input_tokens, 160);
});

test('golden contract: Codex v0.164 transcript normalize & stdout verdict (ignores transient error)', () => {
  resetUnknownRecordCounts();
  const records = parseLines(readJsonlFixture('codex', 'v0.164', 'transcript.jsonl'));
  const events = codexEvents(records);
  assert.deepEqual(
    events.map((e) => [e.role, e.kind]),
    [
      ['user', 'text'],
      ['agent', 'thinking'],
      ['agent', 'tool_call'],
      ['system', 'tool_result'],
      ['agent', 'text'],
      ['system', 'turn_end'],
    ],
  );
  assert.equal(events[3].tool?.failed, undefined);
  assert.deepEqual(getUnknownRecordCounts(), {});

  const stdout = readJsonlFixture('codex', 'v0.164', 'stdout.jsonl');
  const summary = summarizeTurn('codex', stdout, '');
  assert.equal(summary.status, 'ok');
  assert.equal(summary.sessionId, '22222222-2222-4222-8222-222222222222');
  assert.equal(summary.eventCount, 1);
  assert.equal(summary.tokens?.input_tokens, 500);
});

test('golden contract: Antigravity v1.5 transcript normalize & stdout verdict', () => {
  resetUnknownRecordCounts();
  const records = parseLines(readJsonlFixture('antigravity', 'v1.5', 'transcript.jsonl'));
  const events = antigravityEvents(records);
  assert.deepEqual(
    events.map((e) => [e.role, e.kind]),
    [
      ['user', 'text'],
      ['agent', 'thinking'],
      ['agent', 'tool_call'],
      ['system', 'tool_result'],
      ['agent', 'text'],
      ['system', 'turn_end'],
    ],
  );
  assert.equal(events[0].text, 'Summarize README');
  assert.equal(events[4].text, 'README summarized.');
  assert.deepEqual(getUnknownRecordCounts(), {});

  const stdout = readJsonlFixture('antigravity', 'v1.5', 'stdout.jsonl');
  const summary = summarizeTurn('antigravity', stdout, '');
  assert.equal(summary.status, 'ok');
  assert.equal(summary.sessionId, '33333333-3333-4333-8333-333333333333');
  assert.equal(summary.eventCount, 1);
});

test('runtime format drift sentinel counts unknown record types without throwing', () => {
  resetUnknownRecordCounts();
  claudeEvents([{ type: 'future_claude_frame_v9', uuid: 'x1' }]);
  codexEvents([{ type: 'future_codex_frame_v9', payload: {} }]);
  antigravityEvents([{ type: 'FUTURE_AG_STEP', step_index: 9 }]);
  assert.deepEqual(getUnknownRecordCounts(), {
    claude: { future_claude_frame_v9: 1 },
    codex: { future_codex_frame_v9: 1 },
    antigravity: { FUTURE_AG_STEP: 1 },
  });
  resetUnknownRecordCounts();
});
