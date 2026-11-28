import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../src/http/server.js';
import { createAuth } from '../src/http/auth.js';
import { createRepo } from '../src/repo.js';
import { OWNER } from '../src/principals.js';
import { tmpDir, writeJsonl } from './helpers.js';

const TOKEN = 'b'.repeat(64);

function boot(authOpts = {}, configOverrides = {}) {
  const claudeRoot = tmpDir();
  const OWN = 'aaaaaaaa-0000-0000-0000-000000000001';
  writeJsonl(claudeRoot, path.join('C--proj', `${OWN}.jsonl`), [
    { type: 'user', sessionId: OWN, uuid: 'u1', cwd: 'C:\\proj', timestamp: '2026-09-08T03:00:00Z',
      message: { role: 'user', content: '第一句' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-09-08T03:00:05Z', isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: '回复一' }] } },
  ]);
  const stateFile = path.join(tmpDir(), 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ 'electron-persisted-atom-state': { 'thread-descriptions-v1': {} } }));

  const repo = createRepo({
    claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: stateFile,
  });
  const auth = createAuth({ token: TOKEN, ...authOpts });
  const server = createServer({
    repo,
    auth,
    config: { host: '127.0.0.1', port: 0, allowSend: false, ...configOverrides },
  });
  return { server, auth, repo };
}

async function withServer(fn, authOpts, configOverrides) {
  const ctx = boot(authOpts, configOverrides);
  await new Promise((r) => ctx.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  try {
    await fn({ ...ctx, base });
  } finally {
    await new Promise((r) => ctx.server.close(r));
  }
}

// id 不传就是 owner，所以既有调用点全部不受影响
const cookieOf = (auth, id) =>
  `baton_session=${/baton_session=([^;]+)/.exec(auth.verifyPair(auth.newPairingCode(id)).setCookie)[1]}`;

test('未配对时受保护端点返回 401 且带可操作提示', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/api/v1/sessions`);
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.ok(body.error.message);
    assert.ok(body.error.fix, '错误体必须带 fix 字段说明怎么修');
  });
});

test('/api/v1/health 未配对 401、已配对 200', async () => {
  await withServer(async ({ base, auth }) => {
    assert.equal((await fetch(`${base}/api/v1/health`)).status, 401);
    const ok = await fetch(`${base}/api/v1/health`, { headers: { cookie: cookieOf(auth) } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).ok, true);
  });
});

test('POST /api/v1/pair 用配对码换 cookie', async () => {
  await withServer(async ({ base, auth }) => {
    const code = auth.newPairingCode();
    const res = await fetch(`${base}/api/v1/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie'), /baton_session=.*HttpOnly/);
    const receipt = await res.json();
    assert.match(receipt.deviceId, /^[A-Za-z0-9_-]{16}$/);
    const checked = await fetch(`${base}/api/v1/health`, { headers: { cookie: res.headers.get('set-cookie').split(';')[0] } });
    assert.equal((await checked.json()).deviceId, receipt.deviceId);
  });
});

test('原生客户端可显式索取 bearer；不索取就拿不到（HttpOnly 对网页那条路仍作数）', async () => {
  await withServer(async ({ base, auth }) => {
    const web = await (await fetch(`${base}/api/v1/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: auth.newPairingCode() }),
    })).json();
    assert.equal(web.bearer, undefined, '没索取就不该给');

    const res = await fetch(`${base}/api/v1/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: auth.newPairingCode(), want: 'bearer' }),
    });
    const native = await res.json();
    assert.ok(native.bearer, '索取了就要给');
    assert.notEqual(native.bearer, TOKEN, 'bearer 是 token 派生的 HMAC，不是 token 本身');

    const ok = await fetch(`${base}/api/v1/sessions`, {
      headers: { Authorization: `Bearer ${native.bearer}` },
    });
    assert.equal(ok.status, 200, '配对下发的凭据必须能当 Bearer 用');
  });
});

test('错误的配对码返回 400 且不下发 cookie', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/api/v1/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'WRONG123' }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('set-cookie'), null);
  });
});

