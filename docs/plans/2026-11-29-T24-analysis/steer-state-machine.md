# pi-agent-core 1.5.1：`Agent.steer()` 语义与循环状态机（只依据源码）

- 来源：`dist/agent.js`、`dist/agent-loop.js`、`dist/types.d.ts`（下文简写 `A:`、`L:`、`T:`），路径
  npm 包 `@earendil-works/pi-agent-core@1.5.1` 的 `dist/`（与仓库 node_modules 中安装的逐字相同）。
  已用 `diff -r` 核对它与仓库 `node_modules/.pnpm/@earendil-works+pi-agent-core@1.5.1_*/` 下的安装版本**逐字相同**。
- 没有引用 decisions/018 或 design.md 的任何转述。
- 结论都用探针做了实测：`scripts/t24-analysis/steer-probe.mjs`（用 pi-ai 的 `createFauxCore` 作假模型，并记录每次模型请求里的 user 消息）。
  每条结论后面的「探针 X」指这份脚本里的用例，输出贴在第 6 节。

> **勘误（2026-11-29，追加；正文不改）**：1.2 状态图中 `Streaming --> Ending: stopReason=error|aborted` 一条画成直接进入 Ending，不准确。`L:148-158` 的硬退出路径在返回前仍会 `await config.finishTurn?.(...)`、发出 `turn_end` 和 `agent_end`，只是**不取队列**（取队列只在 `L:90`、`L:116`、`L:191`）。所以硬退出时落在 finishTurn 钩子或 turn_end 监听器里的插话同样留在队列、属于 V2，记账应报"未送达"。结论"硬退出不经过 D1"不变。由 T24-1 性质测试加入"模型出错"轮次后发现（提交 0afed49，反例已固定为用例）。

> **修订（2026-11-29，T24-3，追加；正文不改）**：3.1 INV 与 3.3 的记账按作者的送达三分类改为**按请求**定义（作者 2026-11-29："送达定义统一为三类，每条插话恰好属于其一：已送达（出现在请求中且得到回应）、未送达-queued（从未进入请求）、未送达-no_response（进入请求但无回应）。"）。3.3 中按会话记录（`message_end`）区分的 `undelivered` / `in-transcript-unanswered` 作废，改为在流式函数边界按引用观察（实现 `packages/engine-runner/src/steer-ledger.ts`，规范 `contracts/engine.md` 2.5）。V5 仍是 `no_response`；只写入记录、却没有任何请求带着它的插话（runner 不用 prepareRequest/transformContext，实际不会出现）现在是 `queued`。

---

## 0. 机制总览（先看这个）

1. `steer(m)` 只做一件事：同步地把 `m` 放进 `steeringQueue` 的队尾（`A:187-189` → `A:66-68`）。
   它**不检查**是否正在运行，也不发任何事件，任何时候调用都会入队。
2. 队列只在**取出点**被读取（`getSteeringMessages` → `steeringQueue.drain()`，`A:335-341`）。
   取出点是 `drain()`：在 `"all"` 模式下取出全部，在 `"one-at-a-time"` 模式下只取出队首一条（`A:72-82`）。
   默认是 `"one-at-a-time"`（`A:141`），运行中也能用 setter 修改，改动从下一个取出点起生效（`A:173-175`）。
3. 取出的消息会先暂存在局部变量 `pendingMessages` 里。到下一次模型请求之前，循环逐条为它们发出
   `message_start`/`message_end` 事件，并 push 进循环上下文（`L:121-127`）。
   `Agent` 收到 `message_end` 时会把消息追加到 `state.messages`，也就是写入会话记录（`A:407-410`）。
   随后依次执行 `prepareRequest` → `transformContext` → `convertToLlm` → `streamFn`（`L:128-146`、`L:265-281`）。
