# 实现说明：T24 引擎改接 pi-agent-core：插话、工具与上下文压缩

- **任务**：tasks.md T24
- **计划**：plans/2026-11-28-T24-core-engine.md
- **代码版本**：分支 step-24-core；T24-1 随提交 d7d7c62 `test(step24): 插话 spike 与性质测试`（基于 431667b），返修第 1 轮随提交 `test(step24): 插话性质测试补模型出错与钩子覆盖断言；整理实现说明`
- **依据的规范版本**：commit 431667b

> 记录"实际发生了什么"。完成后不修改正文，后续变化只在开头追加说明。本文按小任务追加章节，目前只有 T24-1（插话 spike）。

## 1. 做了什么

T24-1（2026-11-29）：用未修改的 pi-agent-core 1.5.1 验证了 `Agent.steer()` 的行为与分析文档 `docs/plans/2026-11-29-T24-analysis/steer-state-machine.md` 一致：工具执行期间插入的消息，进入的是**这个工具结果之后的下一次模型请求**（经真实 openai-completions 请求体验证）。又用 fast-check 性质测试（真实 `Agent` + 测试内的记账函数，按分析文档 3.3）在 300 个随机场景上验证：每条插话要么恰好送达一次，要么在任务结束时被报告为未送达 / 已写入记录但未得到回应 / 空闲时被拒绝，且**不会串进下一个任务的请求**。另有一个一次性网页 `scripts/steer-spike.ts`，手动跑通（见 5.2）。

## 2. 设计意图

- spike 只验证 core 的行为（计划「待作者决定」第 15 项的推荐范围）；经运行器与协议的端到端留给 T24-3，所以 spike 网页直接调 `agent.steer()`，没有经过 runner。
- 记账函数只写在测试里（`createSteerLedger`，约 30 行），逻辑照抄分析文档 3.3；T24-3 会在 `core-engine.ts` 里另写一份。性质测试被测的是"core + 这份记账"，所以它同时检验了"我们对 core 的理解"（P10）和"记账补上了 core 的缺口"（P3、P4、P9）。
- 记账里采用的是计划第 6、7 项的**推荐**选择（第 6 项：运行结束时还在队列里的插话报"未送达"，不自动 `continue()`；第 7 项：空闲时的插话直接报 `not-running`，不交给 core）。这两项在计划里仍是"待作者决定"，决定时机是 T24-3；本任务只在测试内使用，不构成作者决定。第 8 项（插话模式）没有固定：生成器两种 `steeringMode` 都覆盖。
- 测试里每个时刻都放在 core 会 await 的回调里同步触发，不用真实时间，所以性质测试是确定的（同一 seed 结果相同）。

## 3. 代码地图

| 文件 | 负责什么 |
|---|---|
| `tests/integration/core-steer.test.ts` | Step 1：fake-openai-server 三轮脚本（`slow` → `slow` → 文本），工具执行中 `steer("STEER-1")`；断言第 1 个请求不含它、第 2 个请求里它紧跟在 `c1` 的工具结果之后、第 3 个请求里位置不变 |
| `tests/integration/core-steer.property.test.ts` | Step 2：pi-ai faux 模型 + 真实 `Agent` + 测试内记账函数的 fast-check 性质测试（P1–P10，见 5.1） |
| `scripts/steer-spike.ts` | Step 6：一次性插话网页（`GET /` 输入框，`POST /steer` 调 `agent.steer()`），fake server + 10 秒的 `slow` 工具，终端打印每次请求的最后一条用户消息；跑完自行退出 |
| `packages/engine-runner/package.json` | 加 `@earendil-works/pi-agent-core@1.5.1`、`@earendil-works/pi-ai@1.5.1`（精确版本） |
| `package.json` | devDependencies 加 `fast-check`，以及 pi-agent-core、pi-ai 1.5.1（见第 4 节偏差 1） |

## 4. 与计划的偏差

