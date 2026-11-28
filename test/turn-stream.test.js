import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { streamSession, listSessions, sessionState } from '../src/http/handlers/sessions.js';
import { createRepo } from '../src/repo.js';
import { startTurn, updateTurnControl, endTurn } from '../src/runtime/turns.js';
import { listenerCount } from '../src/runtime/bus.js';
import { clearSseV1Hubs, sseV1Stats } from '../src/http/sse/hub-gateway.js';
import { enqueue, takeNext } from '../src/runtime/queue.js';
import { tmpDir, writeJsonl } from './helpers.js';

// 这一整个文件守的是同一件事：**Claude 的 transcript 里没有轮次终态记录**
// （实测 claude events=1782 turn_end=0 / codex events=1919 turn_end=42）。
// 终态只存在于 ~/.baton/runs/*.json。原先 streamSession 只挂 transcript follower，
// 于是 Claude 会话的运行轴永远停在「进行中」——就是 Baton 立项要消灭的
// 「永远 Thinking」换了个成因。

function fakeRes() {
  const handlers = {};
  return {
    chunks: [],
    writeHead() {},
    write(s) { this.chunks.push(s); return true; },
    end() {},
    on(ev, fn) { handlers[ev] = fn; },
    fire(ev) { handlers[ev]?.(); },
    get text() { return this.chunks.join(''); },
    events() {
      const out = [];
      for (const m of this.text.matchAll(/(?:id: [^\n]+\n)?event: ([\w.]+)\ndata: (.+)\n\n/g)) {
        out.push({ type: m[1], data: JSON.parse(m[2]) });
      }
      return out;
    },
  };
}

// key 由 transcript 的**相对**路径编码而来，而 BATON_DIR（轮次记录）是整个测试进程
// 共享的——两个 boot() 用同一个文件名就会共用同一个 key，上一个测试的轮次记录会漏到
// 下一个测试里。所以每个测试必须要一个自己的 id。
let seq = 0;

function boot() {
  const claudeRoot = tmpDir();
  seq += 1;
  const OWN = `aaaaaaaa-0000-0000-0000-${String(seq).padStart(12, '0')}`;
  writeJsonl(claudeRoot, path.join('C--proj', `${OWN}.jsonl`), [
    { type: 'user', sessionId: OWN, uuid: 'u1', cwd: 'C:\\proj', timestamp: '2026-09-08T03:00:00Z',
      message: { role: 'user', content: '第一句' } },
  ]);
  const repo = createRepo({
    claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: null,
  });
  const key = repo.listChains()[0].members[0].key;
  return { repo, key };
}

test('轮次开始与结束都通过 SSE v1 送达（Claude 的 transcript 给不了这个）', () => {
  const { repo, key } = boot();
  const res = fakeRes();
  assert.equal(streamSession(repo, key, res), null, 'SSE 接管后不该再返回响应体');

  startTurn({ key, turnId: 'T1', agent: 'claude' });
  endTurn({ key, turnId: 'T1', status: 'ok', tokens: { out: 10 }, eventCount: 3 });

  const turns = res.events().filter((e) => e.type === 'turn.changed').map((e) => e.data.turn);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].turnId, 'T1');
  assert.equal(turns[0].state, 'running');
  assert.equal(turns[1].turnId, 'T1');
  assert.equal(turns[1].state, 'ended');
  assert.equal(turns[1].outcome, 'ok');
  assert.ok(turns[1].endedAt, '终态必须带结束时刻，否则客户端算不出总耗时');
  res.fire('close');
});

test('恢复和去重资料只保存在本机，状态与 SSE 仍提供正常停止信息', () => {
  const { repo, key } = boot();
  const res = fakeRes();
  streamSession(repo, key, res);
  startTurn({ key, turnId: 'private', agent: 'claude', principalId: 'owner', request: { id: 'test', signature: 'digest' } });
  updateTurnControl(key, 'private', { ownerId: 'instance', ownerPid: 123, childPid: 456, childStarted: 'test:birth', childGroup: 456, principalGeneration: 'g',
    monitor: { baselineStep: 7 }, canStop: false });
  const snapshot = sessionState({ repo, key, live: () => new Map() }).body.latestTurn;
  const payloads = [
    snapshot,
    ...res.events().map((e) => e.data.turn ?? e.data.snapshot?.turn).filter(Boolean),
  ];
  for (const value of payloads) {
    for (const field of ['ownerId', 'ownerPid', 'childPid', 'childStarted', 'childGroup', 'monitor', 'request', 'principalId', 'principalGeneration']) {
      assert.equal(field in value, false, field);
    }
  }
  assert.equal(snapshot.canStop, false);
  endTurn({ key, turnId: 'private', status: 'ok', eventCount: 1 });
  res.fire('close');
});