test('/api/v1/sessions 返回链列表与 titleTier，且不透出绝对路径', async () => {
  await withServer(async ({ base, auth }) => {
    const body = await (await fetch(`${base}/api/v1/sessions`, { headers: { cookie: cookieOf(auth) } })).json();
    assert.equal(body.chains.length, 1);
    const m = body.chains[0].members[0];
    assert.ok(m.key);
    assert.ok(typeof m.titleTier === 'number');
    assert.equal(m.file, undefined, '不得把本机绝对路径透给客户端');
  });
});

test('/events 返回事件与游标', async () => {
  await withServer(async ({ base, auth }) => {
    const cookie = cookieOf(auth);
    const list = await (await fetch(`${base}/api/v1/sessions`, { headers: { cookie } })).json();
    const key = list.chains[0].members[0].key;
    const page = await (await fetch(`${base}/api/v1/sessions/${encodeURIComponent(key)}/events?limit=10`, { headers: { cookie } })).json();
    assert.deepEqual(page.events.map((e) => e.text), ['第一句', '回复一']);
    assert.ok('nextBefore' in page);
  });
});

test('未知 key 返回 404 且带 fix', async () => {
  await withServer(async ({ base, auth }) => {
    const res = await fetch(`${base}/api/v1/sessions/claude:bm9wZQ/events`, { headers: { cookie: cookieOf(auth) } });
    assert.equal(res.status, 404);
    assert.ok((await res.json()).error.fix);
  });
});

test('/stream 返回 SSE 头', async () => {
  await withServer(async ({ base, auth }) => {
    const cookie = cookieOf(auth);
    const list = await (await fetch(`${base}/api/v1/sessions`, { headers: { cookie } })).json();
    const key = list.chains[0].members[0].key;
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/v1/sessions/${encodeURIComponent(key)}/stream`, {
      headers: { cookie }, signal: ctrl.signal,
    });
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    ctrl.abort();
  });
});

test('页面本身不需要认证即可加载（否则连配对输入框都出不来）', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/`);
    assert.ok(res.status === 200 || res.status === 503);
    assert.match(res.headers.get('content-type'), /text\/html/);
  });
});

test('匿名访问不再铸造配对码（撤 Cloudflare Access 前的加固）', async () => {
  await withServer(async ({ base, auth }) => {
    const before = auth.pendingCodeCount();
    await fetch(`${base}/`);
    await fetch(`${base}/style.css`);
    await fetch(`${base}/app.js`);
    assert.equal(auth.pendingCodeCount(), before, '匿名访问不得铸造配对码');
  });
});

test('客户端的配对输入框都要装得下真实配对码', async () => {
  const auth = createAuth({ token: TOKEN });
  const len = auth.newPairingCode().length;

  const expo = fs.readFileSync(path.join(process.cwd(), 'app', 'src', 'app', 'pair.tsx'), 'utf8');
  const maxLen = Number(/maxLength=\{(\d+)\}/.exec(expo)?.[1]);
  assert.equal(maxLen, len, `Expo：配对码 ${len} 位，maxLength 却是 ${maxLen}`);
  assert.ok(expo.includes(`slice(0, ${len})`), 'Expo 的输入过滤也要按真实位数截断');
  assert.ok(expo.includes(`${len} 位配对码`), 'Expo 的无障碍标签要说真实位数');
});