| 偏差 | 原因 | 谁决定的 | 影响 |
|---|---|---|---|
| 1. 根 `package.json` 的 devDependencies 也加了 `@earendil-works/pi-agent-core@1.5.1`、`@earendil-works/pi-ai@1.5.1`（计划的文件清单里根只加 `fast-check`） | 测试和脚本在仓库根下，pnpm 不提升依赖：只在 engine-runner 声明时，`tests/` 里的 `import "@earendil-works/pi-agent-core"` 解析失败。证据：只加到 engine-runner 后重跑 `pnpm vitest run tests/integration/core-steer.test.ts`，仍报 `Cannot find package '@earendil-works/pi-agent-core' imported from '.../tests/integration/core-steer.test.ts'`。根 devDependencies 里的 `pi-coding-agent` 也是同样原因 | 提议人：T24-1 实现子 agent；确认人：作者（2026-11-29："确认第1项，按你的建议做修"） | 只影响测试与脚本的依赖解析；版本精确锁 1.5.1，`pnpm check:pi` 通过；engine-runner 的运行时依赖与计划一致 |
| 写法细节：生成器调参。① action 的 `turn` 取 `fc.nat(3)`（分析文档 4.2 草图是 `fc.nat(6)`）；② 去掉草图里的 `endOnFailure: true`；③ 轮次用加权 `fc.oneof`（text 3 : error 1 : tools 3） | ① 用 `nat(6)` 时多数 action 落在到不了的请求序号上：`steerMessageEnd` 时刻一次 action 都没触发（钩子覆盖断言在 `nat(6)` 下失败：`expected [ 'steerMessageEnd' ] to deeply equal []`），改成 `nat(3)` 后 14 个时刻全部触发。代价：action 只能落在前 4 个请求（序号 0–3），第 5 个及以后的请求不能被直接瞄准，one-at-a-time 模式下"积压到很晚才逐条送出"的情形覆盖变少。② `endOnFailure` 会关闭缩小（shrinking），与 4.4"失败时打印缩小后的场景"冲突。③ error 与其它轮次等权重时，128/300 个场景在 run 1 出错，送达的插话只有 39 条；加权后为 67/300 个场景出错、送达 98 条 | 提议人：T24-1 实现子 agent（写法细节，只影响覆盖与缩小，不改断言） | 14 个时刻都由断言保证触发；失败时会给出缩小后的反例 |
| 写法细节：faux 包装层记录的是每次请求**回复的 stopReason**（`stream.result()`），不是计划 Step 2 写的"中止标志"`signal.aborted` | `signal.aborted` 只表示请求发出时就已中止；流式中途 abort（`msgUpdate` 时刻）和模型回复 error 它都看不到。断言 P3/P5 要的正是"这次请求是否正常返回"，即 stopReason ∉ {aborted, error}，前者是后者的特例，所以记 stopReason 更准，也不必两者都记 | 提议人：T24-1 实现子 agent（写法细节） | P3、P5、P10 按回复实际结果判定 |
| 执行账本裁决：实现说明文件名定为本文件；Step 6"手动跑一次"由实现子 agent 自己用 curl 驱动并贴输出 | 计划未写明文件名与执行人 | 控制者（执行账本 progress.md 的"Ruling"，只涉及命名与流程） | 作者可以自己重跑 Step 6 的命令 |

## 5. 验证记录

### 5.1 T24-1 性质测试

- 命令：`pnpm vitest run tests/integration/core-steer*.test.ts`
- 配置：`numRuns: 300`，`seed: 20261129`（固定在测试里）。轮次三种：text、error（`fauxAssistantMessage("", { stopReason: "error", errorMessage })`，返修第 1 轮加入）、1–3 个工具。
- 结果：通过，**没有未解释的反例**。另外用 seed 1、42、777、123456、98765 各跑 `numRuns: 3000`（共 15000 例，临时改动，没有提交），全部通过（含钩子覆盖断言）。
- 断言（对每个场景）：P1 每条插话恰好一个结局 ∈ {delivered, undelivered, in-transcript-unanswered, not-running}；P2 同一请求内不重复；P3 delivered ⇔ 本次运行中有一个**正常返回**的请求带着它；P4 undelivered / not-running 的插话不在任何请求（**含下一个任务**）、不在会话记录；P5 in-transcript-unanswered 在会话记录里；P6 出现后的每个请求都带着它；P7 FIFO；P8 one-at-a-time 下相邻请求之间最多新增 1 条；P9 两次运行结束后 core 队列与账本都为空；P10 没有 abort、没有模型出错、没有 `finishTurn` 返回 end 时，`agent_end` 之前插的话全部送达；空闲插话一律 not-running。
- 钩子覆盖（返修第 1 轮加入断言）：`fire` 每次真正执行 action 时把钩子时刻记进 `HIT`，`fc.assert` 之后断言 14 个时刻都在其中。加入 error 轮后 14 个时刻仍全部触发，可达性没有变化。
- 覆盖（seed 20261129、300 例的一次临时统计，含 error 轮）：结局分布 delivered 98、undelivered 67、in-transcript-unanswered 44、not-running 135；run 1 中模型出错的场景 67 个、有 abort 的 110 个、`finishTurn` 返回 end 的 79 个。
- **加入 error 轮后发现的反例（已固定为用例）**：三种轮次等权重时，seed 20261129 立即找到 `script: [error, tools(1)]`、`actions: [{turn:0, at:"finishTurn", what:"steer"}]`：P10 失败，结局是 undelivered。原因与分析文档 V2 一致：core 遇到模型出错就硬退出，不再取队列。但 `agent-loop.js:148-158` 的出错路径在返回前**仍会调用 `finishTurn` 并发出 `turn_end`**，所以在这两个时刻插的话也会留在队列里。记账对它报了 undelivered，它也没有进入下一个任务的请求（P4、P9 通过），所以这是 P10 的前提漏了"模型出错"这种硬退出，而不是记账有缺陷。处理：P10 的前提加上"run 1 中没有回复 error"（与 abort 并列），P1–P9 都没有放宽；这个反例固定为用例 `steer during finishTurn of a model-error turn is reported undelivered and does not leak (frozen counterexample)`。另外，分析文档 1.2 的状态图把出错画成"Streaming → Ending"直接跳过，实际中间经过 FinishTurn 和 turn_end（只是不取队列），这一点与图不一致。
- 断言是否有效（临时改记账函数，跑完已还原）：去掉 `clearSteeringQueue()` → P4 失败（未送达的插话进了下一个任务的请求）；把 undelivered 报成 delivered → P3 失败；去掉空闲判断 → 空闲插话断言失败；把 in-transcript-unanswered 报成 undelivered → P4 失败。返修第 1 轮又加了一个变体"模型出错退出时不报 undelivered"：在没有 error 轮的旧生成器下它**存活**（`Tests 1 passed`）；加入 error 轮后，性质测试报 `P1 S1 恰好一个结局: expected [] to have a length of 1`，固定用例也失败。