4. 一共有 4 个取出点：
   - **D0**：运行开始时（`L:90`）。如果是从 `continue()` 进入、且最后一条消息是 assistant，这一次会被跳过（`A:263-265`、`A:336-339`）。
   - **D1**：每个正常回合结束之后，前提是 `finishTurn` 没有返回 end（`L:191`）。
   - **D2**：`prepareNextTurn` 之后，并且**只在 D1 什么都没取到时**才会执行（`L:112-117`）。
   - **D3**：空闲时调用 `continue()`、且最后一条消息是 assistant 时，被取出的 steer 会直接当作 prompt 使用（`A:262-266`）。
5. 下面三种情况**不会**再去读队列：
   - 模型回复为 error/aborted 时的硬退出（`L:148-158`）；
   - `finishTurn` 返回 `{action:"end"}`（`L:186-189`）；
   - 最后一次 D1 之后到 `finishRun` 之间：这段时间里会等待 `getFollowUpMessages` 和 `agent_end` 的监听器（`L:197`、`L:212`、`A:436-438`）。

   落在这三种情况里的 steer 会**静默留在队列中**，没有任何事件或返回值告诉调用方。

---

## 1. 状态机

### 1.1 状态定义

| 状态 | 代码位置 | 说明 |
|---|---|---|
| **Idle 空闲** | `activeRun === undefined`（`A:390`） | 没有在运行；`isStreaming=false`（`A:386`） |
| **Start 启动** | `A:345-357` → `L:48-61`/`L:64-75` | 设 `activeRun`、`isStreaming=true`；发 `agent_start`、`turn_start`、prompt 的 message 事件；**D0** 在 `L:90` |
| **PrepareNextTurn 准备下一轮** | `L:97-119` | 只在第二轮及以后执行：先调 `prepareNextTurn` 钩子（`L:98`），再按条件执行 **D2**（`L:115-117`），然后发 `turn_start`（`L:118`） |
| **Inject 注入待送消息** | `L:121-127` | `pendingMessages`（steer/follow-up/prepared 消息）发 `message_end` 事件并 push 进上下文 |
| **PrepareRequest** | `L:128-144` | 钩子可以替换整个 context、model 和 thinking level |
| **Streaming 流式生成** | `L:146` → `L:265-340` | `transformContext`、`convertToLlm`、`getApiKey`，再调 `streamFn`；每个 delta 都会发 `message_update` 并等待监听器（`L:306-310`） |
| **ToolExec 工具执行** | `L:161-177`、`L:372-470` | 并行模式：先逐个准备，再 `Promise.all` 一起执行（`L:419-459`）；顺序模式：逐个执行（`L:383-411`） |
| **FinishTurn 回合收尾** | `L:178-185` | 调 `finishTurn` 钩子，再发 `turn_end` 并等待监听器 |
| **PollSteer** | `L:186-194` | 如果 decision 是 end，就直接进 Ending；否则执行 **D1**（`L:191`） |
| **PollFollowUp** | `L:197-210` | 内层循环退出后，取 follow-up 队列；explicitContinuation 的处理也在这里 |
| **Ending 结束中** | `L:157`/`L:187`/`L:212` 发 `agent_end` | 依次等待各监听器；此时 `isStreaming` **仍为 true**（`T:359` 的注释："remains true until awaited agent_end listeners settle"） |
| **Failure 异常收尾** | `A:361-363`、`A:368-384` | executor 抛异常时（例如监听器或钩子抛错），补发一组合成的 message_end/turn_end/agent_end 事件 |
| **Aborting 中止中** | `A:221-223` | **不是独立的代码状态**，只是 `signal.aborted=true` 这个标志。它在 Streaming 或 ToolExec 里改变后续走向（见 1.3） |
| → `finishRun` → Idle | `A:385-391` | `isStreaming=false`、清 `activeRun`；`prompt()` 和 `waitForIdle()` 的 promise 在这里 resolve |