test('限流键不得采信 CF-Connecting-IP（客户端可伪造，会把唯一的桶变成无限个桶）', async () => {
  await withServer(async ({ base }) => {
    const tryCode = (fakeIp) => fetch(`${base}/api/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': fakeIp },
      body: JSON.stringify({ code: 'ZZZZZZZZZZZZ' }),
    });

    const codes = [];
    for (let i = 0; i < 5; i += 1) codes.push((await tryCode(`203.0.113.${i}`)).status);

    assert.deepEqual(codes.slice(0, 3), [400, 400, 400], '前 3 次是码错');
    assert.ok(codes.includes(429),
      '每次换一个 CF-Connecting-IP 仍必须被限流——说明限流键没采信这个头');
  }, { maxFails: 3 });
});

test('铸配对码必须持有凭据（本机能读 ~/.baton/token）', async () => {
  await withServer(async ({ base, auth }) => {
    const anon = await fetch(`${base}/api/v1/pair/codes`, { method: 'POST' });
    assert.equal(anon.status, 401, '没有凭据不能铸码');

    const ok = await fetch(`${base}/api/v1/pair/codes`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(ok.status, 200);
    const { code } = await ok.json();
    assert.match(code, /^[A-Z2-9]{12}$/);
    assert.equal(auth.verifyPair(code).ok, true, '铸出来的码要能用');
  });
});

// ── 开发期跨源放行 ──────────────────────────────

async function withCors(devCorsOrigin, fn) {
  const ctx = boot();
  ctx.server.close();
  const server = createServer({
    repo: ctx.repo, auth: ctx.auth,
    config: { host: '127.0.0.1', port: 0, allowSend: false, devCorsOrigin },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('默认不放行任何跨源请求', async () => {
  await withCors(null, async (base) => {
    const res = await fetch(`${base}/api/v1/health`, { headers: { Origin: 'http://localhost:8081' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null,
      '默认必须是关的——开着等于任何网站的脚本都能调这台 Baton');
  });
});

test('只放行精确匹配的那一个来源', async () => {
  await withCors('http://localhost:8081', async (base) => {
    const ok = await fetch(`${base}/api/v1/health`, { headers: { Origin: 'http://localhost:8081' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'http://localhost:8081');

    const bad = await fetch(`${base}/api/v1/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null, '别的来源一律不放');
  });
});

