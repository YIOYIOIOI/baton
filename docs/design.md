# Baton 设计文档（v0.3 目标架构）

> **状态**：提案（Proposed）。基线为 `main` 上的 v0.2.0（2026-11-18 发布，之后的私有提交也算在内）。
>
> **本文回答三件事**：Baton 现在怎么搭起来的、哪里已经撑不住、下一阶段要改成什么样。现状只讲到能说清问题为止，篇幅主要放在目标设计、取舍理由和迁移路径上。
>
> **与其他文档的关系**
>
> | 文档 | 角色 |
> |---|---|
> | [`architecture.md`](architecture.md) | 对外的现状概览（英文）。目标架构落地后按本文重写 |
> | [`api.md`](api.md) | 现行 HTTP/SSE 契约。本文 §9 的 v1 协议是它的后继 |
> | [`ops/agent-protocol.md`](ops/agent-protocol.md) | **实测证据库**。各 agent 输出格式、陷阱和判据都以它为准，本文只引用不重复 |
> | [`ops/registry-schema.md`](ops/registry-schema.md)、[`ops/workspace-api-contract.md`](ops/workspace-api-contract.md) | 专题契约 |
>
> 早期的 v1 设计（2026-09-10）和工作区隔离设计（2026-09-14）在开源整理时移出了仓库，仍可从 git 历史取回。它们定下的硬约束凡是本文继续沿用的，都写进了 §2；推翻了哪些，见 §15。

---

## 目录