### 5.2 T24-1 Step 6：spike 页面手动运行（2026-11-29）

命令（端口每次随机，以脚本打印的为准）：

```text
$ pnpm exec tsx scripts/steer-spike.ts          # 终端 1
$ curl -s http://127.0.0.1:55104/ | head -c 200  # 终端 2，在 "tool c1 start" 之后
<!doctype html><meta charset="utf-8"><title>steer spike</title>
<form onsubmit="event.preventDefault();fetch('/steer',{method:'POST',body:t.value}).then(r=>r.text()).then(x=>o.textContent=x);t.value='
$ curl -s -X POST --data-binary STEER-1 http://127.0.0.1:55104/steer
queued
```

终端 1 的完整输出：

```text
steer spike on http://127.0.0.1:55104/
request #1 last user message: [{"type":"text","text":"go"}]
tool c1 start (10 s)
steer queued: "STEER-1"
tool c1 end
request #2 last user message: "STEER-1"
tool c2 start (10 s)
tool c2 end
request #3 last user message: "STEER-1"
run finished; still queued: false; fake server errors: []
```

（进程退出码 0。）结论：10 秒工具执行中插入的消息，出现在该工具结束后的第 2 次请求里，之后作为历史留在第 3 次请求中，队列为空。

### 5.3 验收标准核对

| 验收标准（引用 tasks.md） | 实际执行的检查 | 结果 |
|---|---|---|
| T24 验收 1：插话 spike（Fake 模型：插话之后的第一次工具调用，其所在轮次的模型请求中已包含这条消息） | `tests/integration/core-steer.test.ts`（请求体断言）；5.1 性质测试；5.2 手动网页运行 | core 行为部分**通过**。"经运行器调用 `steer()`"的网页端到端**未执行**，按计划第 15 项留给 T24-3 |
| T24 验收 9：pi-agent-core、pi-ai 以锁定版本引入，不修改不 fork | `pnpm check:pi` → `pi 1.5.1 版本锁定检查通过`；没有补丁、没有 overrides | T24-1 范围内通过；pi-mcp 尚未引入（T24-7） |
| 全量回归 | `pnpm typecheck && pnpm test` → typecheck 无输出；`Test Files 28 passed (28)`，`Tests 553 passed (553)`；返修第 1 轮后 `Tests 554 passed (554)`（多了固定反例用例） | 通过 |

## 6. 已知限制

- T24-1：性质测试没有生成监听器或钩子抛异常（分析文档 V7）；模型出错只生成了"整条回复 stopReason=error"一种形状；`getFollowUpMessages` 期间的窗口用 `agent_end` 监听器代替（分析文档 4.3 第 3 条）。
- T24-1：spike 网页的 `POST /steer` 没有 `running` 判断与送达报告，只验证 core 行为；这些属于 T24-3。