test('超过单块上限的未完成尾行不会触发反复补页，完成后继续同一条流', async (t) => {
  const { repo, key } = boot();
  const file = repo.getSession(key).file;
  const res = fakeRes();
  streamSession(repo, key, res);
  t.after(() => res.fire('close'));
  // Write a partial trailing line followed by a complete line and verify live delivery without gap
  fs.appendFileSync(file, '   ');
  await delay(150);
  assert.ok(!res.events().some((e) => e.type === 'gap'));
  fs.appendFileSync(file, `\n${JSON.stringify({ type: 'user', uuid: 'tail', message: { role: 'user', content: '完整回复' } })}\n`);
  for (let i = 0; i < 30 && !res.events().some((e) => e.type === 'transcript.events'); i += 1) await delay(100);
  assert.ok(res.events().some((e) => e.type === 'transcript.events' && e.data.events?.some((item) => item.text === '完整回复')));
});

test('终态不会被重复播送——否则停止后秒表会跳一下', () => {
  const { repo, key } = boot();
  const res = fakeRes();
  streamSession(repo, key, res);

  startTurn({ key, turnId: 'T2', agent: 'claude' });
  endTurn({ key, turnId: 'T2', status: 'aborted', error: '用户停止', tokens: null, eventCount: 0 });
  // 进程自己的 .then() 随后还会跑一遍 endTurn，被终态守卫挡住，不该再发一帧
  endTurn({ key, turnId: 'T2', status: 'ok', tokens: { out: 5 }, eventCount: 2 });

  const ends = res.events().filter((e) => e.type === 'turn.changed' && e.data.turn?.state === 'ended');
  assert.equal(ends.length, 1, '一轮只能有一个终态 turn.changed');
  assert.equal(ends[0].data.turn.outcome, 'aborted', '「已停止」不得被覆盖成「正常完成」');
  res.fire('close');
});

test('停止请求通过 SSE v1 和重连快照可见，确认退出之前仍为运行中', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { repo, key } = boot();
  const live = fakeRes();
  streamSession(repo, key, live);
  startTurn({ key, turnId: 'waiting-for-close', agent: 'claude' });
  updateTurnControl(key, 'waiting-for-close', { stopReason: '用户停止' });
  const turnFrames = live.events().filter((frame) => frame.type === 'turn.changed');
  assert.deepEqual(turnFrames.map((f) => f.data.turn.state), ['running', 'stopping']);
  assert.equal(turnFrames[1].data.turn.stopReason, '用户停止');
  live.fire('close');

  const reconnected = fakeRes();
  streamSession(repo, key, reconnected);
  const snap = reconnected.events().find((e) => e.type === 'snapshot');
  assert.equal(snap.data.snapshot.running, true);
  assert.equal(snap.data.snapshot.turn.state, 'stopping');
  assert.equal(snap.data.snapshot.turn.stopReason, '用户停止');
  t.mock.timers.tick(15_000);
  assert.ok(reconnected.text.includes(': ping\n\n'), 'SSE v1 每 15s 发送轻量 : ping 保活');
  endTurn({ key, turnId: 'waiting-for-close', status: 'failed' });
  const ended = reconnected.events().filter((e) => e.type === 'turn.changed').at(-1);
  assert.equal(ended.data.turn.outcome, 'aborted');
  reconnected.fire('close');
});

test('建流即补一帧 snapshot——手机重连后立刻知道当前运行轮次', () => {
  const { repo, key } = boot();
  startTurn({ key, turnId: 'T3', agent: 'claude' }); // 断连期间起的轮次

  const res = fakeRes();
  streamSession(repo, key, res);

  const first = res.events()[0];
  assert.equal(first.type, 'snapshot');
  assert.equal(first.data.snapshot.running, true);
  assert.equal(first.data.snapshot.turn.turnId, 'T3');
  assert.equal(first.data.snapshot.turn.state, 'running');
  res.fire('close');
});

test('SSE v1 发送轻量 : ping 保活并在 snapshot 中提供服务端 startedAt 计时起点', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { repo, key } = boot();
  const res = fakeRes();
  const clock = 1_000_000;
  streamSession(repo, key, res);

  startTurn({ key, turnId: 'T4', agent: 'claude' }, { now: clock });
  t.mock.timers.tick(15_000);

  assert.ok(res.text.includes(': ping\n\n'), '心跳周期到了必须有 : ping');
  const started = res.events().find((e) => e.type === 'turn.changed' && e.data.turn?.turnId === 'T4');
  assert.equal(started.data.turn.startedAt, clock);

  endTurn({ key, turnId: 'T4', status: 'ok', tokens: null, eventCount: 1 }, { now: clock + 42_000 });
  const ended = res.events().filter((e) => e.type === 'turn.changed' && e.data.turn?.turnId === 'T4').at(-1);
  assert.equal(ended.data.turn.state, 'ended');
  assert.equal(ended.data.turn.endedAt, clock + 42_000);
  res.fire('close');
});