### 1.2 mermaid

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Start: prompt() / continue()
    Start --> Inject: D0 取 steering (L:90)
    Inject --> PrepareRequest
    PrepareRequest --> Streaming
    Streaming --> Ending: stopReason=error|aborted<br/>硬退出, 不取队列 (L:148-158)
    Streaming --> ToolExec: 有 toolCall
    Streaming --> FinishTurn: 无 toolCall
    ToolExec --> FinishTurn: 全部工具 settle (L:459)
    FinishTurn --> Ending: finishTurn→end<br/>不取队列 (L:186-189)
    FinishTurn --> PollSteer
    PollSteer --> PrepareNextTurn: D1 (L:191)<br/>[hasMoreToolCalls || steering 非空]
    PollSteer --> PollFollowUp: [无工具续轮 && steering 空]
    PollFollowUp --> PrepareNextTurn: [followUp 非空 || explicitContinuation]
    PollFollowUp --> Ending: 否则 (L:210-212)
    PrepareNextTurn --> Inject: prepareNextTurn 钩子 →<br/>D2 仅当 D1 为空 (L:115-117)
    Ending --> Idle: agent_end 监听器 settle → finishRun (A:385-391)
    Start --> Failure: 抛异常
    Inject --> Failure: 抛异常
    Streaming --> Failure: 抛异常
    ToolExec --> Failure: 抛异常
    Failure --> Idle: 合成 agent_end → finishRun

    note right of Streaming
      abort(): 由 provider 返回 aborted
      → 硬退出, steering 留在队列
    end note
    note right of ToolExec
      abort(): 工具收到 signal, 结果照常产出
      → FinishTurn → D1 **照常取出** steering
      → Inject 写入会话记录 → 下一次请求带 aborted signal
      → 硬退出（steer 进了记录, 但模型没有回应）
    end note