test('通配 * 一律当作没配置', async () => {
  await withCors('*', async (base) => {
    const res = await fetch(`${base}/api/v1/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null,
      '接受 * 就等于对全网开放，必须拒绝这种配置');
  });
});

test('放行时也绝不发 Allow-Credentials', async () => {
  await withCors('http://localhost:8081', async (base) => {
    const res = await fetch(`${base}/api/v1/health`, { headers: { Origin: 'http://localhost:8081' } });
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
  });
});

test('预检请求被正确应答', async () => {
  await withCors('http://localhost:8081', async (base) => {
    const res = await fetch(`${base}/api/v1/sessions`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:8081',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:8081');
    assert.match(res.headers.get('access-control-allow-headers'), /authorization/);
    assert.match(res.headers.get('access-control-allow-methods'), /PATCH/);
    assert.match(res.headers.get('access-control-allow-methods'), /DELETE/);
  });
});

test('跨源时必须暴露 X-Baton，否则客户端看不见源站标记', async () => {
  await withCors('http://localhost:8081', async (base) => {
    const res = await fetch(`${base}/api/v1/health`, { headers: { Origin: 'http://localhost:8081' } });
    assert.match(res.headers.get('access-control-expose-headers') ?? '', /X-Baton/i);
  });
});

// ── 身份与作用域 ────────────────────────────────

test('/api/v1/health 的 allowSend 是调用者自己的', async () => {
  const guest = { id: 'friend', name: 'Alice', roots: ['C:\\proj'], allowSend: false };
  await withServer(async ({ base, auth }) => {
    const asOwner = await (await fetch(`${base}/api/v1/health`,
      { headers: { cookie: cookieOf(auth) } })).json();
    assert.equal(asOwner.allowSend, true, 'owner 跟全局走');

    const asGuest = await (await fetch(`${base}/api/v1/health`,
      { headers: { cookie: cookieOf(auth, 'friend') } })).json();
    assert.equal(asGuest.allowSend, false, '访客的覆盖必须生效');
  }, { principals: [OWNER, guest] }, { allowSend: true });
});

test('访客拿越界会话 key 打每一个端点，全部 404', async () => {
  const guest = { id: 'friend', name: 'Alice', roots: ['C:\\somewhere\\else'], allowSend: null };
  await withServer(async ({ base, auth, repo }) => {
    // 夹具里那个会话的 cwd 是 C:\proj，不在访客的 roots 之下
    const key = repo.listChains()[0].members[0].key;
    const e = encodeURIComponent(key);
    const jar = cookieOf(auth, 'friend');
    const calls = [
      ['GET', `/api/v1/sessions/${e}/events?limit=3`],
      ['GET', `/api/v1/sessions/${e}/events/${encodeURIComponent('u1#0')}/full?offset=0`],
      ['GET', `/api/v1/sessions/${e}/state`],
      ['GET', `/api/v1/sessions/${e}/stream`],
      ['POST', `/api/v1/sessions/${e}/messages`],
      ['POST', `/api/v1/sessions/${e}/turns/t1/stop`],
      ['PATCH', `/api/v1/sessions/${e}/model`],
      ['POST', `/api/v1/sessions/${e}/uploads?name=x.txt`],
    ];
    for (const [method, p] of calls) {
      const res = await fetch(`${base}${p}`, {
        method,
        headers: { cookie: jar, 'content-type': 'application/json' },
        body: method === 'POST' || method === 'PATCH' ? JSON.stringify({ message: '你好', model: 'default' }) : undefined,
      });
      assert.equal(res.status, 404, `${method} ${p} 应当 404，实际 ${res.status}`);
    }

    // 列表里也不该有它
    const list = await (await fetch(`${base}/api/v1/sessions`, { headers: { cookie: jar } })).json();
    assert.equal(list.chains.length, 0);
  }, { principals: [OWNER, guest] }, { allowSend: true });

  // 同一个 key 对 owner 仍然可达——否则上面那条只证明了「全都坏了」
  await withServer(async ({ base, auth, repo }) => {
    const key = repo.listChains()[0].members[0].key;
    const res = await fetch(`${base}/api/v1/sessions/${encodeURIComponent(key)}/state`,
      { headers: { cookie: cookieOf(auth) } });
    assert.equal(res.status, 200);
  });
});

// ── 安全响应头与跨源写入（CSRF）防护 ────────────────────

test('JSON、静态页与 404 均带基础安全响应头', async () => {
  await withServer(async ({ base, auth }) => {
    const jar = cookieOf(auth);
    for (const url of [`${base}/api/v1/health`, `${base}/`, `${base}/api/v1/nope`]) {
      const res = await fetch(url, { headers: { cookie: jar } });
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', url);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', url);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', url);
    }
  });
});

test('Cookie 鉴权下的跨源或同站子域写入请求一律 403，同源与 Bearer 放行', async () => {
  await withServer(async ({ base, auth }) => {
    const jar = cookieOf(auth);
    const code = auth.newPairingCode();
    const port = new URL(base).port;

    // 1) 同根域子站发起 POST /api/v1/pair/codes（Sec-Fetch-Site: same-site）
    const rSameSite = await fetch(`${base}/api/v1/pair/codes`, {
      method: 'POST',
      headers: {
        cookie: jar,
        'content-type': 'application/json',
        Origin: `http://sibling.example.net`,
        'Sec-Fetch-Site': 'same-site',
      },
      body: '{}',
    });
    assert.equal(rSameSite.status, 403);
    assert.equal((await rSameSite.json()).error.code, 'cross_origin');

    // 2) Origin: null（沙箱 iframe）对 /api/v1/unpair
    const rNull = await fetch(`${base}/api/v1/unpair`, {
      method: 'POST',
      headers: { cookie: jar, Origin: 'null' },
    });
    assert.equal(rNull.status, 403);

    // 3) 仅 Origin 与 Host 不匹配（没有 Sec-Fetch-Site）
    const rBadOrigin = await fetch(`${base}/api/v1/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ code }),
    });
    assert.equal(rBadOrigin.status, 403);

    // 4) 同源请求正常通过
    const rOk = await fetch(`${base}/api/v1/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ code }),
    });
    assert.equal(rOk.status, 200);

    // 5) 显式 Bearer（无 cookie）的 /api/v1/pair/codes 不受浏览器跨源影响
    const rBearer = await fetch(`${base}/api/v1/pair/codes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        Origin: 'http://localhost:8081',
      },
      body: '{}',
    });
    assert.equal(rBearer.status, 200);
  });
});