test('流关闭后必须退订，否则每次重连都泄漏一个订阅者', () => {
  clearSseV1Hubs();
  const { repo, key } = boot();
  const before = listenerCount(key);
  for (let i = 0; i < 3; i += 1) {
    const res = fakeRes();
    streamSession(repo, key, res);
    assert.equal(listenerCount(key), before + 1, '共享 hub 只持有一份 bus 订阅');
    assert.equal(sseV1Stats().subscribers, 1);
    res.fire('close');
    assert.equal(sseV1Stats().subscribers, 0, '关闭后活跃 SSE 订阅者必须归零');
    assert.equal(sseV1Stats().activeFollowers, 0, '关闭后无活跃文件 follower 定时器');
  }
  clearSseV1Hubs();
  assert.equal(listenerCount(key), before, '回收闲置 hub 后 bus 订阅者归零');
});

test('别的会话的轮次不会串台', () => {
  const { repo, key } = boot();
  const res = fakeRes();
  streamSession(repo, key, res);

  startTurn({ key: 'claude:另一个会话', turnId: 'X1', agent: 'claude' });
  endTurn({ key: 'claude:另一个会话', turnId: 'X1', status: 'ok', tokens: null, eventCount: 1 });

  const nonSnapshot = res.events().filter((e) => e.type !== 'snapshot');
  assert.deepEqual(nonSnapshot, [], '订阅按 key 隔离');
  res.fire('close');
});

test('SSE v1 snapshot 反映磁盘上的真实队列条数', () => {
  const { repo, key } = boot();
  const res1 = fakeRes();
  streamSession(repo, key, res1);
  assert.equal(res1.events()[0].data.snapshot.queueLength, 0);
  res1.fire('close');

  enqueue({ key, text: '在别处排的一条' });
  const res2 = fakeRes();
  streamSession(repo, key, res2);
  assert.equal(res2.events()[0].data.snapshot.queueLength, 1, 'snapshot 必须反映盘上的真实队列');
  res2.fire('close');

  takeNext(key);
  const res3 = fakeRes();
  streamSession(repo, key, res3);
  assert.equal(res3.events()[0].data.snapshot.queueLength, 0, '排空后 snapshot 回到 0');
  res3.fire('close');
});

test('列表带出运行态——那是列表里唯一的状态表达', () => {
  // 一行只有圆点和标题，没有任何状态文字，所以「在跑」全靠这个字段。
  // 用内存集合而不是读轮次记录：读记录是上百次 IO，而且守护进程中途挂掉时
  // 记录会永远停在 running，反而不如内存准。
  const { repo, key } = boot();

  const before = listSessions(repo).chains[0].members[0];
  assert.equal(before.running, false);

  startTurn({ key, turnId: 'R1', agent: 'claude' });
  assert.equal(listSessions(repo).chains[0].members[0].running, true);

  endTurn({ key, turnId: 'R1', status: 'ok', tokens: null, eventCount: 1 });
  assert.equal(listSessions(repo).chains[0].members[0].running, false, '结束后要落回去');
});

test('别的会话在跑不会让这个也亮起来', () => {
  const { repo } = boot();
  startTurn({ key: 'claude:别人', turnId: 'X', agent: 'claude' });
  assert.equal(listSessions(repo).chains[0].members[0].running, false);
  endTurn({ key: 'claude:别人', turnId: 'X', status: 'ok', tokens: null, eventCount: 1 });
});

/*
  电脑上在跑的那些也要亮——owner 2026-10-08：「我刚刚下班，打开手机，就看不到
  哪些会话是还在工作的」。信号来自 CLI 自己的进程登记（runtime/live.js），
  这里只测「列表怎么把它和 Baton 自己那份合起来」。
*/
test('电脑上在跑的会话，列表里也算在跑', () => {
  const { repo } = boot();
  const m = listSessions(repo).chains[0].members[0];
  assert.equal(m.running, false);
  assert.equal(m.waiting, false);

  const live = new Map([[m.providerId, 'busy']]);
  assert.equal(listSessions(repo, { live }).chains[0].members[0].running, true);
});

test('卡在等人点确认的，是另一种状态，不混进「在跑」', () => {
  const { repo } = boot();
  const m0 = listSessions(repo).chains[0].members[0];
  const m = listSessions(repo, { live: new Map([[m0.providerId, 'waiting']]) }).chains[0].members[0];
  assert.equal(m.waiting, true);
  assert.equal(m.running, false, '「等你」不是「在跑」——一个是等它，一个是等你');
});

test('两边同时成立时按在跑算', () => {
  const { repo, key } = boot();
  startTurn({ key, turnId: 'R9', agent: 'claude' });
  const m0 = listSessions(repo).chains[0].members[0];
  const m = listSessions(repo, { live: new Map([[m0.providerId, 'waiting']]) }).chains[0].members[0];
  assert.equal(m.running, true);
  assert.equal(m.waiting, false);
  endTurn({ key, turnId: 'R9', status: 'ok', tokens: null, eventCount: 1 });
});

test('别的会话在电脑上跑，不会让这条亮起来', () => {
  const { repo } = boot();
  const live = new Map([['99999999-0000-4000-8000-000000000099', 'busy']]);
  assert.equal(listSessions(repo, { live }).chains[0].members[0].running, false);
});