```

### 1.3 中止（abort）的走向

- `abort()` 只调用 `abortController.abort()`，**不碰队列**（`A:221-223`）。空闲时调用是空操作（`activeRun` 为 undefined）。
- **在 Streaming 中中止**：streamFn 的约定是"失败以 stopReason aborted 的消息编码在流里"（`T:11-16`），
  faux 在每个分块前都会检查 signal（`faux.js:235-246`）。于是走 `L:148-158` 硬退出，**不经过 D1**。
- **在 ToolExec 中中止**：
  - 并行模式下，尚未开始的工具直接得到 "Operation aborted" 结果（`L:441-449`），已经开始的工具自己处理 signal；
  - 顺序模式下，当前工具结束后 `break`（`L:408-410`）。
  - 无论哪种模式，都会回到 `L:171-185`：FinishTurn → **D1 照常取出**（`L:191`）→ PrepareNextTurn → Inject（steer 被写入 `state.messages`）
    → Streaming（`L:276` 把已中止的 signal 传给 streamFn）→ provider 返回 aborted → 硬退出。
  - 探针 E 实测：第 2 次请求里包含 `["P","S"]`，`aborted:true`；会话记录里有 S；队列为空。
- **在 FinishTurn 或 PrepareNextTurn 中中止**：结果同上。D1/D2 照常取出，下一次请求被中止。

---

## 2. steer 在每个状态下的行为

"入队"永远是同步发生的（`A:187-189`）。下表关心的是：**哪个取出点把它取走、它出现在哪一次请求里**。
设 Rk 表示第 k 次 `streamFn` 调用。

| 调用 steer 时所处的状态 | 何时出队 | 出现在哪次请求里 | 依据 / 实测 |
|---|---|---|---|
| **Idle（从没跑过，或上次运行已结束）** | 留在队列里，直到下一次 `prompt()` 的 D0；或 `continue()` 的 D3 / D0 | 下一次运行的**第一个请求**，排在新 prompt **之后**（上下文顺序为 `[…, P, S]`） | `L:53`（prompt 先进上下文）→ `L:90` → `L:121-124`；探针 A：`R1.users=["P","S"]` |
| Idle，之后调用 `reset()` | **被清掉，没有任何通知** | 永远不会出现 | `A:243-244`；探针 H |
| Idle，之后调用 `continue()`（最后一条是 assistant） | D3：被取出，并当作 prompt 使用（`skipInitialSteeringPoll`） | 这次 continue 的 R1 | `A:262-266`；探针 I |
| **Start**（在 agent_start 或 prompt 消息事件的监听器里） | D0 | 本次运行的 R1 | `L:55-60` 先于 `L:90` |
| **Streaming**（transformContext、convertToLlm、streamFn、message_update 监听器期间） | 当前请求**已经构造好**，所以要等这一回合结束后的 D1 | 下一次请求 R(k+1)。即使本回合是纯文本、没有工具调用，D1 取到消息也会**多跑一轮** | `L:191-194`、`L:95`；探针 B：`R2=["P","S"]` |
| **ToolExec**（含并行时部分工具已完成的时刻；含 before/afterToolCall 钩子） | 必须等**全部工具** settle（`Promise.all`，`L:459`）之后的 D1。当前 assistant 消息里的工具调用**不会被跳过** | R(k+1) | `T:241-243` 的注释与代码一致：`L:146` 到 `L:177` 之间没有任何读取队列的点；探针 G |
| **FinishTurn**（finishTurn 钩子、turn_end 监听器期间） | 返回 decision≠end：D1 → R(k+1)。返回 decision=end：**留在队列里** | 返回 end 时，本次运行内不会出现 | `L:184-191`；探针 F |
| **PrepareNextTurn**（钩子运行期间，比如压缩上下文） | 如果 D1 什么都没取到，D2 会把它取走 → 进入**这一次**请求。如果 D1 已经取到东西（**无论哪种 mode**），它要等再下一个 D1 | 前一种是 R(k+1)；后一种是 R(k+2) | `L:115-117`；探针 K（`"all"` 模式下 `DURING_PREP` 进的是 R3 而不是 R2） |
| **Inject / PrepareRequest**（steer 消息自己的 message_end 监听器、prepareRequest 钩子期间） | 本次的 `pendingMessages` 已经定下，所以要等这一回合之后的 D1 | R(k+2) 相对于正在注入的那次 | `L:121-127` |
| **PollFollowUp / Ending**（agent_end 监听器期间，`isStreaming` 仍为 true） | **不会再被取出**，静默留在队列里 | 本次运行内不会出现；下一次 `prompt()` 时作为"空闲 steer"进入 R1 | `L:197-212`；探针 C：运行结束后 `hasQueuedMessages()=true`、`isStreaming=false` |
| **在 Streaming 中被中止**的运行（abort 前后入队的 steer 都算） | 硬退出，**不取队列**，留在队列里 | 本次运行内不会出现 | `L:148-158`；探针 D |
| **在 ToolExec/FinishTurn/PrepareNextTurn 中被中止**的运行 | D1 照常取出 | 出现在**一次已中止的请求**里，并写入会话记录，但模型**没有回应** | 见 1.3；探针 E |
| Failure（监听器或钩子抛错） | 不取队列，留在队列里 | 本次运行内不会出现 | `A:361-363`、`A:368-384` |
| `agent_end` 之后、`finishRun` 之后 | 就是 Idle | 同 Idle 那一行 | `A:385-391` |

### 2.1 `"all"` 与 `"one-at-a-time"` 的区别

- 区别只在 `drain()` 一次取多少条（`A:72-82`）。所有取出点的位置都一样。
- **one-at-a-time**：队列里有 n 条时，至少要经过 n 个取出点，也就是至少 n 次额外的模型请求，才能全部送达。
  探针 G：3 个并行工具执行期间插入 3 条 steer，实际产生 R2=[S1]、R3=[S1,S2]、R4=[S1,S2,S3]，共 4 次请求。
  这期间只要发生 abort、error 或 finishTurn end，剩下的消息就会留在队列里，所以"留在队列"的风险随 n 线性增长。
- **all**：同一时刻的 3 条一次全部送达（探针 G：R2=[S1,S2,S3]，共 2 次请求）。
  但它**不保证**"在请求 R 之前入队的消息都在 R 里"：D2 只在 D1 为空时才会执行（探针 K）。
- D2 那段注释（`L:113-114`）说明了作者的意图：不要让 one-at-a-time 模式在同一回合里送出两条。

### 2.2 `transformContext`、`convertToLlm`、`prepareRequest` 和 `prepareNextTurn` 对 steering 消息的可见性

- **transformContext、convertToLlm**：在 `streamAssistantResponse` 里作用于 `context.messages`（`L:267-272`），
  这时 steer 已经在 `L:124` push 进去了，所以它们**看得到，也可以删改**。
  - 默认的 `convertToLlm` 只保留 system/user/assistant/toolResult 这几种 role（`A:4-9`）。
    所以如果 steer 用了自定义 role，它会被**静默丢出请求**，但会话记录里仍然有它。探针 L：请求里的 roles 是 `["system","user"]`，记录里有 `custom-note`。
  - `normalizeContext` 只在前面补一条 system 消息，不会删消息（pi-ai `utils/transcript.ts` 的 `normalizeContext`）。
- **prepareRequest**：执行时 pending 消息"已经追加"（`T:152-153`），钩子可以整体替换 context（`L:133-134`），**能丢掉 steer**。
- **prepareNextTurn**：它在 Inject **之前**执行（`L:98` 早于 `L:121`），所以看不到、也丢不掉本轮刚取出的 steer（这些还在局部变量 `pendingMessages` 里）。
  但它能替换 context，因此能丢掉更早的消息。
- 因此，`message_end` 事件（也就是"写入了会话记录"）**不能证明**消息进了请求。
  只有在 runner 自己保证"上面这些钩子不删除上一次请求之后新追加的消息、steer 使用 role:user"时，二者才等价。

---

## 3. 不变量与 runner 的最小补充

### 3.1 精确表述

设一次会话里所有请求按时间排成 R1, R2, …，ctx(Rk) 为传给 streamFn 的消息列表（按引用比较）。对每条插话 m：

> **INV**：m 恰好落在下面两种结局中的一种。
> (a) **已送达**：存在最小的 k，使 m ∈ ctx(Rk)，并且 Rk 的回复 stopReason ∉ {aborted, error}；
>     同时对每个 j ≥ k，m 在 ctx(Rj) 里**恰好出现一次**（它从此成为历史的一部分）。
> (b) **报告为未送达**：runner 向网页发出一次"未送达"报告，并且在报告之后，m 不会再进入任何请求（它没有写入会话记录，或者 runner 已明确告知用户它在记录里）。

core 自己保证的部分：
- **不会重复**：`drain` 取出即删除（`A:80`），每条消息只 push 一次（`L:124`）。
- **FIFO**：`A:67`、`A:75`。

### 3.2 core 不满足 INV 的情形

| # | 情形 | 后果 | 依据 |
|---|---|---|---|
| V1 | steer 在最后一次 D1 之后到达（agent_end 监听器、getFollowUpMessages 期间），而运行自然结束 | 静默留在队列里；下一次 `prompt()` 时会**拼到新任务的 prompt 后面**一起发出 | `L:197-212`、`L:90`；探针 C、A |
| V2 | 硬退出（Streaming 中 abort、或模型回复 error） | 静默留在队列里，同 V1 | `L:148-158`；探针 D |
| V3 | `finishTurn` 返回 end | 静默留在队列里 | `L:186-189`；探针 F |
| V4 | one-at-a-time 模式下有多条积压，运行中途因 V2 或 V3 结束 | 剩下的静默留在队列里 | `A:75-76` |
| V5 | 在 ToolExec、FinishTurn 或 PrepareNextTurn 中 abort | 消息已取出，写入会话记录，**进了一次已中止的请求**，模型没有回应；不满足 (a)，core 也不会报告 (b)；会话继续时它会作为历史被模型看到 | 1.3；探针 E |
| V6 | 空闲时 steer 之后调用 `reset()` | 被清掉，没有任何通知 | `A:243-244`；探针 H |
| V7 | 抛异常导致 Failure | 静默留在队列里 | `A:361-363` |
| V8 | 自定义 role，或 transformContext/prepareRequest 删掉了它 | 写入了会话记录，但**没进请求**，没有任何通知 | `A:4-9`、`L:133-134`、`L:267-272`；探针 L |
| V9 | 想在运行结束时"列出未送达的消息"，但只有公开 API 可用 | 做不到：`peekQueuedMessages()` 在 one-at-a-time 模式下**只返回队首一条**；`hasQueuedMessages()` 只返回布尔值，还把 follow-up 队列也算进去 | `A:208-215`、`A:72-77`；探针 J |
| V10 | 用 `state.isStreaming` 判断"能不能 steer" | Ending 阶段 isStreaming 仍为 true，但这时 steer 已经不会被取出 | `A:355`、`A:386`、`T:359` |

### 3.3 runner 的最小补充

一共约 15 行，不新增机制，只用 `subscribe` + 一个账本。

```ts
let running = false;
const queued = new Set<AgentMessage>();   // 已调用 steer() 但还没出现 message_end
const inCtx  = new Set<AgentMessage>();   // 已写入会话记录、还在等模型回应