1. [背景、目标与非目标](#1-背景目标与非目标)
2. [设计原则（不变量）](#2-设计原则不变量)
3. [现状评估](#3-现状评估)
4. [目标架构总览](#4-目标架构总览)
5. [领域模型与状态机](#5-领域模型与状态机)
6. [运行时核心：SessionActor 与 SessionHub](#6-运行时核心sessionactor-与-sessionhub)
7. [Agent 适配层](#7-agent-适配层)
8. [持久化](#8-持久化)
9. [协议：HTTP 与 SSE v1](#9-协议http-与-sse-v1)
10. [安全模型](#10-安全模型)
11. [客户端架构](#11-客户端架构)
12. [可观测性与运维](#12-可观测性与运维)
13. [测试与质量](#13-测试与质量)
14. [演进路线](#14-演进路线)
15. [决策记录](#15-决策记录)
16. [风险与已定决策](#16-风险与已定决策)
17. [附录](#17-附录)

---

## 1. 背景、目标与非目标

### 1.1 一句话定位

**Baton 让工作站成为 AI 编程 agent 的私有远程工作台。** 你在桌面 App、IDE 或终端里开的 Claude Code、Codex、Antigravity 会话，离开电脑后可以在任意浏览器或手机上接着跑；回到电脑前，桌面端也能从远程留下的地方继续。整个过程不经第三方中转服务，也不需要独立的数据库服务器。

### 1.2 用户与场景

| 角色 | 典型场景 | 关键诉求 |
|---|---|---|
| **owner**（工作站主人） | 下班路上用手机看 agent 跑完没有，回一句「继续」；出门前在电脑上开一个长任务 | 会话标题、分组和桌面 App 显示的一致；回复实时可见；随时能插话或停止；不用手动交接 |
| **guest**（owner 绝对信任的人） | 在 owner 的机器上有自己的工作区目录，用网页和 agent 对话 | 工作目录与 owner 的分开、不混在一起；体验接近「网页对话 + 云电脑」。不做权限隔离（§10.1） |
| **多设备的 owner** | 手机、平板、笔记本同时打开同一个会话 | 每台设备的状态一致；断线重连不丢消息、不重复发送 |

### 1.3 目标

| # | 目标 | 可度量的验收标准 |
|---|---|---|
| G1 | **连续性**：桌面开的会话远程能接着跑，远程开的会话桌面能继续 | 三个 agent 都能列出、阅读、续写、新建会话；标题第 1 档（与 App 同源）的覆盖率不低于现状 |
| G2 | **实时性**：轮次状态与输出可靠送达每台设备 | 从 transcript 写入到 SSE 推出 p95 ≤ 1 s；重连后不丢、不重复（按事件 id 去重） |
| G3 | **一致性**：「这个会话是不是在忙」只有一个答案 | 列表、会话页和发送决策读同一份快照（§6） |
| G4 | **可恢复**：守护进程崩溃或重启后不丢已接受的消息，轮次终态尽量准确 | 已确认接受的发送 100% 可追溯；能从 transcript 推导出结果的轮次，不再统一记成 `failed`（§5.3） |
| G5 | **有界**：资源占用不随会话数、观看者数或运行时长无界增长 | 空闲 CPU≈0；多一个观看者不多读一次盘；常驻内存有上限（§6.6） |
| G6 | **可扩展**：接入第四个 agent 不改通用代码 | 通用层没有 `agent === '...'` 分支（§7） |
| G7 | **可运维**：出问题时能从日志和诊断里定位，不用靠猜 | 结构化日志 + `baton doctor --bundle` 能还原一次失败轮次的全过程（§12） |

### 1.4 非目标

| 不做 | 理由 |
|---|---|
| 自建会话索引库、复制 transcript | 必然与 agent 自己的存储漂移（v1 设计实测三个工具三次）。见原则 P1 |
| 驱动桌面 App 的 UI 自动化 | Electron 控件树不稳定，已被否决 |
| 捆绑 agent 副本或改用 Agents SDK | 会与用户装的版本漂移 |
| 多租户 / 组织 / 角色体系 | 场景是 owner 加少数可信的人，不是产品化的多用户系统 |
| 逐条人工审批 agent 操作 | 会毁掉「出门接着干」的核心价值。风险由访问控制兜住（§10） |
| 浏览器客户端的端到端加密 | 网页代码由隧道方分发，无法用对方分发的代码防对方。真正的 E2EE 只能在原生客户端形态下实现（§10.4） |

---

## 2. 设计原则（不变量）

下面这些是**任何重构都不得违反**的约束。P1–P9 继承自 v1 与工作区隔离设计，并已被实现验证过；P10–P12 是本次新增的。

| # | 原则 | 含义与依据 |
|---|---|---|
| P1 | **工作站是唯一真源** | 会话身份 = 文件路径；内容只从 agent 自己的 transcript 读。Baton 只存 transcript 里**没有**的东西：运行态、队列、回执、设备、偏好 |
| P2 | **transcript 永不整读** | 单个文件可达 175 MB。只用有界窗口（头尾 64–256 KB，分页窗口最大 8 MB），或固定缓冲的流式扫描 |
| P3 | **守护进程零运行时依赖** | 只用 Node ≥ 24 标准库（`node:http`、`node:crypto`、`node:sqlite`）。客户端可以有依赖，守护进程不行 |
| P4 | **每个失败都可操作** | 错误统一为 `{ error: { code, message, fix } }`。`fix` 必须告诉人下一步怎么做 |
| P5 | **协议与客户端无关** | 除 cookie 外不依赖任何浏览器特性。原生客户端能消费同一份 API |
| P6 | **控制作用于持久目标** | 停止、排队、创建都先落盘，再执行；不依赖某个内存句柄还活着 |
| P7 | **用户内容不进 argv** | Windows 上 `.cmd` 必须经 shell 启动，argv 是注入面。消息一律走 stdin，argv 只放程序自控、经过校验的值 |
| P8 | **判据来自实测** | 解析器和状态判据只按真实输出写（agent-protocol §15 的教训：照推测写的测试全绿，线上一次都没命中） |
| P9 | **工作区视图默认拒绝** | 读不到 cwd 的会话不出现在 guest 的列表里；越界的 key 返回 404。这是为了列表整洁，不是安全边界（§10.1） |
| P10 | **每会话单写者** | 改变某个会话运行态的命令，在同一个执行单元里串行处理，不靠「中间恰好没有 `await`」来保证互斥（§6） |
| P11 | **能力声明代替类型分支** | 通用代码问的是「这个 agent 能不能停止、有没有提问通道」，而不是「这是不是 Codex」（§7） |
| P12 | **一切常驻状态有界** | 缓存、日志、回执、历史记录都有容量或保留期，并有后台回收（§6.6、§8.4） |

---

## 3. 现状评估

### 3.1 架构快照（v0.2）

```mermaid
flowchart TB
  subgraph Clients
    W["web/ 桌面 Web（React 19 + Vite）"]
    A["app/ 手机 PWA / 原生（Expo Router）"]
    L["src/web/ v1 原生 JS（兜底）"]
  end
  subgraph Daemon["守护进程 src/"]
    S["http/server.js：静态资源 + 认证 + 分发"]
    R["http/routes.js：路由表（约 50 条）"]
    H["handlers/*：turns 825 行、create、sessions…"]
    RT["runtime/*：turns、queue、receipts、creations、intents、live…"]
    AG["agent/*：args、spawn、adapt、antigravityRun、codexQueue…"]
    RP["repo.js / claude.js / codex.js / antigravity.js：发现与解析"]
  end
  subgraph Disk["本机磁盘"]
    B["~/.baton/：约 10 个 JSON、4 个 SQLite、JSONL 队列、若干目录"]
    T["~/.claude、~/.codex、~/.gemini：agent 自己的存储"]
  end
  W & A & L --> S --> R --> H
  H --> RT & AG & RP
  RT --> B
  RP --> T
  AG -->|"spawn CLI / RPC / sidecar"| T
```

**规模**（2026-11-28，按非空行计）：`src/` 约 18.2k 行、`web/src` 约 10.3k、`app/src` 约 19.2k、`test/` 约 18.4k。最大的几个文件是 `web/src/Conversation.tsx` 1632 行、`app/src/components/ui.tsx` 910、`src/http/handlers/turns.js` 825、`web/src/Shell.tsx` 805、`src/agent/terminal.js` 770、`src/agent/antigravityRun.js` 710。

### 3.2 应当保留的做法

这些设计经过实测与线上验证，重构时**原样保留**：

- **直接读 agent 的原生存储**（P1）。头部缓存只在文件缩短时失效，尾部缓存以 `(size, mtime)` 为键（`cache.js`）。
- **有界读取原语**：`jsonl.js`（`readHead` / `readTail` / `readRangeWithOffsets`）和 `paginate.js` 的 256 KB 起步、翻倍到 8 MB 的回溯窗口。
- **一轮一进程、消息走 stdin**（v1 §10）。轮次生命周期等于进程生命周期，崩溃不会留下半个会话。
- **发送幂等**：`requestId` 按（身份、身份代数、会话）划定作用域，回执至少保留 24 h（`runtime/receipts.js`）。
- **无状态设备凭据**：`d2.<deviceId>.<HMAC(token, principal:generation:deviceId)>`。吊销表只记作废的那一台（`http/auth.js`、`revocations.js`）。另有两种旧形态仍被接受：不分设备的共享凭据（`baton-session-v1` / `baton-principal-v1:<id>`）和不带代数的 `d1`（auth.js:70-100）。
- **路由表是唯一真源**，并有逐条可达性测试（`routes.js`、`test/routes.test.js`）。
- **源站标记 `X-Baton: 1`**：客户端用它区分 Baton 自己的错误、强制门户和隧道 502。
- **进程树回收**：Windows 用 `taskkill /t`；POSIX 用进程组，并用进程出生时间防 PID 复用（`agent/childTree.js`）。
- **测试隔离**：`BATON_DIR` 重定向，测试从不碰真实的 `~/.baton` 与 agent 目录。

### 3.3 主要问题

按影响排序。每一条都有代码证据，行号以 v0.2 为准。

| # | 问题 | 证据 | 后果 |
|---|---|---|---|
| Q1 | **两套执行引擎** | `handlers/create.js` 复制了 `turns.js` 的 `beginExecution`、`registerTurnHandle`、`settle` 等（create.js:314-383 对照 turns.js:443-504），两边已经分叉：create 的 settle 没有 `continueGoal` | 新建会话的第一轮和普通轮次行为不一致；修 bug 要改两处 |
| Q2 | **领域函数返回 HTTP 元组** | 内部调用方靠解析状态码做判断：`continueGoal` 写 `r.status===202 && r.body?.queued!==true`（turns.js:556），`reconcileQueues`、`promoteQueued` 也一样 | 领域逻辑与传输层耦合，测试和复用都困难 |
| Q3 | **「会话忙不忙」有 7 个真源** | `running` Set、磁盘上的最新轮次、`liveTurns` 句柄、`instance.executions`、`live.js` 的 busy/waiting、每条 SSE 流自己的 `current`、`unconfirmed` 状态 | 列表显示的和会话页显示的可能对不上；接管回来的孤儿进程在 `running` 里却没有句柄，按「停止」会悄悄变成一条 intent |
| Q4 | **互斥靠隐式约定** | 「一个会话同时只跑一轮」之所以成立，只是因为 `turns.latest()`（turns.js:316）与 `turns.start()`（434）之间恰好没有 `await` | 任何人加一个异步预检，就会重复拉起进程。这条约定没写在任何地方 |
| Q5 | **轮询无处不在** | 每条 SSE 连接各开一个 500 ms 的 `statSync` 定时器（follow.js:98，一个会话最多 16 条流）；每条流 15 s 一次 tick；`watchQueues` 每 5 s 一次；新建会话时拿到 providerId 之后、落地之前，每 300 ms 做一次**全量** `listChains()`（create.js:238-240，通常持续 1–2 s；会话迟迟不落地时最长 10 分钟） | N 个观看者就有 N 份重复读盘和解析；落地检测靠扫描三个 agent 的全部目录，而不是检查一个已知路径 |
| Q6 | **重启恢复有缺口** | ① 守护进程停机期间跑完的子进程一律记 `failed`，token 与事件数都丢了（runtime/turns.js:216-221）② 停止一个接管回来的孤儿进程时只写 intent，而 intent **只在启动时**消费（intents.js:50）③ 恢复流程结束的轮次不立即出队（要等 5 s 一次的 `watchQueues`），也从不推送 ④ 正常重启主动杀掉全部子进程（instance.js:68），崩溃后则走另一条路径（孤儿接管）。崩溃时子进程实际能否存活取决于平台（Windows 上非 detached 的子进程可能随 libuv 的 job object 一起退出），**未实测** ⑤ Claude/Codex 新建会话在落地前没有持久记录 | 用户看到的终态不准确；有些「停止」按了没有效果；崩溃窗口里可能留下没人管的子进程 |
| Q7 | **持久化碎片化** | `~/.baton` 下大约有 10 个 JSON（config、devices、revoked、push、prefs…）、3 个业务 SQLite（daemon-lock、send-receipts、principal-generations），外加每个需要读改写的 JSON 各一个 `.lock.sqlite`（json-store.js:9），还有 JSONL 队列和 runs/、intents/、session-creations/、asks/ 等目录。「出队 + 开始轮次 + 写回执」横跨三种存储，靠手写补偿来保持一致（`beforePublish`、`pendingRepair`、restore） | 一致性难以论证；没有 schema 版本，也没有迁移框架 |
| Q8 | **没有适配器接口** | 通用代码里约有 87 处按 agent 类型分支（repo.js 14、create.js 12、terminal.js 12、turns.js 7、sessioninfo.js 6…）；`summarizeTurn`、`eventsOf`、`defaultRunner` 遇到未知 agent 时都默认按 Codex 处理；agent 列表在 4 处以上各写一份 | 接入新 agent 要改十几个文件；默认值会把请求悄悄路由到错误的 agent |
| Q9 | **SSE 续传与会话换段** | 事件 id（`anchor#n`）与 SSE id（文件字节偏移）是两套空间；轮次帧和提问帧没有序号，快照与订阅之间漏掉的 `turn_control` 无从察觉。会话 key 编码的是文件相对路径（repo.js:208-216），每条流固定跟随一个文件，所以 Claude 压缩后写进**新文件**（= 新 key，agent-protocol §9.1）、Antigravity 在 `transcript` / `transcript_full` 之间切换时，客户端会一直停在旧 key 上，没有任何信号告诉它「这段已经有后继」 | 手机上看着会话停了，其实 agent 在新的那段里继续写 |
| Q10 | **无界增长** | `session-creations/*.json` 从不删除，索引 Map 跟着增长（creations.js）；`sessioninfo` 缓存、repo 的头尾缓存都没有淘汰；已删除会话的 `runs/` 不回收；`listTurns` 每次都读全部轮次 JSON | 长期运行后内存和磁盘慢慢膨胀 |
| Q11 | **客户端逻辑重复** | `runs.ts` 有两份（web 461 行、app 534 行，含空行），注释明确写着「两端不共享代码，改规则要两边一起改」；i18n、slash、attach 各两份；同时 web 又用 `../../app/src/...` 相对路径引用了 app 的 5 个模块 | 实际上既没做到不共享，也没做到正经共享；协议类型靠手抄（`app/src/api/types.ts`） |
| Q12 | **可观测性弱** | 82 处 `console.*`，没有结构化日志、请求 id 或指标；排查要读 `daemon.out.log` 原文 | 线上问题只能靠复现 |
| Q13 | **热路径上起子进程** | 每轮先查出进程出生时间，再写 stdin（spawn.js:197）。Windows 上这一步要启动 pwsh，macOS 上要跑 `ps`（processIdentity.js:46-49）。这个顺序是**有意的**：守护进程若在写入后、记录身份前崩溃，孤儿进程就无法安全地停止。另外每次 `cliLaunch('codex')` 都启动 pwsh 跑 `codex-runtime.ps1`，结果没有缓存 | 每轮多出可感知的延迟 |
| Q14 | **遗留代码** | `src/web/`（v1 原生 JS 页面）只在两份 dist 都没构建时才用到，tsc 也排除了它 | 维护负担，也是额外的攻击面 |

---

## 4. 目标架构总览

### 4.1 分层

```mermaid
flowchart TB
  subgraph T["传输层 http/"]
    RT2["声明式路由 + 中间件管线（认证 → 能力 → 作用域 → schema）"]
    SSE["SSE 网关（订阅 SessionHub）"]
  end
  subgraph AP["应用层 app/（用例）"]
    UC["SendMessage / CreateSession / Stop / Promote / Answer / SetGoal / 查询"]
  end
  subgraph D["领域层 core/（纯逻辑，不碰 fs 与 http）"]
    ACT["SessionActor（每会话串行邮箱）"]
    FSM["Turn FSM / Creation FSM / 队列策略"]
  end
  subgraph P["端口 ports"]
    AA["AgentAdapter"]
    ST["Store"]
    PS["ProcessSupervisor"]
    HP["HostMonitor"]
    FL["TranscriptFollower"]
  end
  subgraph I["基础设施 infra/ 与 adapters/"]
    CL["adapters/claude"]
    CX["adapters/codex"]
    AGY["adapters/antigravity"]
    DB["store/sqlite（baton.db）"]
    PR["process/（身份、树回收）"]
    FS["fs/（jsonl、follower、file-identity）"]
  end
  T --> AP --> D --> P
  AA --> CL & CX & AGY
  ST --> DB
  PS --> PR
  FL --> FS
  HP --> CL & AGY
```

**依赖方向只能向下。** 领域层不 import `node:http`，也不读写磁盘，只通过端口与外界交互。这是让 Turn FSM、队列策略能用纯单元测试覆盖的前提。

### 4.2 目标代码布局

```text
src/
  cli/            入口与子命令（start / pair / doctor / service / guest / tunnel）
  core/           领域层：session-actor.js、turn-fsm.js、creation-fsm.js、queue-policy.js、events.js
  app/            用例：send.js、create.js、stop.js、promote.js、answer.js、goal.js、queries.js
  adapters/
    index.js      适配器注册表（唯一的 agent 列表；现有的 src/agent/registry.js 写的是 Claude 桌面注册表，改名为 claude/desktop-registry.js）
    claude/       index.js discovery.js transcript.js runner.js catalog.js usage.js commands.js terminal.js ask/
    codex/        同上 + handoff.js（thread/queue/add）goal.js
    antigravity/  同上 + channels/（bridge.js acp.js cli.js）select.js
  infra/
    store/        db.js、migrations/NNN-*.js、repos（turns、queue、receipts…）
    process/      supervisor.js、identity.js（含 Windows 原生查询的缓存）、tree.js
    fs/           jsonl.js、follower.js、file-identity.js、paginate.js
    net/          push.js、tunnel.js、lan.js
    log.js        结构化日志
  security/       auth.js、principals.js、devices.js、scope.js、capabilities.js
  http/           server.js、router.js、middleware/、routes/*.js、sse/hub-gateway.js、errors.js
  protocol/       事件信封、错误码目录、JSDoc 类型（同时导出给客户端）
packages/         （npm workspaces，只给客户端用，守护进程不引入）
  protocol/       由 src/protocol 生成的 .d.ts 与错误码表
  client-core/    无头客户端 SDK：SSE 续传、发送意图、连接状态机、runs 分段、slash 解析、附件格式
  i18n/           共享文案目录（en / zh-CN）
  tokens/         设计 token（JSON → CSS 变量 + RN 主题）
web/  app/        两个界面外壳
```

`src/web/` 删除（Q14）。两份 dist 都缺失时，返回一页带修复指引的静态说明，提示先 `npm run build`。

### 4.3 一次发送的数据流（目标态）

```mermaid
sequenceDiagram
  participant C as 客户端
  participant H as HTTP 中间件
  participant U as SendMessage 用例
  participant A as SessionActor
  participant DB as Store（baton.db）
  participant AD as AgentAdapter
  participant P as 子进程
  participant HB as SessionHub
  C->>H: POST /api/v1/sessions/:key/messages {text, requestId, when}
  H->>H: 认证 → 能力 session.send → schema → 作用域
  H->>U: SendCommand
  U->>A: dispatch(Send)
  A->>DB: 事务：查回执 / 入队或建 Turn(Dispatching) / 写回执
  A-->>U: Accepted{turnId | queueId, replayed}
  U-->>C: 202
  A->>AD: plan(intent) → launch(plan)
  AD->>P: spawn（argv 固定，消息写 stdin）
  AD-->>A: RunEvent.started{identity}
  A->>DB: Turn → Running(owned)
  A->>HB: turn.changed(seq)
  P-->>HB: transcript 增长（follower 每会话一个）
  HB-->>C: SSE transcript.events(seq)
  AD-->>A: Outcome
  A->>DB: 事务：Turn → Ended(ok)、取下一条队列
  A->>HB: turn.changed(seq)、queue.changed(seq)
  A->>A: TurnEnded 管线：出队 → 目标续跑 → 推送
```

---

## 5. 领域模型与状态机

### 5.1 实体

| 实体 | 身份 | 真源 | 说明 |
|---|---|---|---|
| Principal | `id`（`owner` 或 guest id）+ `generation` | `principals.json` + 代数台账（baton.db） | owner 的 `roots = null`，即不受限 |
| Device | `deviceId` | baton.db `devices` | 凭据本身无状态；表里只放元数据和吊销时间 |
| Session（Member） | `key = <agent>:<base64url(相对路径)>` | agent 的 transcript 文件 | **不入库**（P1）。链（Chain）由适配器的 lineage 规则聚合 |
| Turn | `turnId`（uuid） | baton.db `turns` | 一次 agent 运行。新建会话的第一轮也是普通 Turn |
| QueueItem | `queueId` | baton.db `queue_items` | 带发送者身份和代数，跨重启保留 |
| Creation | `creationId` | baton.db `creations` | **所有 agent** 新建会话都有（现状只有 Antigravity 有） |
| Ask | `askId` | 内存 + baton.db `asks`（只用于审计和清理） | 挂起的 MCP 调用随进程而亡，不跨重启恢复 |
| Receipt | `token = sha256(key, principal, generation, requestId)` | baton.db `receipts` | 幂等回执，24 h / 10k 上限 |

### 5.2 Turn 状态机

排队中的消息是 `QueueItem`（独立的一行，还没有 turnId）；出队时在同一事务里删除该行并创建 Turn。下图里的 `Queued` 只是为了完整画出这段生命周期，它对应的是 QueueItem，不是 Turn 的一个状态。

```mermaid
stateDiagram-v2
  [*] --> Queued: 忙时发送（QueueItem）
  [*] --> Dispatching: 空闲时发送
  Queued --> Dispatching: 出队（删 QueueItem + 建 Turn，同一事务）
  Queued --> Cancelled: 撤回 / 身份被吊销 / 会话被删
  Dispatching --> Running: started{identity}
  Dispatching --> Ended: 启动失败（failed）
  Running --> Stopping: Stop（canStop）
  Running --> Ended: Outcome
  Stopping --> Ended: 进程退出（aborted）
  Running --> Orphaned: 守护进程重启，进程仍在（pid + 出生时间吻合）
  Orphaned --> Stopping: Stop（按已验证的身份杀进程树）
  Orphaned --> Ended: 进程退出（适配器从 transcript 推导结果，推不出来就记 detached）
  Cancelled --> [*]
  Ended --> [*]
```

`Running` 带一个子类型，用来显式表达现在散落在字段和内存 Map 里的含义：

| 子类型 | 含义 | canStop |
|---|---|---|
| `owned` | Baton 自己拉起、持有句柄 | ✓ |
| `monitored` | 桌面端（Antigravity 桥接、Claude Desktop）在跑，Baton 只观察 | ✗，提示去桌面端操作 |
| `adopted` | 恢复流程认领的桌面端轮次 | ✗ |

`Ended` 的结果集：`ok | failed | aborted | anomaly | handoff | unconfirmed | interrupted | detached`。

- `handoff`：Codex App 持有写锁，消息已转交它的队列（agent-protocol §15）。
- `unconfirmed`：桌面端轮次的结果无法归属。**它会阻塞自动出队**，要等用户显式「立即发送」或「提前」（沿用现有语义）。
- `interrupted`：守护进程停机期间进程已经退出，结果不可知，**并且**适配器也推不出来。
- `detached`：Orphaned 进程退出后，适配器能从 transcript 读出部分事实（例如 Codex 的 `task_complete`），但没有 stdout 摘要可以印证。

**转换表是代码，不是约定。** `core/turn-fsm.js` 导出 `transition(state, event) → state | IllegalTransition`。非法转换直接抛错并记日志；每一次合法转换都在同一事务里写库，并产出一条带 `seq` 的事件。

### 5.3 恢复时的结果推导

现状（Q6①）把停机期间结束的轮次一律记成 `failed`。目标态改由适配器的 `recover(turnRecord)` 给出判定：

| agent | 能读到的终态证据 | 推导结果 |
|---|---|---|
| Codex | **待实测**：Baton 目前拿不到本轮的 Codex `turn_id`（stdout 的 `turn.started` 没有载荷，agent-protocol §3），rollout 里 `task_complete` 的 error 字段形状也没有真实样本；还要排除成功轮次里的瞬时 `error` 记录（陷阱三） | 在拿到真实样本、写成金样本测试之前，按 `detached` 处理（P8） |
| Claude | transcript 尾部是本轮 user 记录之后的 assistant 收尾，没有 `is_api_error_message` | `detached`（Claude transcript 没有终态记录，不过度声称是 `ok`） |
| Antigravity | 摘要库 `status` 已回到 IDLE，且 transcript 有本轮的 `PLANNER_RESPONSE` | `detached` |
| 任何 agent | 什么都读不到 | `interrupted` |

客户端看到 `detached`（或将来的 `derived: true`）时，显示为「结果由记录推断」，与正常结束的轮次区分开。

### 5.4 Creation 状态机（所有 agent 统一）

```mermaid
stateDiagram-v2
  [*] --> Requested: 先写库，再做任何不可逆操作
  Requested --> Spawned: 进程已起 / 桥接 POST 已发
  Requested --> Failed: 预检失败（not_dispatched）
  Spawned --> Landed: 适配器 expectedSession() 命中，单次 stat 确认
  Spawned --> Unconfirmed: 投递结果不明（桥接超时、重启）
  Unconfirmed --> Landed: 恢复流程认领到唯一的物理会话
  Unconfirmed --> Failed: 证据表明未投递
  Spawned --> Failed: 落地前进程退出
  Landed --> [*]
  Failed --> [*]
```

- **落地检测不再全量扫描**（Q5）。每个适配器提供 `expectedSession(plan, runEvents)`：Claude 事先就知道 `--session-id`，因而知道文件路径；Codex 从 stdout 的 `thread.started` 得到 thread id，再定位 rollout；Antigravity 从桥接或 ACP 的结果拿到 conversation id。之后只需对单个路径 `stat`。
- **落地前的执行归谁**：落地之前没有 key，也就没有 actor。这段时间由应用层的 `CreationRunner` 持有 `Execution` 并消费它的事件流；落地那一刻向新建的 actor 投递 `Adopt{turn, execution}`，actor 以 `Running(owned)` 接手，后续事件改由 actor 消费（对应现状 create.js:270 的 `registerTurnHandle`）。客户端在落地之前拿不到 key，所以不会有发往这个会话的消息；`Adopt` 之前若已有同 key 的 actor（例如别的设备先打开了列表），`Adopt` 照样排进它的邮箱。
- **每个 202 都带 `statusUrl`**，客户端总能查到结果（修 Q6⑤）。
- **fork 也是一次 Creation**：`fork=true` 产生新 key，不再把分叉轮次记在父会话下、白占父会话的忙碌状态（现状见 turns.js:434）。

### 5.5 队列语义（沿用，写成规则表）

| `when` | 会话空闲 | Baton 的轮次在跑：`Running(owned)` | Baton 有记录、但只能观察：`Running(monitored / adopted)` 或无句柄的 `Orphaned` | 桌面端在跑、Baton 无记录（host busy） | 最新轮次是 `unconfirmed` |
|---|---|---|---|---|---|
| `auto` | 立即开跑 | 入队 | 入队 | 入队 | 入队（自动出队暂停） |
| `now` | 立即开跑 | 入队（插队的正确做法是先停掉它，见 `interrupt`） | 入队 | **照发**：会话开在 App 里时由 App 自己排队；没开着时可能让对话树分叉，这是用户自己选的代价（agent-protocol §11.5） | 照发 |
| `interrupt` | 立即开跑 | 插到队首 + 停止当前轮次，停下后第一个取它（agent-protocol §21） | 409 `stop_unavailable`，队列不变（turns.js:329-332）。目标态里 `Orphaned` 能按已验证身份停止，因此改为插队 + 停止 | 等同 `now` | 等同 `now` |

目标态只是把这张表写成 `core/queue-policy.js` 里的纯函数，**除 `Orphaned` 那一格外不改变语义**。

`waiting`（桌面上有对话框在等人）**不阻塞发送**，只在列表上显示琥珀色提示（agent-protocol §11.4，owner 决定）。

---

## 6. 运行时核心：SessionActor 与 SessionHub

### 6.1 SessionActor

每个会话 key 对应一个内存中的 actor，带一个**串行异步邮箱**。所有会改变该会话运行态的操作都必须经过 `actor.dispatch(cmd)`：

```text
Send | Interrupt | Promote | CancelQueued | Stop | Answer | SetGoal | Adopt
HostChanged | ExecutionEvent | ExecutionExited | Recovered | Tick
```

`Tick` 是 actor 自己按需排的定时命令，用于：重试因瞬时原因（缺凭据、cwd 暂时读不到）没能出队的消息，按指数退避，上限 60 s（替代现状 `watchQueues` 承担的重试职责，turns.js:616）；对有订阅者的会话每 15 s 重新校验一次订阅者的凭据是否已被吊销（沿用现状 tick 的鉴权复查，sessions.js:283）。

actor 持有的状态：

```js
{
  key, agent,
  turn: TurnState | null,        // 来自 baton.db，actor 是它在内存里的唯一持有者
  queue: QueueItem[],            // 同上
  execution: Execution | null,   // 适配器返回的句柄
  host: 'idle' | 'busy' | 'waiting' | 'unknown',
  pendingAsk: Ask | null,
  goalRuns: number,
  hub: SessionHub,               // 订阅者与事件环
}
```

**它一次性替换掉** Q3 里的 `running`、`liveTurns`、`instance.executions`、`goalRuns`、每条流的 `current` 和 `activeStreams`。列表页和会话页的忙碌状态都读 `actor.snapshot()`，复杂度 O(1)（G3）。

**生命周期**：actor 按需创建。没有轮次、没有排队、没有订阅者并且空闲超过 5 分钟后回收，下次访问时从库重建。常驻 actor 数因此只与「活跃会话数」成正比，与会话总数无关（P12）。

**互斥由结构保证**（P10、修 Q4）：邮箱一次只处理一条命令；命令处理函数内部可以 `await`，下一条命令要等它结束才开始。跨会话的操作（例如身份吊销后清理队列）由应用层分别给各个 actor 投递命令，不直接改别人的状态。

### 6.2 TurnEnded 管线

正常结束、恢复结束、新建会话的第一轮结束，都走**同一条**管线（修 Q1 与 Q6③）：

1. 在一个事务里写终态、取下一条队列。
2. 如果终态是 `unconfirmed` → 停在这里，不出队、不续跑（自动出队暂停，等用户显式操作，§5.5）。
3. 如果有下一条 → 在同一事务里开始新轮次（QueueItem → Dispatching）。
4. 否则，如果适配器声明 `goal.driver = 'baton'`、且目标仍为 active → 目标续跑（最多连续 30 轮，沿用现状）。只有 Codex 需要 Baton 驱动续跑：`codex exec` 跑完一轮就退出（agent-protocol §20）。Claude 和 Antigravity 的 `/goal` 由 CLI 自己的 Stop hook 续跑，声明为 `goal.driver = 'agent'`，管线不介入。
5. 否则 → 按发起者身份推送「轮次结束」。

### 6.3 SessionHub 与事件信封

每个会话**一个** follower、**一份**归一化结果，扇出给所有订阅者（修 Q5、Q9）：

```js
// 统一信封（§9.3 定义线上格式）
{ epoch, seq, type, payload, cursor? }
// type ∈ transcript.events | turn.changed | queue.changed | ask.opened | ask.closed
//      | host.changed | session.superseded | resync | gap
// cursor = { fileId, offset }，只有 transcript.events 带，fileId 来自 file-identity.js
```

- `epoch` 在守护进程每次启动时随机生成；`seq` 在 hub 内单调递增。SSE 的 `id:` = `epoch.seq`。
- hub 保留一个环形缓冲（默认 2000 条或 4 MB，先到为准）。客户端重连时带上 `Last-Event-ID`：epoch 相同且 seq 仍在缓冲内 → 原样重放；否则 → 发一条 `resync`，附带当前快照（轮次、队列、提问、transcript 游标）。客户端拿游标调用 `GET /api/v1/sessions/:key/events?after=<cursor>` 补齐缺口（§9.3）；缺口太大（超过 4 MB，沿用现状阈值）时，服务端只返回最近一个窗口并标 `gap`，客户端按 `nextBefore` 向前翻页，与已有事件按 id 合并。
- **会话换段显式通知**（修 Q9）。Claude 压缩后写入新文件、Antigravity 在两种 transcript 之间切换时，新文件是**另一个 key**。actor 在 TurnEnded 和 HostChanged 时调用适配器的 `discovery.lineage` 检查本链是否出现了更新的成员；出现时向旧 key 的订阅者发 `session.superseded{ successorKey }`，客户端自动切换过去并保留滚动位置。
- **同一路径被原地改写**（文件缩短或 `fileId` 变化）时，follower 不再沿用旧偏移，而是发出 `resync`。
- 队列和轮次变化成为一等事件，不再搭 15 s tick 的便车。SSE 层只保留 `: ping` 心跳（15 s，Cloudflare 的 100 s 超时要求它存在）；凭据复查移到 actor 的 `Tick`（§6.1）。
- 每个会话的并发订阅上限保持 16（现状 sessions.js:224），超出时返回 429 与可操作的提示。

### 6.4 跟随策略：保留 stat 轮询，但每会话只有一个，并且自适应

v1 §8 用实测否决了 Windows 上的 `fs.watch`（漏事件、重复触发、深层目录下 `recursive` 会静默失效），这个结论仍然成立。目标态**不引入 `fs.watch`**，改为：

| 会话状态 | 轮询间隔 |
|---|---|
| Baton 的轮次在跑（不论有没有订阅者：轮次结束时要统计事件数，§6.6），或 host busy | 250–500 ms |
| 有订阅者但看起来空闲 | 1 s。Codex 没有 hostProbe，桌面 App 里跑着的 Codex 轮次在 Baton 看来永远是「空闲」，所以这一档必须满足 G2 的 1 s 目标 |
| 无订阅者且没有 Baton 的轮次 | 停止 |

成本模型（沿用 v1 实测）：单文件 `stat` 约 0.1 ms。观看者从 1 个增加到 16 个，读盘次数不变。G2 的 p95 ≤ 1 s 针对的是**有订阅者**的会话。

### 6.5 HostMonitor

一个全局组件，按 TTL（默认 3 s）读取各适配器的 `host.probe()`（Claude 读 `~/.claude/sessions/<pid>.json`，Antigravity 读摘要库）。只把**发生了变化**的会话以 `HostChanged` 投给对应 actor，由 actor 决定是否出队。它替换掉现状每 5 s 一次的 `watchQueues` 全局扫描，以及每个请求、每个 key 各调一次 `live()` 的做法。`watchQueues` 原有的「瞬时失败后重试出队」职责由 actor 的 `Tick` 接手（§6.1）。

### 6.5b 会话列表

P1 不允许为会话建持久索引，但列表请求不必每次全量收集（现状 repo.js:172-205 每次请求都 collect，再对每个 key 调一次 `live()`）。目标态在内存里维护一份**派生**的列表快照：

- 失效依据是 v1 §8 的廉价层：各扫描根目录的 `readdir` + 文件 `stat` + 标题源小文件的 mtime。请求到来时只做廉价层比对，变化了的成员才重读头尾（走头尾缓存）。
- 忙碌状态直接读各 actor 和 HostMonitor 的快照，不再按 key 调用 `live()`。
- 快照只是备忘，不是真源（同 v1 §8 对派生缓存的论证）：比对不上就丢弃重建。
- 目标：300 条链的列表请求 p95 ≤ 150 ms（§13.3）。

### 6.6 背压与容量

| 资源 | 上限 | 溢出时 |
|---|---|---|
| 每个订阅者的发送缓冲 | 1 MB | 不再直接断开连接（现状 4 MB 就断）。改为发送 `gap{resumeCursor}`，该订阅者转入拉取模式，追上后恢复推送 |
| hub 环形缓冲 | 2000 条 / 4 MB | 最旧的条目淘汰；之后来的重连走 resync |
| 头部 / 尾部 / sessioninfo 缓存 | LRU，按条数和字节数双限（默认 2000 条 / 64 MB），以文件身份（而非路径）为键 | 淘汰后按需重读 |
| 常驻 actor | 只保留活跃会话 | 空闲回收（§6.1） |
| 子进程 stdout 保留窗口 | 头 32 行 + 尾 8 MB（沿用） | 事件数改由 follower 统计，不再从截断后的 stdout 估算 |

### 6.7 关停策略

现状：正常关停时主动杀掉全部自己拉起的子进程，只留下桌面端那种只能观察的轮次（instance.js:43-75）。崩溃后走孤儿接管。

目标态**暂不改变默认行为**（默认 `kill`），先补一次实测，再决定是否引入 `detach`：

- **要实测的事**：Windows 上非 detached 的子进程（spawn.js:109）在父进程退出时是否会被一并结束（libuv 可能把它们放进带 `KILL_ON_JOB_CLOSE` 的 job object）；如果直接子进程会被结束而孙进程存活，孙进程的 stdio 管道会断。在三个平台上各验证一次「守护进程被杀 → agent 进程是否存活 → transcript 是否写完」。
- **detach 的代价**：脱离之后 Baton 读不到 stdout，而 `done` 判据（Claude 的 `is_error`、Codex 的 `turn.completed`）都在 stdout 里。轮次结果只能按 §5.3 推导，多数会落到 `detached`。
- 实测通过后再提供 `config.shutdownPolicy = 'detach'` 作为可选项，用于「升级重启时不打断正在跑的轮次」的场景，并验证新版本守护进程接管旧版本子进程的情形。

### 6.8 热路径上的进程身份查询

- **保持「先记录身份、再写 stdin」的顺序**（processIdentity.js:73-74、spawn.js:197）。它保证守护进程在任何时刻崩溃时，带着 prompt 在跑的子进程都有可验证的身份，之后可以被安全地停止（P6、§3.2 的 PID 复用防护）。
- 加速手段是把查询本身变快：Windows 上改由常驻的 pwsh 辅助进程应答（每个守护进程只起一个，按 stdin/stdout 行协议批量处理），macOS 上用一次 `ps` 批量查询并缓存。
- 只有在**本进程仍持有子进程句柄**的前提下，才允许在身份查到之前按 PID 降级处理（例如用户在这一瞬间按了停止）。这个降级不写进持久记录。
- `codex-runtime.ps1` 的结果按（Codex 安装路径、mtime）缓存，Codex App 升级后自动失效。

---

## 7. Agent 适配层

### 7.1 接口

```ts
type AgentId = string; // 由 registry 登记，通用代码不写字面量

interface AgentAdapter {
  id: AgentId;
  displayName: string;
  capabilities(): Capabilities;                  // 静态声明 + 探测结果，可缓存

  discovery: {
    roots(): RootSpec[];                         // 扫描范围，只允许 stat / readdir 与小索引文件
    listMembers(): Promise<MemberRef[]>;
    head(ref: MemberRef): Promise<HeadFacts>;    // 父指针、首句、cwd、元数据
    tail(ref: MemberRef): Promise<TailFacts>;    // 末条标题、最后活动
    title(ref: MemberRef, src: TitleSources): Title;   // 含 tier: 1 | 2 | 3
    lineage(ref: MemberRef, head: HeadFacts): ChainLink;
    isHidden(ref: MemberRef, head: HeadFacts): boolean; // 子 agent、墓碑、killed…
  };

  transcript: {
    locate(ref: MemberRef): TranscriptFile;      // 含 fileId，压缩或切换后会变化
    normalize(record: unknown, anchor: Anchor): BatonEvent[];
    info: InfoReducer;                           // 现 sessioninfo.js 的 apply*
    fileEdits?(ref: MemberRef, budget: Budget): Promise<FileEdit[]>;
  };

  runner: {
    plan(intent: TurnIntent, ctx: RunContext): LaunchPlan | Rejection; // argv / env / stdin / 通道
    launch(plan: LaunchPlan, sup: ProcessSupervisor): Execution;
    expectedSession?(plan: LaunchPlan, ev: RunEvent): SessionLocator | null; // 新建落地
    recover(rec: TurnRecord): Promise<RecoveryVerdict>;                     // §5.3
  };

  host?: { probe(): Promise<Map<ProviderId, HostState>> };
  catalog: { models(o?: { force?: boolean }): Promise<Catalog>; defaults?(): Promise<Defaults> };
  usage?: { read(o?: { force?: boolean }): Promise<Usage> };
  commands?: { list(cwd: string): Promise<SlashList> };
  goal?: { driver: 'agent' | 'baton'; read(ref: MemberRef): Promise<Goal | null>; set(ref: MemberRef, objective: string): Promise<void>; clear(ref: MemberRef): Promise<void> };
  terminal?: { interactiveArgv(ref: MemberRef, prefs: Prefs): Argv };
  permissions: PermissionTable;                  // 闭合枚举，flag 永不出服务端
  doctor(): Promise<Check[]>;                    // 版本指纹 + 格式漂移检查
}

interface Execution {
  identity: Promise<ProcessIdentity | null>;
  events: AsyncIterable<RunEvent>;   // started{providerId} | progress | ask | handoff | line
  stop(reason: string): Promise<StopAck>;  // 不可停时返回 { ok: false, code: 'desktop_control' }
  done: Promise<Outcome>;            // 由适配器自己的判据得出（Claude 看 is_error，Codex 看 turn.completed…）
}
```

`Execution` 用一个事件流替换掉现状被多次调用、每次传入不同形状的 `onStart(handle)` 回调（Antigravity 先传 `{kill}`，再反复传 `{canStop:false, monitor}`，每次都写盘并广播）。

### 7.2 能力声明（现状映射）

| 能力 | Claude Code | Codex | Antigravity |
|---|---|---|---|
| `stop` | ✓（进程树） | ✓（进程树） | 取决于通道：bridge ✗（只观察）；ACP ✓（`session/cancel`）；CLI ✓ |
| `ask`（轮内提问） | ✓ 每轮注入 MCP `mcp__baton__ask` | ✗ 没有按轮添加 MCP 的参数（§7.6 已知差距） | ✗ ACP 的权限请求目前一律回 cancelled |
| `hostProbe` | ✓ `~/.claude/sessions/<pid>.json` | ✗ 没有可靠信号（agent-protocol §11.3） | ✓ 摘要库 `CASCADE_RUN_STATUS_RUNNING` |
| `fork` | ✓ `--fork-session` | ✓ `exec fork` | ✗ |
| `handoff`（会话被桌面端占用） | 隐式：桌面 App 开着时 `-p --resume` 走它的消息管道 | ✓ 写锁冲突 → `thread/queue/add` | ✓ bridge 投递 |
| `goal` | `/goal` 消息；CLI 自己续跑（`driver: 'agent'`） | ✓ goals 库只读 + app-server 写 + Baton 驱动续跑（`driver: 'baton'`） | `/goal` 消息（`driver: 'agent'`） |
| `effort` | 按模型（官方目录） | 按配置 | 按模型（启发式判断） |
| `mentionSigil` | `/` | `$` | `/` |
| `titleTier1` | 桌面注册表 | `session_index.jsonl` | 摘要库 `title` |
| `usage` | OAuth usage 接口（官方账号登录时可用，需经 `settings.json` 里的 `HTTPS_PROXY`；走中转时不可用，agent-protocol §13） | app-server `account/rateLimits/read` | `agy --print=/usage` |

客户端从 `GET /api/v1/capabilities` 读到这张表（§9.5），据此决定显示哪些按钮。不再在客户端硬编码「Codex 用 `$`」这类规则。

### 7.3 注册与约束

- `adapters/index.js` 是**唯一的 agent 列表**。权限表、创建校验、终端、key 解码全部从这里读。
- lint 规则：在 `src/core`、`src/app`、`src/http`、`src/infra` 里出现与 agent 名称字面量的比较即报错（oxlint 自定义规则，或一条简单的 grep 测试）。
- 没有任何默认值会回退到某个具体 agent：未知 agent 直接返回 `unknown_agent` 错误（修 Q8）。

### 7.4 Antigravity 的通道选择收进适配器

三通道（bridge / ACP / CLI）的选择规则与完成推断状态机（`awaitingIdle`、`sawRunning`、`coldBoundary`…）留在 `adapters/antigravity/` 内部，对外只表现为一个 `Execution`。通道选择写成一张显式规则表：

| 条件 | 通道 |
|---|---|
| product = `antigravity`，权限 = default，没有 effort，没有切换模型，桌面桥接在线 | bridge |
| 桌面未开 / `antigravity-ide` 会话 / 选了 plan、edits、auto、bypass / 指定 effort 或模型 | ACP（`agy acp --stdio --app-data-dir=<product>`） |
| `antigravity-cli` 会话或 CLI 新建 | CLI stream-json |

通道一旦选定就写进 Turn 记录（`channel` 字段），恢复和诊断时都可见。

### 7.5 格式漂移检测

各 agent 的输出 schema 都**没有公开文档**，而且会随版本变化（agent-protocol §15、§17 都踩过）。目标态做三件事：

1. **版本指纹**：每个适配器在 `doctor()` 里读取 CLI 版本（结果缓存），与自己声明的 `testedVersions` 比对。遇到未测试过的版本时，在 `/api/v1/health` 的 `degraded` 字段和启动横幅里提示，不阻塞使用。
2. **金样本契约测试**：`test/fixtures/<agent>/<version>/` 存放**真实捕获、经过脱敏**的 transcript 片段与 stdout，旁边放期望的归一化结果。适配器的 `normalize` 和 `done` 判据必须在所有已登记版本上通过。新增判据时必须附上真实样本（P8）。
3. **运行时哨兵**：`normalize` 遇到未知的记录类型时计数，不抛错；计数在诊断接口里可见。某个版本突然多出大量未知类型，就是格式变了的信号。

### 7.6 已知差距（如实保留）

- Codex 没有轮内提问通道：`codex exec` 无法只为某一轮加一个 MCP 服务器，而改用户的全局配置不在 Baton 的职责之内。
- Claude 在 `-p` 模式下没有 `AskUserQuestion`，权限请求会快速失败，没有审批桥。
- 「往正在跑的轮次里插一句话、但不打断它」（Codex `turn/steer`、Claude 的 stream-json 输入）需要改成长驻进程模式，见 §15 ADR-5。

---

## 8. 持久化

### 8.1 原则

- **只存 transcript 里没有的东西**（P1）。会话列表、标题、内容一律不入库。
- **人会手改的放 JSON，机器维护的放 SQLite**。
- 用 `node:sqlite`，不违反 P3。WAL + `synchronous=FULL`：Baton 的写入量很小（每轮几次），代价可以忽略，换来「已返回 202 的发送在断电后仍然在库里」（G4）。现状里 `writeJsonAtomic` 带 `flush`（json-store.js:22），但 `runs/` 的轮次记录、队列 JSONL 和审计日志的追加都不 fsync。
- CLI（`baton pair`、`baton guest`）与守护进程会同时写库：统一设置 `busy_timeout = 2000`，写事务一律 `BEGIN IMMEDIATE`。

### 8.2 目标目录

```text
~/.baton/
  config.json          人改：host、port、allowSend、publicUrl、workspacesRoot、shutdownPolicy…
  principals.json      人改：guest 声明（也可以用 `baton guest add/remove`）
  token                32 字节随机，0600
  baton.db             机器维护（及 -wal、-shm）
  daemon.lock          单实例锁（SQLite BEGIN EXCLUSIVE，沿用现有机制）
  cache/               可随时删除：commands/、catalogs/、sandbox-doctor.json…
  run/                 进程级临时文件：ask/<turnId>.json（0600）、antigravity-bridges/<pid>.json
  logs/                baton-YYYYMMDD.jsonl（轮转，§12.1）、daemon.out.log（崩溃时的 stderr）
  pairing-qr.svg       0600，用完即删
```

### 8.3 baton.db 表结构（概要）

| 表 | 主要列 | 替代现状 |
|---|---|---|
| `schema_meta` | `PRAGMA user_version` + 迁移记录 | 无 |
| `turns` | id, session_key, principal_id, generation, state, sub_state, outcome, derived, channel, pid, pid_birth, pgid, owner_epoch, can_stop, stop_reason, request_id, queue_id, tokens_json, error_json, started_at, ended_at | `runs/<key>/<turnId>.json` |
| `queue_items` | id, session_key, position (REAL), principal_id, generation, text, fork, attachments_json, request_id, created_at | `queue/<key>.jsonl` |
| `receipts` | token PK, kind, ref_id, signature, expires_at | `send-receipts.sqlite` |
| `creations` | id, agent, cwd, principal_id, state, delivery, provider_id, session_key, evidence_json, created_at, updated_at | `session-creations/*.json`（目前只有 Antigravity） |
| `intents` | id, turn_id, kind, created_at, consumed_at | `intents/*.json` |
| `asks` | id, turn_id, session_key, state, payload_json, expires_at | `asks/` |
| `session_prefs` | session_key PK, model, effort, updated_at | `prefs.json` |
| `devices` | device_id PK, principal_id, generation, label, user_agent, created_at, last_seen_at, revoked_at | `devices.json` + `revoked.json` |
| `push_subscriptions` | endpoint PK, principal_id, device_id, keys_json, created_at | `push.json` |
| `principal_generations` | id PK, generation, legacy, allow_send | `principal-generations.sqlite` |
| `audit` | seq PK, ts, type, principal_id, device_id, session_key, payload_json | `audit.log`（`baton audit export` 可导出为 JSONL） |

**关键事务**（修 Q7）：「查回执 → 出队 → 建 Turn → 写回执 → 写审计」在**一个**事务里完成。`beforePublish`、`pendingRepair`、restore 这些补偿逻辑全部删除。

### 8.4 保留策略（P12）

| 数据 | 保留规则 |
|---|---|
| turns | 每个会话最近 50 条（沿用）；会话文件已消失 30 天后整组删除 |
| receipts | 过期即删，上限 10k（沿用） |
| creations | 终态 7 天后删除 |
| intents | 消费后 24 h 删除 |
| asks | 关闭后 24 h 删除 |
| audit | 默认 180 天；可配置 |

每天由后台任务执行一次（守护进程启动后 10 分钟首跑），在诊断接口里报告删除了多少条。

### 8.5 迁移

1. 启动时检查 `user_version`。为 0 且存在旧文件 → 运行 `migrations/001-import-v02.js`：在一个事务里导入全部旧状态。
2. 旧文件**不删除**，移到 `~/.baton/legacy-v0.2/`，旁边写一份 `MANIFEST.json`。
3. **回滚不能只是把旧文件挪回去**：那样会丢掉迁移之后的所有写入，其中最危险的是迁移后做的设备吊销（被吊销的设备会重新可用）。因此提供 `baton migrate --export-v02`，把当前库反向导出成 v0.2 的文件布局（至少包含 `revoked.json`、`devices.json`、队列与未结束的轮次），再降级。
4. 导入过程**不覆盖** `config.json`、`principals.json`、`token`。
5. 迁移失败 → 拒绝启动，并给出可操作的错误（P4），不允许半迁移状态继续运行。
6. 之后每次 schema 变更追加一个迁移文件，只许前进；每个迁移都有一条从 fixture 库升级的测试。

---

## 9. 协议：HTTP 与 SSE v1

### 9.1 版本化

- 新路径一律挂在 `/api/v1/` 下，**一次切换，不保留旧路径**（owner 2026-11-28 决定：所有设备都是自己的，网页和 PWA 由守护进程直接提供，会一起升级）。旧路径在 v0.3 返回 404，并在 `fix` 里提示刷新页面。
- 资源命名统一为名词：`POST /api/v1/sessions/:key/messages`（原 `/send`）、`POST /api/v1/sessions/:key/turns/:turnId/stop`（原 `/stop`）、`/queue/:id/promote`、`/queue/:id`（DELETE，原 `/queue/cancel`）。
- 现状只接受 GET/POST。v1 加入 DELETE 与 PATCH，同时更新 CORS 允许的方法（server.js:134）和跨源写入判定 `isCrossOriginWrite`（server.js:146），让它把 DELETE / PATCH 也当作写请求。

### 9.2 声明式路由与中间件

```js
// http/routes/sessions.js
route({
  name: 'sendMessage',
  method: 'POST',
  path: '/api/v1/sessions/:key/messages',
  auth: 'device',                 // public | device | owner | local-owner | ask-token
  capability: 'session.send',     // §10.3 授权检查
  session: 'scoped',              // 自动 getSession + 作用域判定，越界返回 404
  body: schemas.SendMessage,      // 轻量校验器（零依赖，src/protocol/schema.js）
  handler: (ctx) => app.sendMessage(ctx),  // 返回领域结果，不返回 HTTP 元组
  map: {                          // 领域结果 → HTTP
    Accepted: 202, Replayed: 202, Conflict: 409, Rejected: (r) => r.httpStatus,
  },
});
```

管线固定为：**解析路径 → 认证 → 能力 → 读取请求体（有上限）→ 读完后重新认证（沿用 `runAfterRead`）→ schema 校验 → 会话作用域 → 用例 → 结果映射**。现在散落在 `server.js` 里的 `/api/pair`、`/api/unpair`、`/api/ask` 特例，改写成 `auth: 'public'` 或 `auth: 'ask-token'` 的普通路由。

### 9.3 SSE 线上格式

```text
id: 7f3a9c.1042
event: transcript.events
data: {"v":1,"seq":1042,"cursor":{"fileId":"…","offset":18234411},"events":[…]}

id: 7f3a9c.1043
event: turn.changed
data: {"v":1,"seq":1043,"turn":{"id":"…","state":"running","sub":"owned","canStop":true}}

event: resync
data: {"v":1,"reason":"file_switched","snapshot":{…}}

: ping
```

- 连接建立后先发 `snapshot`（轮次、队列、提问、host、transcript 游标），再推增量。客户端不再需要单独请求 `/state`；`/state` 保留给不用 SSE 的调用方。
- **拉取接口**：`GET /api/v1/sessions/:key/events?before=<offset>&limit=N` 向前翻页（沿用现状）；新增 `?after=<fileId>:<offset>&limit=N` 向后补齐，`fileId` 与当前文件不符时返回 409 `cursor_stale` 并附上最新游标。resync 和 gap 之后的补齐都走这个接口。
- 旧的 `/api/sessions/:key/stream` 与 v0.2 帧格式一并删除，不维护两套格式。

### 9.4 错误码目录

`src/protocol/errors.js` 集中登记每个错误码：`code`、HTTP 状态、默认 `message` / `fix` 的 i18n key、是否可重试。客户端从 `packages/protocol` 拿到同一张表，按 `code` 显示本地化文案和动作按钮（例如 `send_disabled` → 「查看如何开启」）。服务端仍然返回人类可读的 `message` / `fix`，保证 P4 对不认识新错误码的旧客户端同样成立。

### 9.5 能力协商

`GET /api/v1/capabilities` 返回：

```json
{
  "server": { "version": "0.3.0", "protocol": 1, "readOnly": false, "features": ["sse.v1", "creations.all"] },
  "principal": { "id": "owner", "isOwner": true, "capabilities": ["session.read", "session.send", "…"] },
  "agents": {
    "claude": { "available": true, "degraded": null, "stop": true, "ask": true, "fork": true, "mentionSigil": "/", "permissionModes": ["default", "plan", "edits", "bypass"] },
    "codex":  { "available": true, "degraded": "untested_version:0.170.0", "stop": true, "ask": false, "…": "…" }
  }
}
```

`/api/health` 保持轻量（用于确认源站与身份），能力信息移到这里，并让客户端缓存 60 s。

### 9.6 协议类型的单一来源

`src/protocol/*.js` 用 JSDoc 定义请求、响应和事件类型，`tsc --declaration --emitDeclarationOnly` 生成 `packages/protocol/index.d.ts`。客户端只从 `@baton/protocol` 导入类型，不再手抄 `types.ts`（修 Q11）。CI 检查生成物与源码同步。

---

## 10. 安全模型

### 10.1 威胁模型

| 威胁来源 | 能做什么 | 防线 |
|---|---|---|
| 公网攻击者（经隧道） | 扫端口、暴力试配对码、重放凭据 | 12 位 CSPRNG 配对码 + 单 IP 与全局限速；HMAC 设备凭据；吊销即时生效 |
| 恶意网页（用户浏览器里的另一个站点） | CSRF、跨源读取 | `SameSite=Lax` + `isCrossOriginWrite` 检查（Sec-Fetch-Site / Origin）；默认不开 CORS，开启时不带 credentials |
| 隧道运营方（如 Cloudflare） | 看到明文，并能篡改分发的网页 JS | **无法在浏览器形态下消除**（§10.4）；靠 Baton 自身认证兜底 |
| 本机其他用户或进程 | 读 `~/.baton` | token 与敏感文件 0600；本机专属路由检查 loopback 且没有代理头 |

**guest 和 agent 不在威胁模型里**（owner 2026-11-28 决定）。guest 只发给 owner 绝对信任的人。给他单独的工作区目录，只是为了让 owner 和 guest 的工作目录各归各的、不混在一起，**不是安全边界**。因此：

- 不做 guest 层面的权限隔离、agent 沙箱或链接越界防护，后续设计也不再考虑这些。
- agent 以 owner 的系统账号运行，权限档位只有 owner 设置的那一份全局值，guest 同样适用。
- 现有的几条规则照旧保留，但不作为扩展方向：guest 列表只显示自己工作区的会话、越界的 key 返回 404、只有 owner 能铸配对码。

### 10.2 认证（沿用并收敛）

- 设备凭据：`d2.<deviceId>.<HMAC>`，按身份代数派生，无状态校验。
- 本机 Bearer：`~/.baton/token` 直接认证为 owner，仅供本机工具使用。
- **v0.3 直接停用旧凭据**（owner 2026-11-28 决定：所有设备都是 owner 自己的）。v0.2 仍然接受两种旧形态：加入设备号之前的共享凭据（`baton-session-v1` / `baton-principal-v1:<id>`，`isLegacy`）和不带身份代数的 `d1`。v0.3 两种都拒绝，没有过渡开关。仍持有旧凭据的设备会收到 401，重新扫码配对一次即可。认证代码里的旧分支随之删除，`npm run revoke-legacy` 也一并移除。

### 10.3 授权

不新增权限体系，只把现在散落在各 handler 里的检查集中到路由中间件（§9.2）：

| 检查 | 规则（与现状相同） |
|---|---|
| 守护进程天花板 | `--read-only` 或 `allowSend: false` 时，发送、新建、上传、建目录、出队全部拒绝，对所有身份生效 |
| owner 专属 | 铸配对码、改权限档位、查看用量、打开本机终端（另需本机请求） |
| guest 工作区视图 | 列表和按 key 访问只限自己工作区内的会话，越界返回 404。这是整洁需求，不是安全边界 |
| 设备管理 | owner 可管全部设备，guest 只能管自己的 |

handler 不再各自检查 `config.allowSend`，统一由中间件判定。

### 10.4 E2EE 立场（继承 v1）

浏览器客户端的代码由隧道方分发，在这种形态下宣称 E2EE 是误导。只有原生客户端（`app/` 的 iOS / Android 构建）才能做载荷层加密：代码不经隧道方分发，就不存在「用对方分发的代码防对方」的死结。目标态在协议里**预留** `encryption` 能力位，但 v0.3 不实现。

---

## 11. 客户端架构

### 11.1 决策：保留两个外壳，共享一个无头核心

桌面 Web（宽屏、三栏、键盘优先）和手机 PWA（拇指区、触摸、原生手势）的交互模型确实不同，强行合成一套会两头都差。但**业务规则只该有一份**。现状是两头落空：注释声称两端不共享代码，web 却用相对路径引用了 app 的 5 个模块（Q11）。

| 层 | 归属 | 内容 |
|---|---|---|
| `@baton/protocol` | packages/protocol | 由服务端生成的类型与错误码表 |
| `@baton/client-core` | packages/client-core | `BatonClient`（fetch 封装、`X-Baton` 源站判定、401 / 拦截识别）、`SessionStream`（SSE v1：epoch.seq 续传、resync、去重合并）、`ConnectionMachine`（online / reconnecting / resyncing / unauthorized / unreachable / intercepted）、`SendIntent`（requestId 生成与重试窗口）、`runs`（分段与计数）、`slash`（光标处词法、按能力表选 sigil）、`attachments`（附件清单格式，目前是三端约定的协议）、`drafts` |
| `@baton/i18n` | packages/i18n | en / zh-CN 文案目录与 key 类型 |
| `@baton/tokens` | packages/tokens | 颜色、字号、间距、圆角、动效曲线（JSON），生成 `tokens.css` 和 RN 主题 |
| 外壳 | web/、app/ | 只负责渲染、布局、平台能力（推送、相机扫码、haptics、安全存储） |

`client-core` 不依赖 React，状态以可订阅的 store 暴露。web 用 `useSyncExternalStore` 接入，app 用 Zustand 适配。它的单元测试在 Node 下直接运行。

### 11.2 工程组织

- 根目录启用 **npm workspaces**：`packages/*`、`web`、`app`。`npm run setup` 只需要一次 `npm ci`。
- 守护进程的 `package.json` 仍然**零 `dependencies`**（P3）；workspaces 只影响开发依赖与客户端构建。
- 发布 tarball 只包含 `src/`、`scripts/`、`sidecars/`、`web/dist/`、`app/dist/`，不包含 `packages/` 源码。

### 11.3 信息架构（两端统一的概念，各自的布局）

| 概念 | 桌面 Web | 手机 |
|---|---|---|
| 会话列表（按工作区分组，显示运行 / 等待 / 排队徽标） | 左栏，常驻 | 首页 Tab |
| 会话 | 中栏：对话流 + 输入框 + 队列条 | 推入栈的页面 |
| 检查器（计划 / 目标 / 文件改动 / 用量 / 会话配置） | 右栏，可折叠 | 会话页的底部抽屉 |
| 新建 | `Ctrl+N` / 命令面板 | 首页的浮动按钮 → 全屏 |
| 设置（设备、配对、权限档位、语言、主题） | 模态窗 | 设置 Tab |

体验上的改进点：

- **连接状态统一呈现**：由 `ConnectionMachine` 驱动同一套状态文案。重连补上消息后显示「已补上 N 条」分界线（现状只有手机端有）。
- **会话列表虚拟化**：链数已经超过 270（2026-09-28 的统计），两端都改为虚拟列表。手机端要在 iOS 真机验证滚动后才能合入。
- **由能力驱动界面**：停止按钮、提问卡片、fork、slash sigil、权限档位都从 `/capabilities` 读，不再在界面里写死 agent 判断。
- **大组件拆分**：`Conversation.tsx`（1632 行）拆成 `Stream`、`TurnBlock`、`ToolRun`、`Composer`、`QueueBar`；手机的 `ui.tsx`（910 行）按组件拆文件。

### 11.4 推送

沿用无载荷推送 + Service Worker 回拉 `/api/push/latest` 的模型（通知内容永远是此刻的真实状态，也不把会话内容交给推送服务）。推送按 principal 分区（沿用现状）。

---

## 12. 可观测性与运维

### 12.1 结构化日志

- `infra/log.js`：`log.info('turn.ended', { turnId, key, agent, outcome, ms })`，写入 `~/.baton/logs/baton-YYYYMMDD.jsonl`，单文件 10 MB，保留 5 个。
- 每个 HTTP 请求分配 `reqId`，写进响应头 `X-Request-Id`，并沿调用链传到用例和 actor。轮次相关的日志都带 `turnId`。
- **脱敏是默认行为**：不记消息正文、凭据、token、完整路径（路径只记 cwd 的哈希和末段）。
- `console.*` 只保留启动横幅和致命错误，其余全部改用 logger（Q12）。

### 12.2 诊断

- `GET /api/v1/diagnostics`（owner，本机或已配对设备都可调用）：版本、uptime、epoch、actor 数、follower 数、SSE 连接数、各会话队列长度、最近 50 条错误（只含错误码）、适配器指纹与 `degraded` 状态、未知记录类型计数、baton.db 大小与上次回收结果。
- `baton doctor --bundle`：输出一份脱敏的单一 JSON（doctor 检查结果 + 诊断快照 + 最近 1000 行日志），用户可以附进 issue。

### 12.3 配置

- `config.json` 有 schema（`src/protocol/config-schema.js`）。启动时校验，未知键给警告，非法值拒绝启动并说明哪个键错了（P4）。
- 运行期可热改的键（`permissionMode`、`defaultEffort`）显式列成白名单；改其他键需要重启，由 `baton doctor` 提示。
- 环境变量统一以 `BATON_` 开头（`BATON_DIR`、`BATON_PORT`…）。优先级：命令行参数 > 环境变量 > `config.json` > 默认值。

### 12.4 进程托管

- 新增 `baton service install|uninstall|status`，取代 `npm run autostart`：
  - macOS 用 `launchd`，Linux 用 `systemd --user`（沿用现有模板）。
  - Windows 默认用「启动」文件夹快捷方式加 pwsh 守护循环（`start-daemon.ps1`）。原因是部分环境的组策略禁止计划任务（v1 实测 `0x80070005`）。允许计划任务的机器可以选 `--scheduler task`。
- 守护进程**启动时的环境快照**（来自哪个宿主、读到了哪些 `ANTHROPIC_*` / Codex 变量，只记有无、不记值）写进诊断。agent-protocol §12 记录过的「外部工具改了凭据变量，运行中的守护进程看不到」这类问题，因此能直接定位。
- `watchdog.ps1` 的健康检查改为调用 `/api/v1/health`，判据与 `baton service status` 共用同一份实现。

---

## 13. 测试与质量

### 13.1 测试金字塔

| 层 | 覆盖内容 | 运行时机 |
|---|---|---|
| 纯单元 | Turn / Creation FSM 转换表、队列策略、授权检查、schema 校验、`client-core` | 每次提交 |
| 适配器契约 | 金样本 fixtures：`normalize`、`done` 判据、`expectedSession`、`recover`（§7.5） | 每次提交 |
| 存储 | 迁移（从 v0.2 fixture 目录升级）、关键事务、保留策略 | 每次提交 |
| 集成 | 真 HTTP 服务器 + 假 agent（`test/e2e/agent.mjs`）：发送、排队、插队、停止、重启恢复、resync | 每次提交，三平台矩阵 |
| 端到端 | Chromium 驱动两个界面：配对、发送、断线重连、多设备 | CI 三平台 |
| 漂移哨兵 | 对本机真实 CLI 做只读探测（`--no-session-persistence` / `--ephemeral`，遵守 agent-protocol §0） | 手动或本机定时，不进 CI |

新增的属性测试：对 actor 随机投递命令序列，断言「同一会话同时最多一个 Running」「已接受的 requestId 只产生一个 Turn 或 QueueItem」。

### 13.2 类型与静态检查

- 服务端继续 `checkJs`（零构建，P3），按目录逐步开启 `strict`：`core/` 与 `protocol/` 先开，再推到 `app/`、`security/`。
- 新增 lint 规则：通用层禁止 agent 字面量比较（§7.3）；`core/` 禁止 import `node:fs`、`node:http`、`node:child_process`。
- REVIEW.md 里的七条必查不变量保持不变。本文的 P10–P12 加进 REVIEW.md 的必查项。

### 13.3 性能基线（CI 中做回归门槛）

| 指标 | 目标 |
|---|---|
| `GET /sessions`，300 条链（合成 fixture） | p95 ≤ 150 ms |
| SSE 连接到首个 snapshot | ≤ 300 ms |
| 16 个订阅者观看同一个运行中的会话 | 读盘次数与 1 个订阅者相同 |
| 空闲 1 小时 | 不随时间增长的定时器数与内存 |
| 175 MB transcript 打开会话页 | 读取字节数 ≤ 8 MB（沿用 v1 的断言） |

---

## 14. 演进路线

每个阶段都能独立发布、独立回滚。顺序的依据是：先修**不改架构**就能修的可靠性缺口，再统一存储（actor 依赖事务性存储），然后才动运行时核心和协议。

```mermaid
flowchart LR
  P0["阶段 0：止血与观测"] --> P1["阶段 1：统一存储"]
  P1 --> P2["阶段 2：运行时核心"]
  P2 --> P3["阶段 3：适配器接口"]
  P2 --> P4["阶段 4：协议 v1 + 客户端核心"]
```

| 阶段 | 内容 | 退出标准 |
|---|---|---|
| **0 止血与观测** | 结构化日志与 `reqId`；`/diagnostics`；运行期消费 stop intent，并支持停止接管回来的孤儿进程（Q6②）；恢复结束的轮次也出队、推送（Q6③）；creations 回收；缓存加 LRU（Q10）；codex-runtime 与出生时间查询加缓存（Q13） | 现有测试全绿；新增针对 Q6②③ 和 Q10 的回归测试；空闲 24 h 内存平稳 |
| **1 统一存储** | baton.db + 迁移框架 + v0.2 导入器；turns、queue、receipts、creations、intents、prefs、devices、push 入库；「出队 + 开始 + 回执」单事务；删除补偿逻辑 | 从真实 v0.2 目录（脱敏 fixture）迁移通过；回滚演练（把 legacy 目录挪回去再降级）通过 |
| **2 运行时核心** | SessionActor、Turn / Creation FSM、TurnEnded 管线、SessionHub（每会话一个 follower、环形缓冲）、HostMonitor；create 与 send 合并成一条执行路径；`Execution` 端口；三平台的「守护进程被杀 → 子进程存活」实测（§6.7） | 属性测试通过；Q1、Q3、Q4、Q5 的指标达到 §13.3 的目标；三平台 e2e 通过 |
| **3 适配器接口** | registry；三个 agent 迁入 `adapters/*`；能力声明；金样本契约测试；版本指纹与漂移哨兵；通用层零 agent 字面量 | lint 规则开启且为零；新增一个**测试用的假 agent 适配器**，不改通用代码即可接入 |
| **4 协议 v1 + 客户端核心** | `/api/v1` 一次切换、删除旧路径；声明式路由与中间件（集中现有授权检查）、错误码目录、`/capabilities`、SSE v1；停用旧凭据（§10.2）；`packages/*`；两个外壳迁到 `client-core`；删除 `src/web/` | web 与 app 不再有重复的 runs、i18n、slash 实现；两个客户端在新服务端上通过 e2e；旧路径返回 404 |

原先的「阶段 5：安全收紧」（realpath 作用域、guest 沙箱默认值）按 owner 2026-11-28 的决定取消。停用旧凭据并入阶段 4。

---

## 15. 决策记录

| # | 决策 | 与以往的关系 | 备选方案 | 理由 |
|---|---|---|---|---|
| ADR-1 | 会话不入库，transcript 是唯一真源 | **沿用** v1 §3 | 建会话索引库 | 自建身份映射必然漂移；头尾扫描已经够快（v1 实测 285 个文件 106 ms） |
| ADR-2 | Baton 自己的状态统一放进一个 SQLite | **改变**：现状是 10 个 JSON + 4 个 SQLite + JSONL 混用 | 继续用文件；换嵌入式 KV | 跨实体事务是刚需（Q7）；`node:sqlite` 已在用，不新增依赖 |
| ADR-3 | 每会话一个 actor，串行邮箱 | **新增** | 全局锁；数据库行锁 | 把隐式互斥（Q4）变成结构保证；顺带统一忙碌真源（Q3） |
| ADR-4 | 保留 stat 轮询，每会话一个、自适应间隔 | **沿用** v1 §8 对 `fs.watch` 的否决 | `fs.watch` 加兜底轮询 | Windows 上 `fs.watch` 不可靠的结论没有被推翻；单文件 stat 0.1 ms，收益不足以抵消复杂度 |
| ADR-5 | 继续一轮一进程；长驻 stream-json 进程留到「轮内插话」需求明确后再实测 | **沿用** v1 §10 | 每个会话一个长驻进程 | 进程生命周期等于轮次生命周期，崩溃语义最简单；插话（steer）的帧格式需要另行实测 |
| ADR-6 | 两个界面外壳 + 共享无头核心 | **改变**：推翻 2026-09-14 桌面 Web 设计 §2 的「两端不共享代码」 | 合并成一个响应式客户端；维持现状 | 交互模型差异真实存在；业务规则重复已经造成分叉（Q11） |
| ADR-7 | `/api/v1` 一次切换，不保留旧路径 | **新增**（owner 2026-11-28 决定） | 旧路径保留一个次版本 | 所有设备都是 owner 自己的，网页和 PWA 随守护进程一起升级；不必维护两套协议 |
| ADR-8 | 服务端维持 JS + JSDoc + `checkJs`，逐目录开 strict | **沿用** | 改写成 TypeScript 并加构建 | 「零构建」让发布与调试最简单；JSDoc 足以生成客户端类型 |
| ADR-9 | 关停时默认仍杀掉自己拉起的子进程；`detach` 在三平台实测可行后作为可选项 | **待实测**（owner 2026-11-28 同意此方案） | 默认 detach | Windows 上子进程能否在父进程退出后存活未经验证；detach 会丢失 stdout 里的终态判据（§6.7） |
| ADR-10 | 不为 guest 做权限隔离：作用域维持字面路径比较，不加 agent 沙箱 | **沿用**（owner 2026-11-28 决定） | 两侧取 realpath；guest 默认受限档 | guest 只给绝对信任的人；单独的工作区只为整洁（§10.1） |
| ADR-11 | 删除 `src/web/` v1 页面 | **改变** | 保留作兜底 | 两份 dist 都缺失时给出构建指引已经足够；少一套要维护的界面 |

---

## 16. 风险与已定决策

### 16.1 风险

| 风险 | 可能性 | 影响 | 缓解 |
|---|---|---|---|
| v0.2 → v0.3 迁移在用户机器上失败 | 中 | 高（无法启动） | 失败即拒绝启动且不改旧文件；legacy 目录 + MANIFEST；迁移 fixture 覆盖真实脱敏样本 |
| actor 重构引入新的竞态 | 中 | 高 | 属性测试；阶段 2 之前先把现有 e2e 补全成回归基线；灰度开关 `config.runtime = 'legacy' | 'actor'` 保留一个版本 |
| agent CLI 格式在重构期间变化 | 高 | 中 | 阶段 3 之前先把金样本测试建起来（可以提前到阶段 0 做） |
| 启用 detach 后，新旧版本守护进程对孤儿进程的认领不兼容 | 低 | 中 | Turn 记录带 `owner_epoch` 与 schema 版本；不认识的记录一律按 PID 观察、不杀 |
| 协议一次切换后，PWA 缓存着旧页面代码 | 中 | 低 | Service Worker 升版本号并在激活时清缓存；旧页面调到已删除的旧路径时收到 404，提示刷新 |

### 16.2 已拍板的决定（2026-11-28）

1. **guest 的权限隔离**：不做。guest 只给绝对信任的人，单独的工作区目录只为了让工作目录分开、不乱。realpath 作用域、guest 沙箱默认值等设计全部取消，后续也不再考虑（§10.1、ADR-10）。
2. **关停策略**：先在三平台实测「守护进程退出后子进程能否存活」；可行就提供 `detach` 作为可选项，默认仍然杀（§6.7、ADR-9）。
3. **旧凭据**：v0.3 直接停用共享凭据和 `d1`，不设过渡期（§10.2）。
4. **旧接口**：`/api/v1` 一次切换，不保留旧路径（§9.1、ADR-7）。

### 16.3 实施时要补齐的细节

本文没有展开、但对应阶段开工前必须写清楚的点：

- **附件留存**：`<cwd>/.baton-uploads/` 目前不回收。P12 要求给它定保留规则；附件在 agent 用户的工作目录里，删除前要征得 owner 同意，默认只报告占用、不自动删除。
- **guest 工作区的创建**：`workspacesRoot/<id>` 在启动时建出（沿用现状），迁到 `baton guest add` 时要保证幂等。
- **标题生成**（`agent/title.js`）：作为 Claude 适配器 `create` 流程的旁路任务，失败不影响落地；结果写注册表的读回再改规则保持不变。
- **Antigravity 桌面恢复的检查点**（`desktopRecovery`、`reportMonitor`）：迁移后改为 `Execution.events` 里的 `progress` 事件，由 actor 写入 Turn 的 `evidence` 列。
- **VAPID 密钥**：随推送订阅迁入 baton.db 后，私钥仍需 0600 级别的保护。建议私钥继续放单独文件，库里只存公钥与订阅。
- **PWA 缓存切换**：`/api/v1` 上线时，Service Worker 必须更新版本号并在激活时清掉旧缓存，避免缓存的旧 JS 去调已经删除的旧路径。

---

## 17. 附录

### 17.1 术语

| 术语 | 含义 |
|---|---|
| 会话（Member） | 一份 agent transcript 文件对应的对话，key = `<agent>:<base64url(相对路径)>` |
| 链（Chain） | 由 fork、压缩换段、多个 rollout 段聚合成的同一条对话线，列表按链展示 |
| 轮次（Turn） | 一次 agent 运行：一条用户消息到 agent 停下 |
| host busy / waiting | 桌面端或终端里的 agent 正在跑 / 正在等人操作，由适配器的 `host.probe()` 得到 |
| handoff | 会话被桌面 App 占用时，把消息交给 App 自己的队列 |
| 第 1 档标题 | 与桌面 App 显示同源的标题（注册表 / session_index / 摘要库） |
| epoch.seq | SSE 事件 id：守护进程启动时的随机数 + hub 内单调递增的序号 |
| resync | 服务端无法从客户端给出的位置续传时，下发快照并要求客户端重拉历史窗口 |

### 17.2 现状文件 → 目标模块映射

| 现状 | 目标 |
|---|---|
| `src/http/handlers/turns.js` | `app/send.js`、`app/stop.js`、`app/promote.js`、`core/session-actor.js`、`core/queue-policy.js`；进程启动部分移到 `adapters/*/runner.js` |
| `src/http/handlers/create.js` | `app/create.js` + `core/creation-fsm.js` + 各适配器的 `expectedSession` |
| `src/runtime/turns.js`、`queue.js`、`receipts.js`、`creations.js`、`intents.js`、`prefs.js` | `infra/store/*` + `core/turn-fsm.js` |
| `src/runtime/live.js` | `adapters/claude/host.js`、`adapters/antigravity/host.js` + `core/host-monitor.js` |
| `src/runtime/bus.js`、`src/follow.js`、`src/http/sse.js` | `core/session-hub.js`、`infra/fs/follower.js`、`http/sse/hub-gateway.js` |
| `src/repo.js`、`providers.js`、`titles.js`、`chain.js` | `app/queries.js`（跨 agent 聚合）+ 各适配器的 `discovery` |
| `src/claude.js`、`codex.js`、`antigravity.js`、`sessioninfo.js` | 各适配器的 `transcript.normalize` 与 `transcript.info` |
| `src/agent/args.js`、`adapt.js`、`spawn.js` | 各适配器的 `runner.plan`、`Execution.done` + `infra/process/supervisor.js` |
| `src/agent/antigravity*.js` | `adapters/antigravity/channels/*` + `select.js` |
| `src/agent/codexQueue.js`、`codexGoal.js`、`codexRpc.js`、`codexRuntime.js` | `adapters/codex/handoff.js`、`goal.js`、`rpc.js`、`runtime.js` |
| `src/agent/catalog.js`、`defaults.js`、`src/models.js`、`usage.js`、`commands.js` | 各适配器的 `catalog`、`usage`、`commands` |
| `src/agent/terminal.js` | `app/terminal.js`（各平台的启动器）+ 各适配器的 `terminal.interactiveArgv` |
| `src/http/auth.js`、`principals.js`、`devices.js`、`revocations.js`、`scope.js` | `security/*`；集中的授权检查放在 `security/capabilities.js` |
| `src/http/routes.js`、`server.js` | `http/router.js`、`http/middleware/*`、`http/routes/*` |
| `app/src/api/{runs,slash,sse,types,delivery,eventHistory,sendWindow}.ts`、`web/src/{runs,slash,api,sendIntent}.ts` | `packages/client-core`、`packages/protocol` |
| `web/src/i18n.ts`、`app/src/i18n.ts` | `packages/i18n` |
| `web/src/tokens.css`、`app/src/theme/tokens.ts` | `packages/tokens` |
| `src/web/*` | 删除 |
| `src/ask/*` | `adapters/claude/ask/`（MCP 服务器与配置写入）+ `app/answer.js`（回答用例）+ actor 的 `pendingAsk` |
| `src/upload.js`、`handlers/files.js`、`dirs.js`、`handlers/dirs.js`、`export.js` | `app/files.js`、`app/dirs.js`、`app/export.js`，路径判定统一走 `security/scope.js` |
| `src/push.js`、`qr.js`、`pair-client.js`、`pairargs.js` | `infra/net/push.js`、`security/pairing.js`、`cli/pair.js` |
| `src/permission.js` | 各适配器的 `permissions` 表 + `app/settings.js`（档位读写） |
| `src/doctor.js` | `cli/doctor.js`，聚合各适配器的 `doctor()` |
| `src/http/static.js` | `http/static.js`（去掉 legacy 分支） |
| `src/agent/sandbox.js`、`preflight.js`、`title.js` | `adapters/codex/sandbox.js`、各适配器 `runner.plan` 里的预检、`adapters/claude/title.js` |
| `src/agent/childTree.js`、`src/runtime/processIdentity.js` | `infra/process/tree.js`、`infra/process/identity.js` |
| `src/agent/registry.js`（写 Claude 桌面注册表） | `adapters/claude/desktop-registry.js` |

### 17.3 现状基线数据（用于衡量改进）

| 项 | v0.2 数值 | 来源 |
|---|---|---|
| 通用代码里的 agent 类型分支 | 约 87 处 | 2026-11-28 代码扫描 |
| 「忙碌」真源数 | 7 | §3.3 Q3 |
| `~/.baton` 下的独立持久化文件 / 目录种类 | 约 20 | §3.3 Q7 |
| 每条 SSE 连接的定时器 | 2 个（500 ms follower + 15 s tick） | `follow.js`、`sessions.js` |
| 新建会话落地检测 | 拿到 providerId 后每 300 ms 全量扫描，直到落地（通常 1–2 s，最长 10 分钟） | `create.js` |
| `console.*` 调用 | 82 处 | 代码扫描 |
| 客户端重复实现（runs / i18n / slash / attach / drafts） | 5 组 | §3.3 Q11 |