agent.subscribe((e) => {
  if (e.type !== "message_end") return;
  if (queued.delete(e.message)) { inCtx.add(e.message); return; }         // 同一个对象引用：L:122-123 → A:409
  if (e.message.role === "assistant" && !["aborted","error"].includes(e.message.stopReason)) {
    for (const m of inCtx) report(m, "delivered");                        // 带着它的那次请求已正常返回
    inCtx.clear();
  }
});

function webSteer(m) {                       // m 必须是 role:"user"（V8）
  if (!running) return report(m, "not-running");   // 空闲时不交给 core（V1、V6 的入口）
  queued.add(m); agent.steer(m);
}

async function runTask(p) {
  running = true;
  try { await agent.prompt(p); }             // resolve 时已经过了 finishRun（A:365），不会再有取出点
  finally {
    running = false;                         // 同步置为 false，堵住 V10 的窗口
    for (const m of queued) report(m, "undelivered");             // V1–V4、V7
    for (const m of inCtx)  report(m, "in-transcript-unanswered"); // V5（它已在记录里，要如实告诉用户）
    queued.clear(); inCtx.clear();
    agent.clearSteeringQueue();              // 让 core 队列和账本保持一致，避免拼进下一个任务（V1 的后半段）
  }
}
```

另外两条约束（不需要写代码，但要写进规范）：
- **C1**：插话只用 `role:"user"`。runner 自己实现的 `transformContext` 和 `prepareRequest` 不能删除"上一次请求之后新追加的消息"（V8）。
  ForgePilot 的上下文压缩如果挂在 `prepareNextTurn` 上，天然是安全的（`L:98` 早于 `L:121`）。
- **C2**：`reset()` 只能在 `runTask` 结束后调用。这时账本已经清空，V6 自然消失。

**需要作者决定的行为选择**（它会改变 agent 的行为，不能自行决定）：
1. V1（消息来晚了，运行自然结束）的处理方式：
   - 选项 1：报告未送达（上面代码的做法）；
   - 选项 2：在 `finally` 之前调用一次 `agent.continue()`，让 core 的 D3 送出（`A:262-266`，探针 I 实测可行）。
     代价是多一次模型请求，而且需要区分 abort 的情况：abort 后最后一条消息也是 assistant，`continue()` 会**违背用户的中止意图继续运行**。

   建议：先用选项 1，最简单，而且行为可预期。
2. 空闲时的插话："not-running"直接拒绝，还是当作新的 `prompt()`？
3. `steeringMode`：
   - `"all"`：请求更少，留在队列的风险更小（2.1）；
   - 默认的 `"one-at-a-time"`：每条插话都单独得到一次模型回应。

   建议用 `"all"`。

---

## 4. fast-check 性质测试设计（只有设计，不安装依赖，不写进仓库）

### 4.1 被测对象

被测对象是 3.3 的 runner 外壳加上真实的 `Agent`（未修改）。

模型用 pi-ai 的 `createFauxCore({})`（`faux.d.ts:75-91`），把它的 `streamSimple` 包一层作为 `streamFn`：
- 每次调用时记录 `{ ctx: context.messages.slice(), aborted: signal.aborted }`；
- 如果 `faux.getPendingResponseCount()===0`，就自动 `appendResponses([fauxAssistantMessage("done")])`。
  因为 steer 会带来额外的回合，脚本长度没法预先算准（不补的话会得到 "No more faux responses queued" 的 error，`faux.js:366`）。

### 4.2 生成器

```ts
const turn = fc.oneof(
  fc.constant({ kind: "text" }),
  fc.record({ kind: fc.constant("tools"), n: fc.integer({ min: 1, max: 3 }),
              order: fc.array(fc.nat(), ...) /* 并行工具的完成顺序，转成排列 */ }));
const hookPoint = fc.constantFrom(
  "idleBefore", "start", "msgUpdate", "toolRunning", "betweenToolSettles",
  "beforeToolCall", "afterToolCall", "finishTurn", "turnEnd", "prepareNextTurn",
  "prepareRequest", "steerMessageEnd", "agentEnd", "idleAfter");
const action = fc.record({ turn: fc.nat(6), at: hookPoint, what: fc.constantFrom("steer", "steer2", "abort") });
const scenario = fc.record({
  script: fc.array(turn, { minLength: 1, maxLength: 6 }),
  actions: fc.array(action, { maxLength: 8 }),
  steeringMode: fc.constantFrom("all", "one-at-a-time"),
  toolExecution: fc.constantFrom("parallel", "sequential"),
  finishTurnEndAt: fc.option(fc.nat(6)),          // 用来覆盖 V3
});
fc.assert(fc.asyncProperty(scenario, run), { numRuns: 300, seed: <记录下来>, endOnFailure: true });
```

### 4.3 确定性触发：所有时刻都放在受控回调里，不用真实时间

- 每个 hookPoint 都对应 core 的一个 **await 点**。在对应回调里**同步**执行 action，就能精确命中，不会有竞态。
  `steer` 本身是同步的，在哪个回调里调用就落在哪个状态。对应关系如下：

  | hookPoint | 落在哪里 |
  |---|---|
  | `start` | agent_start 监听器 |
  | `msgUpdate` | message_update 监听器（`L:306-310`），即"流式生成中" |
  | `beforeToolCall` / `afterToolCall` | 对应钩子 |
  | `toolRunning` | 工具的 execute 内部 |
  | `finishTurn` / `prepareNextTurn` / `prepareRequest` | 对应钩子 |
  | `turnEnd` / `agentEnd` | 对应事件的监听器 |
  | `steerMessageEnd` | steer 消息自己的 message_end 监听器 |
  | `idleBefore` / `idleAfter` | `runTask` 之前 / 之后 |

- **难以确定性触发的时刻，以及对应的解决办法**：
  1. **并行工具"部分完成、部分还在跑"**：
     - 每个工具的 execute 都 `await gates[id].promise`（受控 promise）。
     - 最后一个工具开始执行时（`tool_execution_start` 计数达到 n），启动驱动协程：
       按生成的排列逐个 `gates[id].resolve()`，每次 resolve 之前先执行属于 `betweenToolSettles` 的 action，
       resolve 之后 `await new Promise(setImmediate)` 冲刷微任务。
     - 整个测试里没有其它定时器，所以结果是确定的。
  2. **流式分块之间**：
     - faux 的 `tokensPerSecond` 会用 `setTimeout`（`faux.js:226-232`），这里不用它，保持默认的微任务调度。
     - 改在 `message_update` 监听器里触发。core 会 await 每个监听器，所以这就是"分块之间"。
     - 想要更多分块，可以给 faux 传 `tokenSize:{min:1,max:1}`。
  3. **"最后一次 D1 之后"的窗口**（`getFollowUpMessages` 和 agent_end 期间）：
     - `getFollowUpMessages` 是 `Agent` 内部的函数，挂不上钩子。
     - 用 `agentEnd` 监听器代替：两者在语义上同属 V1。
  4. **abort 落在"流式 vs 工具"**：
     - 落在流式：在 `msgUpdate` 里 abort；落在工具：在 `toolRunning` 里 abort。
     - 工具实现必须响应 signal：`await Promise.race([gate, abortedPromise(signal)])`，否则驱动协程会卡住。
  5. **steer 在 abort 之后立刻发生**：同一个回调里依次执行两个 action 即可，顺序由数组决定。

### 4.4 断言（对每个场景）

用 `R` 表示记录下来的请求列表，`S` 表示所有调用过 `webSteer` 的消息，`rep` 表示 runner 的报告（`Map<m, status>`）。

```text
P1 结局唯一且完整：∀m∈S：rep.get(m) 恰好被设置一次，取值 ∈ {delivered, undelivered, in-transcript-unanswered, not-running}
P2 不重复：∀r∈R, ∀m∈S：count(r.ctx, m) ≤ 1
P3 delivered 的含义：rep=delivered ⇔ ∃k：m∈R[k].ctx 且 R[k] 的回复正常结束
   （按 message_end 顺序把每个 R[k] 对应到它的 assistant 回复）
P4 undelivered / not-running 的含义：m 不在本次运行的任何 R[k].ctx 中，也不在 agent.state.messages 中
P5 in-transcript-unanswered 的含义：m∈agent.state.messages，并且每个包含 m 的 R[k] 都 aborted/error
P6 单调：m 第一次出现在 R[k] 之后，∀j>k（同一次运行内、没有 transformContext）都有 m∈R[j].ctx
P7 FIFO：任一 R[k] 里各 steer 的相对顺序 = webSteer 的调用顺序
P8 one-at-a-time：相邻两次请求之间，新出现的 steer ≤ 1 条
P9 收尾一致：runTask 结束后 agent.hasQueuedMessages()===false，并且账本为空
P10（检验"对 core 的理解"的模型性质）：如果场景里没有 abort、没有 finishTurnEnd、
    没有 agentEnd/idleAfter 时刻的 steer，那么 ∀m：rep=delivered
```

numRuns 设为 300（≥200）。失败时打印 seed 和 fast-check 缩小后的场景。
每次运行都 new 一个 `Agent` 和一个 faux，保证用例之间互不影响。

---

## 5. 不确定 / 未覆盖

- 真实 provider 在 signal **已经中止**的情况下调用 `streamFn`，会不会真的发出 HTTP 请求：只核对了 faux（开头就检查，`faux.js:235-240`）和 `T:11-16` 的约定，没有逐个阅读 provider 的实现。
  V5 的结论（"模型没有回应"）不依赖这一点，因为回复的 stopReason 一定是 aborted。
- 没有覆盖 `prepareNextTurn` 返回 `messages`（prepared 消息与 steer 混在一起注入，`L:121`）时的顺序问题。它只影响顺序，不影响是否送达。

---

## 6. 探针输出（`node scripts/t24-analysis/steer-probe.mjs`，2026-11-28）

```text
A idle-steer-then-prompt [{"users":["P","S"],"aborted":false}]
B steer-during-text-stream {"requests":[{"users":["P"]},{"users":["P","S"]}],"queued":false}
C steer-in-agent_end {"requests":[{"users":["P"]}],"queued":true,"isStreaming":false,"peek":["LATE"]}
D abort-during-stream {"requests":[{"users":["P"]}],"queued":true,"last":"aborted"}
E abort-during-tools {"requests":[{"users":["P"]},{"users":["P","S"],"aborted":true}],"queued":false,"transcriptUsers":["P","S"],"last":"aborted"}
F finishTurn-end {"requests":[{"users":["P"]}],"queued":true}
G parallel-tools one-at-a-time {"requests":[["P"],["P","S1"],["P","S1","S2"],["P","S1","S2","S3"]],"queued":false}
G parallel-tools all {"requests":[["P"],["P","S1","S2","S3"]],"queued":false}
H reset {"queued":false}
I continue-delivers-leftover {"requests":[["P"],["P","LATE"]],"queued":false}
J peek-one-at-a-time ["S1"]
K steer-during-prepareNextTurn(all) {"requests":[["P"],["P","S1"],["P","S1","DURING_PREP"]],"queued":false}
L custom-role-steer {"roles":[["system","user"]],"transcriptRoles":["system","user","custom-note","assistant"]}
```
（为了易读，省略了值为 false 的 `aborted` 字段；原始输出可以重跑脚本得到。）
