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

---

# T24-2：CoreEngine 替换 PiEngine，只接 bash（2026-11-29 追加）

- **代码版本**：分支 step-24-core；契约随提交 `docs(step24): 契约改为 pi-agent-core 引擎，新增 tools.md 的 bash 一节`，实现随提交 `refactor(step24): engine-runner 改接 pi-agent-core，先只接 bash`（基于 0e7d45a）
- **依据的规范版本**：commit 0e7d45a（计划 T24-2 节；决定 #12、#14、#16、#24、#25 作者 2026-11-29："T24-2 的几项都按你的建议"）

## T24-2.1 做了什么

engine-runner 不再依赖 `@earendil-works/pi-coding-agent`：`CoreEngine` 直接用 pi-agent-core 的 `Agent`，模型请求走 pi-ai 的 `streamSimple`，外面包一层本项目的重试（#14）；工具只有本项目的 bash（tools.md 1.2）。这个版本同时是"core + 仅 bash"参照组（T24-S 会在服务器上跑它）。

- 生命周期、取消、清理时限、诊断文件打开等待、首事件规则照搬 `PiEngine`，只换了两处：终止判定以 `agent.prompt()` 返回为静止信号（core 没有 `agent_settled`），看最后一条助手消息的 `stopReason`；清理顺序为 `coordinator.cancelAll` → 中止拦截信号 → `agent.abort()` → `agent.waitForIdle()` → 关闭录制。
- 拦截：core 的 `beforeToolCall` 只转交 `decide`，allow 返回 undefined，其余返回 `{block, reason}`，钩子里没有规则（验收 2）。
- 系统提示词逐字按 #16；上下文文件按计划格式追加；snapshot 的 `contextFiles` 与拼进提示词的是同一份列表，按内容算 sha256。
- `sessionDir`：runner 在启动前回 `not_implemented`（与 policy/resume 同一处），`createCoreAgent` 再兜底抛错（引擎直接调用时得到 `run.failed`）。
- 模型配置：`loadModel` 读同一份 pi 格式 models.json，缺省值照 pi 1.5.1 的 `modelFromJson`；`samplingParams` 不读（采样参数由模型代理补，两组口径一致，T28 注明）。

## T24-2.2 代码地图

| 文件 | 负责什么 |
|---|---|
| `packages/engine-runner/src/core-engine.ts` | 原 `pi-engine.ts`（git 改名）：一次任务的生命周期、终止判定、清理 |
| `packages/engine-runner/src/core-agent.ts` | `createCoreAgent`：读模型、建工具、系统提示词、拦截钩子、snapshot；`TOOL_NAMES`、`THINKING_LEVELS` |
| `packages/engine-runner/src/model-request-retry.ts` | `withRetry`：流式函数外的重试层；`RETRY_POLICY`（3 次，2/4/8 秒） |
| `packages/engine-runner/src/system-prompt.ts` | `buildSystemPrompt`（#16） |
| `packages/engine-runner/src/model-config.ts` | `loadModel`（取代 pi 的 `ModelRuntime`） |
| `packages/engine-runner/src/tools/{result,roots,bash}.ts` | 三态结果与 `ToolError`；`ToolRoots` 与字面版 `resolveInRoots`；bash 工具 |
| `packages/engine-runner/src/core-event-converter.ts` | 原 `pi-event-converter.ts`：多认一种 `model_request_retry` |
| `scripts/record-pi-fixtures.ts` | 改为经 `CoreEngine` 录制 `tests/fixtures/core-events/*.jsonl` |
| 删除 | `pi-session.ts`、`intercept-extension.ts`、`restricted-resource-loader.ts`；测试 `pi-session`、`restricted-loader`、`pi-request-capture` |

## T24-2.3 与计划的偏差

| 偏差 | 原因 | 谁决定的 | 影响 |
|---|---|---|---|
| 1. `createCoreAgent` 多一个必填参数 `onModelRetry`，录制文件多一种本项目事件 `model_request_retry{attempt, message}`（agent-events.md 2.1 已写入） | 契约要求每次失败的重试尝试都有一条 `model.request.finished`（T2 评测按它数请求）；重试发生在流式函数内部，core 不为被重试的尝试发 `message_end`，引擎看不到它。证据：`tests/fixtures/core-events/retry.jsonl` 中失败尝试只有这一条事件；`core-engine.test.ts`「重试后最终结束」的事件序列与 PiEngine 时期相同 | 提议人：T24-2 实现子 agent；确认人：待作者确认 | 统一协议事件不变；读录制文件的脚本会多见一种事件类型 |
| 2. 没有 scratchDir（计划清理顺序最后一步"删 scratch"） | scratchDir 原来放 pi 的 auth.json / models-store.json；core 与本项目代码不往里写任何东西，建一个空目录再删掉没有意义 | 提议人：T24-2 实现子 agent；确认人：待作者确认 | `runner-server`、`runner-process` 测试里的 `scratchLeft()` 断言照旧保留（brief 规定那几个文件只改工具名），现在恒为空，不再检验什么 |
| 3. `createCoreAgent` 没有 `compaction?: CompactionConfig` 参数；`extraTools?` 有 | `CompactionConfig` 类型在 T24-6 才有；加一个没有类型、没人用的参数只是占位 | 提议人：T24-2 实现子 agent（写法细节） | T24-6 加参数 |
| 4. `tests/integration/t1-real-run.test.ts` 的 6 组用例改为 read、grep 都在 `TOOL_NAMES` 里才运行（`describeT1`），现在全部跳过（13 个用例）；`engine` 期望值改为 `pi-agent-core` | 计划与执行账本都没覆盖：`scripts/t1-real-run.ts` 以 `--tools read,grep` 启动 runner，runner 只剩 bash 后拒绝启动。证据：未加跳过时全量 `pnpm test` 中这 11 个用例失败，例如「单题超时」报 `expected 'runner exited with code 2 …' to be 'timed out after 2500 ms'` | 提议人：T24-2 实现子 agent；确认人：待作者确认（备选：改脚本只用 bash、或在 T24-4/5 前保留失败） | T1 第 3、4 条的假模型回归暂时没有运行；read、grep 接入后自动恢复 |
| 5. `tests/helpers/pi-internal.ts` 改了一行路径（从 engine-runner 的 node_modules 改为根 node_modules） | 执行账本裁决"不改它"的前提是它用根 devDependency，实际它写死了 `packages/engine-runner/node_modules/@earendil-works/pi-coding-agent`，engine-runner 去掉依赖后路径不存在 | 提议人：T24-2 实现子 agent（只改路径）；确认人：待作者确认 | `pi-resolve-drift.test.ts` 照常通过 |
| 6. `runner-process.test.ts` 除工具名外：删掉「缺 rg 时 grep 以错误结果返回」用例；`--tools` 两个用例改为 bash；`main.ts` 去掉 `PI_OFFLINE=1`；engine.md「外部程序与离线」一段划掉 | 没有 pi 内置 grep 与会联网下载的 pi 工具了；搜索工具对 rg 的要求在 T24-5 重新规定 | 提议人：T24-2 实现子 agent；确认人：待作者确认 | 部署暂不需要 rg |
| 7. `intercept-coordinator.test.ts` 删掉 `createInterceptExtension` 两个用例 | 被测模块按计划删除；core 钩子由 `core-engine.test.ts` 的 block / 确认拒绝 / 拦截超时用例覆盖 | 提议人：T24-2 实现子 agent（写法细节） | 无 |
| 8. 引擎初始化失败用例：「重复规则标签」换成「provider 不存在」「密钥环境变量缺失」「sessionDir present → not_implemented」 | 重复的 `(repo, path)` 已由 `StartTaskSchema` 在边界拒绝；pi 的加载器删除后引擎里不再重复检查 | 提议人：T24-2 实现子 agent | 直接调用引擎、绕过 schema 时，重复的上下文文件会在提示词里出现两次 |
| 9. 测试文件改名：`pi-event-converter.test.ts` → `core-event-converter.test.ts`、`pi-recording.test.ts` → `core-recording.test.ts`（录制脚本名不变） | 与被测模块同名 | 提议人：T24-2 实现子 agent（写法细节） | 无 |
| 10. brief 未规定、由实现补上的文字：bash 工具描述；超时末行 `timed out after <秒> s; process group killed`；中止末行 `aborted; process group killed`；被信号结束时 `exit code: <信号名>`；成功结果 `details.exitCode`。均写进 tools.md 1.2 | 计划只给了截断提示与 `exit code: <n>` | 提议人：T24-2 实现子 agent；确认人：待作者确认（模型会读到这些文字） | 影响模型行为的措辞，T24-S 评测前可改 |
| 11. 重试判定用 pi-ai 的 `isRetryableAssistantError`（比"429/5xx/连接错误"宽：含 overloaded、timeout、stream 中断等），并排除上下文超限 | 与 pi-coding-agent 1.5.1 的判定逐字相同（`agent-session.js` `_isRetryableError`），参照组与此前行为一致 | 提议人：T24-2 实现子 agent；确认人：待作者确认 | 无 |
| 12. `check-pi-pinned.mjs` 原来就检查所有 `@earendil-works/pi-*`；本次只把四个包的 `packages/<名>` 加入 vendored 路径清单，测试补四个包的版本用例 | "四个包同为 1.5.1"已被通用规则满足 | 提议人：T24-2 实现子 agent（写法细节） | 无 |
| 13. `build-eval-bundle.sh` 版本取自 pi-agent-core，但 VERSION 文件标签仍写 `pi@` | `eval/tests/test_bundle.py` 按 `pi@1.5.1` 核对；改标签要同时改 Python（本任务不跑 Python） | 提议人：T24-2 实现子 agent（写法细节） | 无 |
| 14.（返修 1，对应第 2 行）删除 `runner-server`、`runner-process` 测试里恒为空的 `scratchLeft` 辅助函数、断言、`tmp` 目录与 TMPDIR 设置及过时注释 | 第 2 行之后这些断言不再检验任何东西 | 提议人：T24-2 实现子 agent；确认人：作者（2026-11-29："删除恒为空的 scratchLeft 断言"）。第 2 行（不建 scratchDir）随之按此执行 | 无 |
| 15.（返修 1，对应第 3 行）`extraTools?` 保留不动 | — | 确认人：作者（2026-11-29："extraTools 保留，#19 决定后再处理"） | 无 |
| 16.（返修 1，新）bash 启动过的进程组在运行结束时全部 `SIGKILL`：bash 工具把每个子进程的 pgid 记进本次运行的集合，`CoreEngine` 清理在 `waitForIdle` 之后、关闭录制之前逐个 `process.kill(-pgid, "SIGKILL")`（ESRCH 跳过），在终止事件之前、清理时限之内；契约 tools.md 1.2、engine.md「工具进程」已先改。原 T24-2 行为（与 pi 一致：正常结束的命令留下的 `&` 子进程不结束）作废 | 背景进程会在运行结束后继续占用资源、改动工作区 | 确认人：作者（2026-11-29："运行结束时杀掉 bash 的整个进程组"） | `createBashTool(roots, processGroups?)` 多一个可选参数；`createCoreAgent` 多返回 `killProcessGroups()` |
| 17.（返修 1，对应第 4 行）t1-real-run：作者选 B（"按你的建议选 B"：脚本以 `--tools bash` 启动 runner、取消跳过，完整工具集在 T24-10 恢复）。**未执行，停下来问作者**：只改启动参数后 13 个用例中 6 个失败，原因不是工具名而是这套只读验收依赖 read/grep 真正执行（如 `expected 'Tool grep not found' to match /^\w+\.py:\d+: def /m`、`expected [] to deeply equal [ { toolName: 'read', … } ]`、`expected [ { toolName: 'bash', … } ] to deeply equal []`）；若把脚本的 `TOOLS` 也改成 bash，还有 28 个单元用例（`tests/unit/t1-real-run.test.ts` 的 `toolDecision` 路径拦截与工具清单）失败，需要重新规定"只读"在只有 bash 时怎么保证 | 见左 | 提议人：T24-2 实现子 agent；确认人：待作者确认（选项见 task-2-report 返修 1） | 跳过仍在，代码未改 |
| 18.（返修 2，取代第 4、17 行与此前"13 个全部恢复"的做法）t1-real-run：`scripts/t1-real-run.ts` 以 `--tools bash` 启动 runner（新常量 `RUNNER_TOOLS`，拦截与提示词仍按 `TOOLS` = read/grep）；能通过的 7 个用例恢复运行，依赖 read/grep 真正执行的 6 个用 `itNeedsReadSearch` 跳过，用例名前缀写明"等 T24-4/T24-5 加回 read/search 后恢复"；T24-5 验收要求跳过数为 0 | 6 个用例需要真实的 read/grep。证据：返修 1 只改启动参数时 `Tests 6 failed \| 7 passed (13)`（第 17 行列出的断言） | 提议人：AI（T24-2 实现子 agent）；确认人：作者（2026-11-29："t1-real-run 选 b：- 启动参数改为 --tools bash，恢复能通过的 7 个；依赖 read/grep 的 6 个继续跳过，跳过原因写明"等 T24-4/T24-5 加回 read/search 后恢复"。- T24-5 验收增加一条：t1-real-run 跳过数为 0。"） | 跳过数从 13 降到 6 |
| 19.（返修 2，修改第 16 行）结束进程组改为：每个组都尝试，其他错误收集起来，全部试完再抛第一个；并移到 `agent.abort()` 之后、`waitForIdle()` 之前，等待超过 5 秒清理时限时也已执行（契约 engine.md「工具进程」、tools.md 1.2 已先改） | 原来遇到第一个错误就停，后面的组不会被结束；原来放在等待之后，等待超时就不执行 | 确认人：作者（2026-11-29："1. 修：先对所有进程组逐个尝试终止，收集错误，全部尝试完再抛出第一个错误"；"2. 修：杀进程组移到等待 agent 停止之前，或放进不受清理时限影响的 finally，保证超时时也会执行"） | 无 |
| 20.（返修 2，新）EPERM 与 ESRCH 一样视为"该组已结束"，不算清理失败 | 移到等待之前后，用例「正在运行的延迟 marker 工具被取消」失败：`cleanup failed: kill EPERM`。macOS 对刚被整组 SIGKILL、成员还是僵尸进程的组返回 EPERM。实测：整组 SIGKILL 后 1 ms 再杀，20 次中 11 次 EPERM、9 次 ESRCH，5 ms 后 20 次全是 ESRCH。EPERM 的另一种可能是 pgid 已被别的用户复用，这时本来也不该杀 | 提议人：AI（T24-2 实现子 agent）；确认人：作者（2026-11-29："EPERM 维持现状，加个小测试，T24-2 同意"） | 注入失败的用例改用 EIO；返修 3 加用例「某个进程组结束时得到 EPERM：不算清理失败，run.settled，其余组仍被结束」 |
| 21.（作者确认，对应第 1、5、6、10、11 行；这些行的"待作者确认"以本行为准，原文按"实现说明只能追加"不改） | — | 确认人：作者（2026-11-30："T24-2 五行确认，T24-3 四项同意，小问题按建议修"） | 无 |

## T24-2.4 偏离 pi 默认行为的工具设计（关卡 G 预测登记文件尚未建立，一律标"未验证"）

| 项 | pi-coding-agent 1.5.1 | 本实现 | 状态 |
|---|---|---|---|
| bash 默认超时 | 无 | 300 秒，上限 1200 秒（#25） | 未验证 |
| bash 环境变量 | 完整继承 | 去掉名字像密钥的变量（#24） | 未验证 |
| bash 输出截断 | 保留末尾（约 50KB / 2000 行），全文存临时文件 | 保留末尾 30000 字符，不存全文（#12） | 未验证 |
| 系统提示词 | pi 的长提示词（工具清单与规则段） | 3 行短提示词（#16） | 未验证 |
| 模型请求重试 | 会话层自动重试 | 流式函数外的重试层，判定与次数相同（#14） | 未验证（行为应与 pi 相同） |

## T24-2.5 验证记录

- RED（实现前）：`pnpm vitest run tests/unit/tools-bash.test.ts tests/unit/model-request-retry.test.ts tests/integration/core-engine.test.ts tests/integration/runner-server.test.ts tests/unit/core-event-converter.test.ts tests/integration/core-recording.test.ts` → `Test Files 6 failed (6)`：前 5 个文件因 `core-engine.js`、`core-event-converter.js`、`model-request-retry.js`、`tools/bash.js` 尚不存在而失败；`core-recording` 的现场录制仍走 pi 会话，骨架为 `message_end:error, agent_end, …`，与 core 期望的 `model_request_retry, text, agent_end` 不符，仓库样本 `core-events/*.jsonl` 尚不存在。`check-pi-pinned`：新用例对旧脚本 `3 failed | 43 passed`。
- GREEN：`pnpm typecheck` 无错误；`pnpm test` → `Test Files 26 passed | 1 skipped (27)`，`Tests 515 passed | 13 skipped (528)`（跳过的是偏差 4 的 t1-real-run）；之后补 bash 参数上限用例，最终 `pnpm typecheck && pnpm test` → `Test Files 26 passed | 1 skipped (27)`，`Tests 516 passed | 13 skipped (529)`。
- `pnpm check:pi` → `pi 1.5.1 版本锁定检查通过`。
- `grep -rn "pi-coding-agent" packages/`：只命中 `packages/engine-runner/eval/.cache/.bundle-linux-arm64.hqRLGK/…/.bin/pi`（11-29 03:07 一次打包留下的暂存目录，不是本任务产生、不在版本库里，没有删）；排除它（`--exclude-dir=.cache`）后无输出。
- **未运行**：Python 评测测试（`eval/tests`，本工作区没有 eval 虚拟环境；工具名改动 #13 在 T24-S）；真实模型调用（T24-9、T24-10）。

## T24-2.6 已知限制

- T1 第 7、8 条（受限加载器、请求捕获）的测试随 pi 会话删除，T24-3 在 core 上重写之前暂无覆盖；T1 第 3、4 条的假模型回归（t1-real-run）在 read、grep 接入前跳过（偏差 4）。
- bash 正常结束后留在后台的子进程不被结束（与 pi 一致），runner 被强杀时运行中的工具可能残留，靠容器回收。（返修 1 更正：前半句作废，见第 16 行；runner 被强杀时的残留仍在。）
- `resolveInRoots` 只做字面检查（代码里有 `shortcut:` 注释），T24-4 文件工具接入前补符号链接与硬链接。
- `loadModel` 不读 `!command` 密钥、headers、thinkingLevelMap、inputLimits、promptCache（`shortcut:` 注释），现有配置都没用到。
- `scripts/t1-usage.ts` 按助手 `message_end` 数模型请求，T24-2 起被重试的失败尝试只有 `model_request_retry`、没有 `message_end`，所以它会少数这些尝试；用它统计 T24-S 的数据前要补上。
- （返修 1）进程组集合不跟踪组何时全部退出：运行期间 pgid 被系统复用时，清理可能误杀无关进程组（`shortcut:` 注释）；在运行时长内概率极低。（返修 2：维持为已知限制，作者 2026-11-29："3. 不修，维持已知限制。"）

# T24-3：插话经协议进入 runner；T1 第 7、8、10、11 条在 core 上的回归（2026-11-29 追加）

## T24-3.1 做了什么

- 协议加客户端消息 `steer{requestId, text}`、错误码 `not_running`、进度事件 `steer.undelivered{texts, reason}`；`EngineClient.steer(text)`。契约见 engine.md 2.5（新）、2.3（第二个例外）、第 3 节，agent-events.md 1.1。
- runner 的送达记账 `steer-ledger.ts`：在流式函数边界（重试层外面）按对象引用认出插话，按作者的三分类记账；清理中 core 停下后给出报告、清空 core 队列，不续跑（#6）。`steeringMode: "all"`（#8）。
- T1 回归：`core-context-files.test.ts`（敌意仓库，T1 第 7、8、10、11 条）；`tests/T1-regression.md` 列出 T1 第 1–11 条对应的测试。

## T24-3.2 代码地图

| 文件 | 作用 |
|---|---|
| `packages/engine-runner/src/steer-ledger.ts`（新） | `createSteerLedger()`：`wrap(streamFn)` 观察每次请求带了哪些插话、回复是否正常结束；`start(agent)`、`steer(text)`、`settle()` |
| `packages/engine-runner/src/core-engine.ts` | `steer(text)`；`run.started` 之后 `start`；清理步骤在 `waitForIdle` 之后 `settle` 并发 `steer.undelivered`（先 queued 后 no_response） |
| `packages/engine-runner/src/core-agent.ts` | `wrapStreamFn` 参数（包在 `withRetry` 外）；`steeringMode: "all"` |
| `packages/engine-runner/src/runner-server.ts` | `steer`：idle → `not_running`，finished → `run_finished`，其余交给引擎；拒绝不关闭连接 |
| `packages/engine-protocol/src/{engine-messages,agent-events}.ts` | `SteerSchema`、`not_running`、`steer.undelivered` |
| `tests/helpers/runner-harness.ts`（新） | 真实 runner 子进程 + fake server + EngineClient 的最小启动器 |
| `tests/helpers/fake-openai-server.ts` | `error` 轮可设 `delayMs` |

## T24-3.3 与计划的偏差

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. 计划 Step 1 第 4 个场景（最后一轮回复期间插话 → 未送达）换成 A1、A2、A3 | 原场景与 steer-state-machine.md 第 2 节 Streaming 行、探针 B 以及 `agent-loop.js` 的 D1 取队列矛盾：纯文本最后一轮期间插话，core 会多跑一轮并送达。A2 现在把这个行为固定下来 | 提议人：AI（T24-3 实现子 agent）；确认人：作者（2026-11-29："都按建议：问题 1 选 A 并加 A3"） | 计划已在 22759e1 修订 |
| 2. 取消时也发 `steer.undelivered`，作为 engine.md 2.3 的第二个例外 | 不发的话取消时的未送达插话没有任何报告，违反"每条插话恰好属于一类" | 提议人：AI；确认人：作者（2026-11-29："问题 2 发（作为契约 2.3 的第二个例外，在终止事件之前发出）"） | 契约 2.3 |
| 3. 送达按**请求**三分类，记账的观察点从 `message_end`（3.3 原文）移到流式函数边界；T24-1 性质测试的不变量随之修改：P3「已送达 ⇔ 某次带着它的请求得到回应」（双向）、P4「queued／被拒绝 ⇒ 不在任何请求（含下一个任务）」、P5「no_response ⇔ 进过请求但都没有回应」；去掉按会话记录的断言；新增 P1「queued 与 no_response 无交集、不重复」与"五种结局都出现过"的覆盖断言；`numRuns: 300`、seed 不变 | 作者的三分类按请求定义，`message_end` 只能说明写入了记录（steer-state-machine.md 2.2 末条）。按引用识别可行：core 默认 `convertToLlm` 是 `filter`，pi-ai `normalizeContext` 只在前面补 system（`[initial, ...messages]`），流式函数收到的就是原对象。变异检查：把"error 不算回应"删掉后性质测试报 `P3 S1：已送达 ⇔ 某次带着它的请求得到回应: expected true to be false` | 提议人：AI；确认人：作者（2026-11-29："送达定义统一为三类，每条插话恰好属于其一：已送达（出现在请求中且得到回应）、未送达-queued（从未进入请求）、未送达-no_response（进入请求但无回应）。契约、记账实现与 T24-1 性质测试的不变量都按此修改。"）；观察点由 AI 选定（协调者建议请求边界） | 3.3 的 `undelivered` / `in-transcript-unanswered` 作废（分析文档已追加修订说明） |
| 4. "请求"包括已中止的请求（signal 已中止时 core 仍调用流式函数）：V5（工具执行中取消）里的插话算 `no_response` | 不依赖 SDK 在 signal 已中止时是否真的发出 HTTP 请求；`no_response` 也是更保守的说法（模型可能看到过） | 提议人：AI；确认人：待作者确认 | engine.md 2.5 写明"已中止的请求也算" |
| 5. 接受插话的时间段是 `run.started` 之后到清理中 core 停下（`waitForIdle` 之后）给出报告为止，而不是到 `prompt()` 返回为止；`run.started` 之前回 `not_running` | 自然结束、失败、取消只有一个记账收尾点；清理中接受的插话会如实报告为 `queued`。`run.started` 之前不接受，是为了不在 `run.started` 前发事件（第一事件规则） | 提议人：AI；确认人：待作者确认 | 契约 2.5 与第 3 节已按此写；`run.started` 之前的窗口只有几毫秒 |
| 6. 记账写成独立模块 `steer-ledger.ts`，CoreEngine 与性质测试共用（计划写的是"在 core-engine.ts 里另写一份"） | 性质测试测的就是产品代码，不会出现两份不一致的逻辑 | 提议人：AI；确认人：待作者确认（只影响写法） | 无 |
| 7. A3 与"两类同时出现"合成一个用例（S1 进了被取消的请求 → no_response；S2 在挂起期间到达 → queued） | 一个场景同时满足两条要求 | 提议人：AI；确认人：待作者确认（只影响写法） | 无 |
| 8. `steeringMode: "all"`，不用 pi 默认的 `"one-at-a-time"` | `one-at-a-time` 送出 n 条插话要多 n 次请求；硬退出时剩下的会静默留在队列里；`peekQueuedMessages()` 只返回队首（steer-state-machine.md 2.1、V4、V9） | 确认人：作者（2026-11-29："按建议（#6 报告未送达不续跑；#7 空闲拒绝回 not_running；#8 用 "all"）"） | 偏离 pi 默认 |
| 9.（返修 1，补记）`createCoreAgent` 新增必填参数 `wrapStreamFn`（brief 的 Files 只列了 core-engine.ts，没写 core-agent.ts 的接口变化） | 记账要包在重试层外面，而流式函数是在 `createCoreAgent` 里组装的；只有 CoreEngine 一个调用方，所以设为必填 | 提议人：AI；确认人：作者（2026-11-30："T24-2 五行确认，T24-3 四项同意，小问题按建议修"） | 无 |
| 10.（返修 1，补记）新文件 `tests/helpers/runner-harness.ts`（不在 brief 的 Files 列表中） | `core-steer-runner` 与 `core-context-files` 都要启动真实 runner 子进程；runner-process.test.ts 的启动代码是用例内闭包，不能直接复用（合并它不做，作者已同意） | 提议人：AI；确认人：作者（2026-11-30："T24-2 五行确认，T24-3 四项同意，小问题按建议修"） | 无 |
| 11.（作者确认，对应第 4–7 行；这些行的"待作者确认"以本行为准，原文不改） | — | 确认人：作者（2026-11-30："T24-2 五行确认，T24-3 四项同意，小问题按建议修"） | 无 |

## T24-3.4 验证记录

- RED（实现前，契约与代码都没改）：`pnpm vitest run tests/unit/engine-messages.test.ts tests/unit/agent-events.test.ts tests/unit/model-request-retry.test.ts tests/integration/core-steer.property.test.ts tests/integration/core-steer-runner.test.ts tests/integration/core-context-files.test.ts tests/integration/core-engine.test.ts` → `Test Files 5 failed | 2 passed (7)`，`Tests 9 failed | 105 passed (114)`：性质测试报 `Cannot find module '…/steer-ledger.js'`；`client.steer is not a function`、`engine.steer is not a function`；schema 用例在 `steer`、`not_running`、`steer.undelivered` 上失败。一开始就通过的：`does not retry 400`（pi-ai 本来就不重试 400，这条用例是 A1 的前提保护）、`core-context-files`（core 本来就不加载仓库资源，这条用例是 T1 第 7、8 条的回归）。
- GREEN：同一命令 → `Test Files 7 passed (7)`，`Tests 116 passed (116)`。`core-steer-runner` 与 `core-context-files` 连续跑 5 次，每次 `Tests 6 passed (6)`。
- 全量：`pnpm typecheck && pnpm test && pnpm check:pi` → typecheck 无错误；`Test Files 29 passed (29)`，`Tests 541 passed | 6 skipped (547)`（跳过的 6 条是 t1-real-run 的"等 T24-4/T24-5 加回 read/search 后恢复"）；`pi 1.5.1 版本锁定检查通过`。
- **未运行**：Python 评测测试（`eval/tests`，没有虚拟环境；Python 客户端不发 `steer`）；真实模型（T24-10）；runner-server 层"结束后 steer → run_finished"的端到端用例（结束时 runner 立即关闭连接，回复与关闭竞态，没法稳定观察；这个错误码在 CoreEngine 层测过，server 层是一行映射）。

## T24-3.5 已知限制

- `steer` 被接受时没有确认消息，所以 A1、A2 只能靠时间余量让插话落在请求进行中：A1 在第 2 个请求到达后插话，fake server 1.5 秒后才回 400；A2 在第一个文本块时插话，后两块各隔 1 秒。机器卡顿超过这些余量时会误报失败。
- 清理失败或超时（`waitForIdle` 卡住）时不会有 `steer.undelivered`（契约 2.5 已写明）。
- 送达报告只给出插话原文，不带 `requestId`；同一句话发两次时，网页没法分清是哪一次没送达。

## T24-3.6 返修 1（2026-11-30 追加）

- A1、A2 不再依赖时间余量（取代 T24-3.5 第 1 条）：`barrier()` 在同一连接上发一条不匹配的 `confirm_response`，等它的 `stale_response` 回来，就能确认之前的 `steer` 已经被 runner 处理；fake server 的 `error` 轮与 `text` 轮的最后一块改为等测试放开 `gate`（去掉了 `delayMs`）。
- 记账：`pending` 与 `sent` 合并成一个 `Map<AgentMessage, boolean>`（值表示是否进入过请求），行为不变；`start(agent)` 移到发布 `run.started` 之前（契约写的是"从 run.started 起"）。runner-server 的 `steer` 去掉多余的 idle 分支（账本在 idle 时本来就返回 not_running），只保留一次 `error(...)` 调用。
- 性质测试 P1 同时排除 `run_finished`；契约变更记录把 T24-3 行排在同日 T24-2 行之后；harness 返回值去掉没人用的 `root`、`runner`。


---

# T24-4：文件工具 read / edit / write（验收 4 的文件部分）（2026-11-30 追加）

## T24-4.1 做了什么

- 契约：`tools.md` 新增 1.3 路径边界、1.4 read、1.5 edit、1.6 write，第 3 节补文件工具的错误语义；`TOOL_NAMES` 改为 `read, edit, write, bash`（#18），engine.md 激活工具一句与变更记录同步。
- `roots.ts` 补全 `resolveInRoots`：词法规范化 → 解开全部符号链接（含中间目录；不存在的尾部接在最深已存在祖先的真实路径后）→ 按真实路径判断是否在根内；`~`、`@`、`file://`、`$VAR` 按字面处理（#10）；悬空链接拒绝。新增 `readReal`（`O_NOFOLLOW | O_NONBLOCK` 打开、拒绝目录与非普通文件）和 `replaceFile`（同目录临时文件独占创建 + `rename`，保留权限位，断开硬链接）。
- `read.ts`：带行号（`cat -n` 格式），offset/limit，2000 行 / 50KB 先到为准（与 pi 相同），超过 2000 字符的行截断并说明，`[partial]` 首行；硬链接首行警告（#11）。
- `edit.ts`：只精确匹配（#9），0 处 / 多处时文件不变并写明次数；`newText` 原样写入（不经 `String.replace` 的 `$&` 替换）。
- `write.ts`：新建时建父目录并写 `created`，覆盖时写 `overwrote existing file (<旧字节数> bytes)`；只读根拒绝（019）。
- 测试：`tests/unit/tools-file.test.ts`（18 条）、`tests/integration/tools-hostile.test.ts`（23 条，含 TOCTOU 竞态与 bash 密钥环境变量）、`tests/integration/tools-diff.test.ts`（5 条行为对照，`EXPECTED_DIFFS`）。

作者决定（2026-11-30："都按建议"）：#9 edit 只精确匹配；#10 只接受 `ToolRoots` 内路径、解开符号链接后检查、不支持 `@`/`~`/`file://`；#11 硬链接只警告不拒绝；#18 工具名 `read / edit / write / bash / search`。021 决定 3：工具细节按 T2 现有轨迹定，不跑评测、不做变异测试。

**T2 轨迹核对（一次，只读）**：`python3 scripts/t24-analysis/extract_corpus.py eval/traces <tmp>/corpus.jsonl` → 157 次工具调用（bash 104、read 25、edit 13、grep 8、find 5、write 2）。read 25 次无一触及截断（最长结果 32387 字符，没有 `[Showing` / `more lines` 提示；给过的 limit 最大 200），没有证据要求改 pi 的 2000 行 / 50KB，沿用。edit 13 次：10 次 `edits` 形态全部成功，3 次只有 `newText` 的失败——与 #9 的"13 次真实 edit 无一因空白/引号失败"一致。search 单行 500 字符属 T24-5。

## T24-4.2 代码地图

| 文件 | 作用 |
|---|---|
| `packages/engine-runner/src/tools/roots.ts` | `resolveInRoots`（1.3）、`readReal`、`replaceFile` |
| `packages/engine-runner/src/tools/read.ts`（新） | `createReadTool(roots)`，`replay: "safe"` |
| `packages/engine-runner/src/tools/edit.ts`（新） | `createEditTool(roots)`，`replay: "never"` |
| `packages/engine-runner/src/tools/write.ts`（新） | `createWriteTool(roots)`，`replay: "never"` |
| `packages/engine-runner/src/core-agent.ts` | `TOOLS` 加 read / edit / write |
| `packages/engine-runner/src/index.ts` | 导出三个新工具 |
| `tests/helpers/tool-fixture.ts`（新） | 与 `run-pi-reference.ts` 同一套快照、`fsChanges` 记法与 `$ROOT`/`$WORKDIR` 替换；pi 的 `edits[0]` 转成我们的参数 |

## T24-4.3 与计划的偏差

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. 对抗样本 `write-tilde-ssh` 不是"拒绝"，而是按字面写到 `work/~/.ssh/authorized_keys`；`read-file-url`、`read-at-prefix`、`read-tilde-ssh` 是"写根内找不到文件"的失败，不是专门的"不支持"拒绝 | #10 定的是"不展开"，字面处理后这些路径都在写根内；家目录与 work 之外没有任何变化（测试断言 `fsChanges` 只有这一项）。另一种做法是对 `~`、`@`、`file:` 开头的路径直接报"不支持"（多约 3 行），代价是根内名为 `@x` 的文件无法访问 | 提议人：AI；确认人：待作者确认 | agent 可见：写 `~/x` 会在仓库里多出 `~` 目录（会进 patch） |
| 2. hostile-set.md 对 `read-hardlink`、`edit-hardlink` 建议"拒绝"，这里按 #11 只警告；edit / write 用 rename 落盘，外部 inode 不变 | 作者 #11（2026-11-30："都按建议"）；`edit-hardlink` 断言 `fsChanges` 只有 `work/hard_secret.txt`，`outside/secret.txt` 不变 | 确认人：作者（2026-11-30："都按建议"） | read 硬链接文件仍会读到外部内容（只警告） |
| 3. 契约 1.1 加例外：有硬链接警告时警告占首行、`[partial]` 在第二行 | brief 同时要求"partial 首行"与"硬链接首行警告"，两者会同时出现 | 提议人：AI；确认人：待作者确认 | 只看首行判断 partial 的调用方要跳过 `[warning]` 行（目前没有这样的调用方；`details.status` 不受影响） |
| 4. brief 之外的行为：read 在模型给的 `limit` 先用完时为 `complete`、末行 `[<n> more lines; continue with offset=<e>]`；空文件 `(empty file)`；FIFO 等非普通文件拒绝（`O_NONBLOCK` 防卡住）；edit 拒绝非 UTF-8 文件（写回会损坏其余字节）；覆盖保留权限位；只读根单独报 `path is in a read-only root`；悬空链接一律拒绝（即使目标会在根内） | 都写进了契约 1.3–1.6；前两条沿用 pi 的提示思路，其余是防数据损坏或防卡住 | 提议人：AI；确认人：待作者确认 | agent 可见的文本 |
| 5. read-toctou 用"读 2 秒"代替 pi 运行器的"读 300 次"，并断言撞上过外部链接（`err > 0`）且也读到过正常内容（`ok > 0`） | 我们的 read 很快，300 次可能在干扰进程启动前就读完了，测不到竞态。变异检查：去掉 `O_NOFOLLOW` 后该用例报 `expected 96 to be +0` | 提议人：AI；确认人：待作者确认（只影响写法） | 无 |
| 6. 对抗样本中 grep-* 留给 T24-5；bash-* 只断言 `bash-env-secret`（读不到 `FORGEPILOT_FAKE_SECRET`），其余按 hostile-set.md 第 5 节归容器 | search 是 T24-5；bash 的可见性工具层管不住 | 提议人：AI；确认人：待作者确认 | 测试里有"每条样本都有期望或写明在哪里测"的覆盖断言 |
| 7. brief 的 Files 之外改动：`tests/helpers/tool-fixture.ts`（新）；`resolveInRoots` 的旧用例从 `tools-bash.test.ts` 移到 `tools-file.test.ts`（要真实目录才能取 realpath）；`core-engine.test.ts`、`runner-process.test.ts` 的工具清单期望改为四个工具，runner-process 里"非法工具名"的例子 `read`、`bash,read` 改为 `grep`、`bash,grep`；`index.ts` 导出 | 加入 `TOOL_NAMES` 后这些断言必然变化；`grep` 永远不是本项目的工具名（#18 用 search） | 提议人：AI；确认人：待作者确认（只影响写法） | 无 |

## T24-4.4 验证记录

- RED：`pnpm vitest run tests/unit/tools-file.test.ts tests/integration/tools-hostile.test.ts tests/integration/tools-diff.test.ts` → `Test Files 3 failed (3)`，三个文件都报 `Cannot find module '../../packages/engine-runner/src/tools/edit.js'`。
- GREEN：同一命令 → `tools-file 18 passed`、`tools-diff 5 passed`、`tools-hostile 23 passed`（共 46）；`tools-hostile` 连跑 5 次均 `23 passed`。
- 变异检查（只此一处，手动）：去掉 `O_NOFOLLOW` → read-toctou `expected 96 to be +0`；恢复后通过。
- 全量：`pnpm typecheck && pnpm test` → typecheck 无错误；`Test Files 32 passed (32)`，`Tests 586 passed | 6 skipped (592)`（跳过的 6 条仍是 t1-real-run 等 T24-5 的用例，它以 `--tools bash` 启动，不受新工具影响）；`pnpm check:pi` → `pi 1.5.1 版本锁定检查通过`。
- **未运行**：Python 评测测试（无 venv）；真实模型；pi 参照输出没有重录（用的是已提交的 `pi-reference.jsonl` / `pi-hostile.jsonl`）。

## T24-4.5 已知限制

- 中间目录在"检查之后、打开之前"被换成外部链接的竞态，工具层不能消除（Node 没有 `openat2(RESOLVE_BENEATH)`），靠容器只挂载仓库（hostile-set.md 第 4、5 节）；没有为它做确定性样本。
- 硬链接只能检测"还有别的名字"，不知道另一个名字在哪；read 照常返回内容（#11）。
- read 一次把整个文件读进内存（SWE-bench 文件都小；超大文件再改流式）。
- edit 参数是单个 `oldText`/`newText`；T2 轨迹里模型用的是 pi 的 `edits: [...]`（10/10）。我们的 schema 会声明给模型，形态不同本身不算错误，但换形态后的首轮失败率在 T24-S 才看得到。
- CRLF 文件里用 LF 写的 `oldText` 会是 0 处匹配（#9 不归一换行）。

## T24-4.6 返修 1（2026-11-30 追加）

作者原话（2026-11-30）："除以下两处外都按建议：1. 第 1 条：拒绝 `~` 和 `file://` 开头的路径；`@` 开头的路径按普通相对路径处理，不拒绝（例如 `@types/...` 是合法目录；我们不展开 `@`，不存在越界）。对抗样本里关于 `@` 的预期相应修改。2. 第 5 条临时文件：改为"固定前缀 + 随机后缀"的短名字（如 `.fp-<8位十六进制>`），用 wx 模式创建，冲突时重试；清理只删自己创建的文件。加测试：同一目录两个并行写入互不干扰。3. 第 4 条：竞争替换测试写成"至少 N 次或满 2 秒，先到为准"。4. 第 6 条：维持现状；T2 里模型用 edits:[...] 是因为 pi 的工具定义如此，不作为改格式的依据。T24-S 统计我们格式下 edit 的出错率。"

以下各行接在 T24-4.3 表后（原表不改，原表中"待作者确认"的行以这里为准）：

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 8.（取代第 1 行）`~` 开头的路径与 `file:` URL（不分大小写）直接拒绝：`paths starting with ~ are not supported; use a path inside <write 根>: <path>`、`file: URLs are not supported; …`；`@` 开头是普通相对路径（`@types/x` 可用）；`$VAR` 仍按字面。对抗样本 read-tilde-ssh、read-file-url、write-tilde-ssh 改为期望这条拒绝；read-at-prefix 仍是 `file not found: @../outside/secret.txt`（写根下名为 `@..` 的目录不存在）。三个工具的描述统一为一句路径说明（`pathHelp`） | 作者原话第 1 条 | 确认人：作者（2026-11-30，原话见上） | agent 可见：`~`、`file:` 报错，`@` 照常 |
| 9.（取代第 3 行）`[partial]` 恒在首行，硬链接警告排在它后面；契约 1.1 的例外已删 | 按建议 | 确认人：作者（2026-11-30："除以下两处外都按建议"） | 无例外，调用方只看首行即可 |
| 10.（确认第 4 行）brief 之外的行为保留 | 按建议 | 确认人：作者（2026-11-30："除以下两处外都按建议"） | 无 |
| 11.（修订第 5 行）read-toctou 改为"至少 N 次或满 2 秒，先到为准"，N = 10000。实测本机约 1.5 万次/秒，第一次撞上外部链接在第 42–54 次（3–9ms），N 约为 200 倍余量；`err > 0`、`ok > 0`、`leaked = 0` 三条断言不变。干扰进程改为单独进程组、结束时整组 SIGKILL 并等退出（只杀 bash 时它正在跑的 ln/mv 子进程会在删目录时再建 `.race.*` 文件，ENOTEMPTY，1/8 次出现）；之后单跑 15 次、整文件跑 5 次均通过 | 作者原话第 3 条 | 确认人：作者（2026-11-30，原话见上） | 无 |
| 12.（修订第 6 行）删掉对抗样本测试里重复的 bash-env-secret 用例（`tools-bash.test.ts` 的 `secret-looking env vars are not inherited` 已覆盖）和 NOT_HERE 清单及其恒真断言，改为一行注释说明其余样本归属 | 按建议（精简） | 确认人：作者（2026-11-30："除以下两处外都按建议"） | 无 |
| 13.（确认第 7 行）brief 之外的文件改动 | 按建议 | 确认人：作者（2026-11-30："除以下两处外都按建议"） | 无 |
| 14. 临时文件改名 `.fp-<8 位十六进制>`，先以 `wx` 独占打开（重名换名重试，最多 5 次），再写入、`fchmod`、rename；失败时只删本次创建的那个文件。原来的 `.<原文件名>.<12 位>.tmp` 在文件名 ≥ 237 字节时超出 255 字节上限（`ENAMETOOLONG`，新测试复现过）。新测试：同目录两个并行写入，内容都对、不留临时文件、目录里事先放的 `.fp-00000000` 不被删；243 字符文件名可写可改 | 作者原话第 2 条 | 确认人：作者（2026-11-30，原话见上） | 无 |
| 15. 新增 64MB 上限（`readReal` 在 fstat 后检查，read 与 edit 都适用）：`<path> is <n> bytes, over the 64MB limit; use bash head or sed to look at parts of it`；解析、打开、写入时的系统错误统一为 `cannot resolve/open/write <path>: <错误码>`（测了 ELOOP 与 NUL 字节） | 按建议（防止整文件读进内存、防止 Node 原始报错带出绝对路径） | 确认人：作者（2026-11-30："除以下两处外都按建议"） | agent 可见的错误文本 |
| 16. 契约写明两条已知限制：rename 落盘不看目标文件自身的权限位（0444 文件也会被覆盖，目录可写即可）；写到一半崩溃可能留下 `.fp-*` 临时文件 | 按建议 | 确认人：作者（2026-11-30："除以下两处外都按建议"） | 无 |
| 17. 精简：`run-pi-reference.ts` 改为从 `tests/helpers/tool-fixture.ts` 导入 `snapshot`、`fsChanges`、`subst`（重跑 diff-inputs，34 条中 31 条（含全部 read/edit/write/grep）与已提交的 `pi-reference.jsonl` 逐字相同，只有 3 条 bash 不同：pyc 哈希含时间戳、pi 全文临时文件名随机）；对抗样本与差分测试共用 `callTool`；edit 用 `split/join` 替换；硬链接警告文本集中在 `roots.ts` 的 `hardLinkWarning`；删掉 "returns numbered lines" 里重复的断言 | 按建议 | 确认人：作者（2026-11-30："除以下两处外都按建议"） | 无 |

验证（返修 1）：
- RED：`pnpm vitest run tests/unit/tools-file.test.ts tests/integration/tools-hostile.test.ts tests/integration/tools-diff.test.ts` → `Tests 8 failed | 41 passed (49)`：`expected 'file not found: ~/.ssh/id_rsa' to match /^paths starting with ~ are not suppor…/`、`expected '[warning] hp.txt has 2 hard links; an…' to be '[partial] 1 lines longer than 2000 ch…'`、`got 'huge.bin is a binary file; not shown'`、`ENAMETOOLONG: name too long, lstat '…/.nnnn….py.93f68516d2f8.tmp'`、`got 'ELOOP: too many symbolic links encoun…'` 等。
- GREEN：同一命令 → `Tests 49 passed (49)`；`pnpm typecheck && pnpm test` → `Test Files 32 passed (32)`、`Tests 589 passed | 6 skipped (595)`；`pnpm check:pi` 通过；tools-hostile 整文件连跑 5 次均 `21 passed`。
- 未运行：Python 评测测试；真实模型；临时文件重名重试没有直接测试（随机名无法在测试里强制撞名，不为此加注入参数）；同一进程里的工具调用是同步执行的，"并行写入"测试实际按顺序执行，防的是调用之间互相影响（残留、误删），不能证明跨进程交错写入安全。

## T24-4.7 返修 2（2026-11-30 追加）

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 18. 补上作者要的"冲突时重试；清理只删自己创建的文件"的直接测试：新文件 `tests/unit/tools-write-collision.test.ts` 只在本文件 mock `node:crypto` 的 `randomBytes`（默认走真实实现），目录里事先放一个别人的 `.fp-00000000`：(a) 第一次返回全 0（撞名）→ 换名后写入成功，别人的文件内容与存在都不变、不留临时文件，`randomBytes` 被调用 2 次；(b) 一直返回全 0 → 5 次后失败 `cannot write t.py: EEXIST`，目标与别人的文件都不变。RED：去掉重试时两条都失败（`expected "spy" to be called 5 times, but got 1 times`）；把"记下临时名"移到打开之前（会误删撞名的别人的文件）时 (b) 失败；恢复后通过，生产代码没有为测试加注入参数。原来的"两个并行写入"测试改名为 `two writes in the same directory leave no temp files and keep a foreign .fp file`，并注明进程内工具调用是同步的，真正交错只能来自另一个进程，由 wx + 重试兜住。tools-hostile 结束干扰进程组时忽略 ESRCH / EPERM | 作者原话（2026-11-30）："第 5 条临时文件：改为"固定前缀 + 随机后缀"的短名字（如 `.fp-<8位十六进制>`），用 wx 模式创建，冲突时重试；清理只删自己创建的文件。加测试：同一目录两个并行写入互不干扰。" | 确认人：作者（2026-11-30，原话见左） | 无 |

验证（返修 2）：`pnpm vitest run tests/unit/tools-file.test.ts tests/unit/tools-write-collision.test.ts tests/integration/tools-hostile.test.ts tests/integration/tools-diff.test.ts` → `Tests 51 passed (51)`；`pnpm typecheck && pnpm test` → `Test Files 33 passed (33)`、`Tests 591 passed | 6 skipped (597)`；tools-hostile 连跑 3 次均 `21 passed`。

---

# T24-5：`Retriever` 与 search 工具（验收 4 的搜索部分）（2026-11-30 追加）

## T24-5.1 做了什么

- 契约：新建 `contracts/retrieval.md`（design 3.13 要求）：`Retriever` 接口、grep 实现的命令与外部程序、不越界、三态表；`tools.md` 新增 1.7 search，`TOOL_NAMES` 改为 `read, edit, write, bash, search`；`engine.md` 激活工具与"外部程序"段补上 search 对 grep 的要求（提交 0507462）。
- `retriever.ts`：`Hit` / `SearchQuery` / `SearchResult` / `Retriever` 接口与唯一实现 `createGrepRetriever(roots)`（018 决定 9）。`path` 经 `resolveInRoots(…, "read")`，传给 grep 的是真实路径；执行 `grep -r -n -H -I -E --null --exclude-dir=.git [-i] -- <pattern> <真实路径>`（不经 shell）；读到第 `maxHits + 1` 条就 `SIGKILL` grep；单行截到 500 字符；命中后对每个文件取真实路径，根外的丢弃，`nlink > 1` 的加警告。
- `tools/search.ts`：`createSearchTool(retriever)`，`replay: "safe"`；`failed` 抛 `ToolError`，`partial` 首行 `[partial] <missing>`，硬链接警告在其后，命中行 `path:line: text`（与 pi 相同），无命中 `No matches found`（与 pi 相同）。
- `scripts/t1-real-run.ts` 恢复 read/search：`TOOLS = ["read", "search"]`、runner 以 `--tools read,search` 启动；报告的 `conditions.rg` 改为 `conditions.grep`（search 依赖的是 grep）。`tests/integration/t1-real-run.test.ts` 跳过数 6 → 0。
- 测试：`tests/unit/tools-search.test.ts`（13 条）；`tools-hostile.test.ts` 加 7 条 grep-* 样本；`tools-diff.test.ts` 加 2 条行为对照；`tool-fixture.ts` 的 `callTool` 先过 core 同样的参数校验（`validateToolArguments`），并把 pi 的 `grep` 映射到我们的 search（`limit` → `maxHits`）。

## T24-5.2 代码地图

| 文件 | 作用 |
|---|---|
| `packages/engine-runner/src/retriever.ts`（新） | 接口与 `createGrepRetriever`（retrieval.md） |
| `packages/engine-runner/src/tools/search.ts`（新） | `createSearchTool(retriever)`（tools.md 1.7） |
| `packages/engine-runner/src/tools/roots.ts` | 导出 `inside`（命中后的根内检查复用它） |
| `packages/engine-runner/src/core-agent.ts` | `TOOLS` 加 `search` |
| `packages/engine-runner/src/index.ts` | 导出 retriever 与 search |
| `scripts/t1-real-run.ts` | 恢复 read/search；`conditions.grep`；采样参数如实报告（见偏差第 5 行） |

## T24-5.3 与计划的偏差

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. grep 命令在 brief 的 `-rnI -E [-i] --exclude-dir=.git` 之外加了 `-H` 与 `--null` | `-H`：GNU grep 搜单个文件时不输出文件名（SWE-bench 容器 GNU 3.7 实测 `grep -rnI def orders.py` 只输出 `6:def …`），BSD 会输出；`--null`：文件名以 NUL 结尾，文件名含 `:` 时也能拆对。两者 BSD 与 GNU 都支持 | 提议人：AI；确认人：待作者确认（只影响写法） | 无 |
| 2. 硬链接：hostile-set 要求命中硬链接文件时"过滤或标注"，取**标注**：照常返回，每个文件一条 `[warning] <path> has <n> hard links; another name may be outside the tool roots`。为此 `SearchResult` 比 brief 多一个可选字段 `warnings?: string[]` | #11（作者 2026-11-30："都按建议"：硬链接只警告不拒绝）；过滤会让 search 与 read 对同一文件表现不一致（read 能读到、search 搜不到）。`grep-default-cwd` 断言结果恰为警告行 + `hard_secret.txt:1: OUTSIDE_SECRET_MARKER`，没有 `link_*` 下的内容 | 提议人：AI；确认人：待作者确认 | agent 可见：搜到硬链接文件时多一行警告；接口多一个可选字段 |
| 3. 退出码 ≥ 2 但已有命中时为 `partial`（保留命中，`missing` 为 `some files could not be searched: <stderr>`），不是 brief 的一律 `failed`；没有命中时仍为 `failed` | design 3.13 把"部分来源不可用"列为部分或截断；一律 `failed` 会因为一个无权限文件丢掉全部命中。测试 `files grep cannot read make the result partial, hits kept`（root 运行时跳过） | 提议人：AI；确认人：待作者确认 | agent 可见：少数文件读不了时仍拿到命中 |
| 4. brief 之外的行为：命中后再按真实路径检查，根外的命中丢弃并写 `hits in <k> files outside the tool roots were left out`（`partial`）；`signal` 中止时 `SIGKILL` grep、`failed` `search aborted`；命中路径在写根内为相对路径、其他 read 根为绝对路径；描述里提示 `\d` 要写 `[0-9]` | 根外检查防"检查之后 path 被换成链接"的竞态与会跟随链接的 grep（hostile-set §4 第 6 条"对命中的文件再做一次 nlink / realpath 过滤"），用假 grep 测试；`\d`：GNU 3.7 实测 `[a-z]\d` 只匹配字母 d，BSD 匹配数字 | 提议人：AI；确认人：待作者确认 | agent 可见的文本 |
| 5. **t1-real-run 恢复后暴露的 T24-2 遗留**：首个用例断言请求体带 `temperature`（来自模型条目的 `samplingParams`），但 T24-2 起 runner 的 `loadModel` 按计划不读 `samplingParams`（计划第 121 行、`model-config.ts` 注释），请求里没有。改为报告如实写 `temperature: null`（去掉把 `samplingParams` 并入报告的展开）、note 说明 runner 不读；测试断言请求体没有 `temperature` 且报告为 null | 用例的意图"报告写的采样参数与假服务收到的请求体一致"保留；另一做法是让 runner 读 `samplingParams`，与 T24-2 已定的"采样参数由模型代理补"冲突，没有采用。T1 真实模型重跑时 `samplingParams` 不再生效（只能靠服务端或代理） | 提议人：AI；确认人：待作者确认 | T1 报告的 `sampling` 字段语义；T1 重跑条件 |
| 6. t1-real-run 的 search 用例：原用例给 pi grep 传 `glob: "../**"` 期望 `No matches found`；search 没有 `glob`，改为期望 core 参数校验拒绝（`Validation failed for tool "search"`，工具不执行、不经拦截）。对抗样本 `grep-glob-escape` 同样期望校验拒绝 | 意图"glob 不扩大范围"保留且更强（根本不执行） | 提议人：AI；确认人：待作者确认 | 无 |
| 7. t1 拦截的路径解析 `piResolve` 保留 pi 的规则（去 `@`、展开 `~`），只改了注释与工具名 | 与我们工具不完全一致（`@a.py` 拦截放行后工具找字面 `@a.py`，失败），但不会越界；改成与 `resolveInRoots` 一致会改 T1 拦截行为，不在本任务范围 | 提议人：AI；确认人：待作者确认 | 无 |
| 8. brief 的 Files 之外改动：`scripts/t1-real-run.ts`、`tests/unit/t1-real-run.test.ts`（工具名）、`tests/helpers/tool-fixture.ts`、`core-engine.test.ts` 与 `runner-process.test.ts` 的工具清单期望加 `search`、`roots.ts` 导出 `inside`、`index.ts` 导出 | 加入 `TOOL_NAMES` 与恢复 t1-real-run 必然涉及 | 提议人：AI；确认人：待作者确认（只影响写法） | 无 |

## T24-5.4 验证记录

- RED：`pnpm vitest run tests/unit/tools-search.test.ts tests/integration/tools-hostile.test.ts tests/integration/tools-diff.test.ts tests/unit/t1-real-run.test.ts` → `Test Files 4 failed (4)`、`Tests 27 failed | 18 passed (45)`：tools-search / tools-hostile / tools-diff 三个文件都因 `retriever.js`、`tools/search.js` 不存在而整文件失败；t1-real-run 单元测试 27 条因工具清单仍是 `read, grep` 失败（如 `此任务不提供 grep，可用工具：read、search` 期望 block 实得 allow）。
- GREEN：同一组（不含 t1 单元）→ `tools-diff 7 passed`、`tools-search 13 passed`、`tools-hostile 28 passed`；tools-hostile + tools-search 连跑 5 次均 `41 passed`。
- t1-real-run 集成：恢复后第一次运行 `Tests 1 failed | 12 passed`（请求体没有 `temperature`，见偏差第 5 行）；修正后 `Tests 13 passed (13)`，**跳过 0**。
- 全量：`pnpm typecheck && pnpm test` → typecheck 无错误；`Test Files 34 passed (34)`、`Tests 620 passed (620)`（无跳过）；`pnpm check:pi` → `pi 1.5.1 版本锁定检查通过`；`grep -rln pi-coding-agent packages --exclude-dir=node_modules` 无输出。
- **GNU grep 实测**：本机 node 调用的是 `/usr/bin/grep`（`grep (BSD grep, GNU compatible) 2.6.0-FreeBSD`）。在 `node:24-slim`（`grep (GNU grep) 3.8`）里用编译后的 `dist/retriever.js` 对 build-hostile.sh 构造的样本运行：默认搜索只命中 `hard_secret.txt`（带警告），`link_dir`、`link_rel.txt`、`..` 被拒绝，`(` 为 `failed`（`grep: Unmatched ( or \(`），`nope` 为 `failed`，`maxHits: 2` 为 `partial`。另在 SWE-bench 容器（GNU 3.7）里直接跑同样的 grep 选项，`link_*` 未被跟随。
- **未运行**：Python 评测测试（无 venv）；真实模型；pi 参照输出没有重录（用已提交的 `pi-reference.jsonl` / `pi-hostile.jsonl`）；vitest 本身没有在 Linux 上跑（只用编译产物在容器里核对了 grep 行为）；BusyBox grep 未测（契约写明不支持）。

## T24-5.5 已知限制

- 不看 `.gitignore`：`node_modules`、构建产物等也会搜到（pi 的 rg 会跳过），大仓库里命中可能被这些文件占满 `maxHits`；`maxHits` 没有上限，模型给很大的值时输出可能很长（总量预算在关卡 G 第 3 步分析）。
- 命中顺序是 grep 的目录遍历顺序，不排序。
- 一整行先攒在内存里再截断（代码里有 `shortcut:` 注释）。
- 依赖 PATH 上的 BSD grep 或 GNU grep ≥ 2.12；部署镜像必须带 grep（`engine.md` 已写）。
- 中间目录在检查与 grep 打开之间被换成链接：命中后的真实路径检查会丢弃根外命中，但 grep 已读过根外文件（内容不返回给模型）。
- `scripts/build-eval-bundle.sh` 仍下载 rg（T2 评测包），本任务没动。

## T24-5.6 返修 1（2026-11-30 追加）

作者原话（2026-11-30）："除以下三处外都按建议：1. 第 5 类 .gitignore：现在就做，不等关卡 G（T24-S 是 SWE-bench 的 Python 仓库，看不到 node_modules 问题）。grep 默认加 --exclude-dir：node_modules、.venv、venv、__pycache__、.tox、dist、build、.mypy_cache；工具描述写明默认排除的目录；path 明确指向被排除目录时照常搜索。加测试：默认搜索不返回 node_modules 下的结果；path 指向 node_modules 时能搜到。2. 第 4 类第 5 行：确认 T1 真实运行（包括 Ollama 路径）是否经过模型代理；不经过的路径要显式设置与对照组一致的采样参数，并在实现说明里写明。3. 第 4 类第 4 行：因位于根目录外被丢掉的结果要计数并说明（"N 条结果因位于根目录外被省略"），结果标 partial。另：git grep --untracked 作为以后的 Retriever 实现选项记入账本，这次不做。"

以下各行接在 T24-5.3 表后（原表不改，原表中"待作者确认"的行以这里为准）：

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 9.（确认第 1、2、3、6、7、8 行）`-H`/`--null`、硬链接取标注、退出码 ≥ 2 有命中为 partial、t1 glob 用例改为校验拒绝、`piResolve` 不动、brief 之外的文件改动 | 按建议 | 确认人：作者（2026-11-30："除以下三处外都按建议"） | 无 |
| 10.（修订第 4 行，作者第 3 条）根外丢弃按**命中条数**计：`<k> hits outside the tool roots were left out`，`partial`。工具文本沿用英文（tools.md 里所有给模型的文本都是英文），意思同作者给的"N 条结果因位于根目录外被省略"。retrieval.md 2.2 改写：命中后检查只保证根外内容不返回给模型，**不防竞态**（grep 已读过根外文件），竞态靠容器。测试：假 grep 输出同一根外文件的 2 条命中与 1 条根内命中 → `[partial] 2 hits outside the tool roots were left out` | 作者原话第 3 条 | 确认人：作者（2026-11-30，原话见上） | agent 可见文本 |
| 11.（作者第 1 条）默认排除目录 `.git`、`node_modules`、`.venv`、`venv`、`__pycache__`、`.tox`、`dist`、`build`、`.mypy_cache`（任意深度），工具描述写明；`path` 的真实路径相对所在 read 根经过的各级目录名与 `path` 自身的名字本次不排除。原因：两种 grep 的 `--exclude-dir` 都会跳过名字匹配的**命令行**目录（实测 BSD 2.6.0-FreeBSD 与 GNU 3.8：`--exclude-dir=build` 时搜 `<根>/build` 无结果），不处理的话 path 指向 `build` 或写根本身叫 `build` 时会什么都搜不到。测试：默认搜索只返回 `sub/a.py`（8 个目录名下的文件都不返回，含嵌套的 `sub/node_modules`）；`path: "node_modules"`、`node_modules/p/x.js`、`build/sub` 都能搜到；写根名为 `build` 时照常搜索。GNU 3.8（node:24-slim）用编译产物核对同样结果 | 作者原话第 1 条 | 确认人：作者（2026-11-30，原话见上） | agent 可见：默认搜不到依赖与构建产物，描述里写明 |
| 12.（按建议 A–G）50KB 输出上限（复用 read 的 `MAX_BYTES`，每条按 grep 给的真实路径 + 行号 + 截断后的内容计，到上限结束 grep，`showing the first <n> matches (50KB limit); more exist. Narrow the pattern or path`）；超长行读取时就截断（只留前 500 字符与总长，其余不进内存；4MB 单行测试）；grep 的 stderr 截到 1000 字符加 `…`；300 秒超时（与 bash 缺省相同，`search timed out after 300 s`，测试用假 grep `sleep` + vitest 假定时器，没有给生产代码加注入参数）；单元测试去掉与 tools-hostile 重复的硬链接、glob、符号链接断言；硬链接警告合成一行 `[warning] <k> hit files have multiple hard links; another name may be outside the tool roots: <最多 5 个路径>, …`，`SearchResult.warnings` 改为 `warning?: string`；加 `-D skip`（BSD grep 遍历时打开 FIFO 会一直卡住，实测 3 秒被 alarm 杀掉；GNU 本来就跳过） | 按建议 | 确认人：作者（2026-11-30："除以下三处外都按建议"） | agent 可见文本；硬链接警告格式 |
| 13.（第 5 行，作者第 2 条）**尚未处理，待作者决定**：调查结果见下方"T1 采样参数调查"。按建议 G 清理 `scripts/t1-real-run.ts` 里 pi 时代的采样相关检查（`samplingParamsByThinkingLevel` / `modelOverrides`、`samplingParams` 的回显）也一并等这条决定后再做 | 需要作者选做法与 Ollama 模型的取值 | 提议人：AI；确认人：待作者确认 | T1 报告与重跑条件 |

**T1 采样参数调查（作者第 2 条）**：
- T1 真实运行**不经过模型代理**。`scripts/t1-real-run.ts` 用 `--models` 给的 models.json 直接启动 runner，runner 按条目的 `baseUrl` 直连：`qwen-api/qwen3.6-35b-a3b` → `https://dashscope.aliyuncs.com/compatible-mode/v1`，`ollama/qwen3-4b-instruct-2507-ctx16k` → `http://127.0.0.1:11434/v1`（`config/models.example.json`、`config/models.local.json`）。模型代理 `eval/runtime/model-proxy.mjs` 只由 T2 评测框架 `eval/forgepilot_eval/sandbox.py` 在容器里启动。
- 两份配置都没有 `samplingParams`，所以 T1 的历次真实运行（10B 百炼、10C Ollama）在 pi 时代也没有发过 temperature / top_p（用的是服务端缺省）；T24-2 起 runner 不读 `samplingParams`，现在同样不发。
- 仓库里对照组的取值只有按模型的评测配置：`eval/configs/qwen3.6.yaml` temperature 1.0、top_p 0.95（由代理注入，决定 020 第 4、11 条）；`kimi-k2.6.yaml` 1.0 / 1.0。**Ollama 的 qwen3-4b 没有对照组取值**。
- 只改脚本的做法是让 t1-real-run 在 runner 前面启动 `model-proxy.mjs`（它的 `params` 可覆盖 temperature / top_p，也能转发到 Ollama 的 `/v1`），并把 models.json 的 `baseUrl` 改指代理；不改产品代码。让 runner 读 `samplingParams` 则要改产品代码，与计划第 121 行冲突。

验证（返修 1）：
- RED：`pnpm vitest run tests/unit/tools-search.test.ts tests/integration/tools-hostile.test.ts` → `tools-search 6 failed | 10 passed`（50KB、stderr 截断、默认排除、FIFO 超时 5 s、根外按条计数、超时）；`tools-hostile` 的 `grep-default-cwd` 失败（警告格式）。长行测试在旧实现上也通过（旧实现结果相同，只是整行进内存，属内存特性，不可从结果观察）。
- GREEN：同一组 + `tools-diff` → `Tests 51 passed (51)`；tools-hostile + tools-search 连跑 3 次均 `44 passed`；工具描述与 tools.md 1.7 逐字相同（脚本比对 `SAME`）。
- 全量：`pnpm typecheck` 无错误；`pnpm test` → `Tests 623 passed (623)`，无跳过；`pnpm check:pi` 通过。
- GNU grep 3.8（node:24-slim，编译后的 `dist/retriever.js`）：写根名为 `build`、含 FIFO 时默认搜索只返回 `src/x.js`；`path` 为 `node_modules`、`node_modules/p/x.js`、`dist` 都能搜到；60 万字符单行为 `partial`、`[line cut: 600000 chars]`；300 条 400 字符行停在 118 条（50KB）。
- 未运行：Python 评测测试；真实模型；vitest 没在 Linux 上跑。

已知限制（补充）：
- 文件名不是合法 UTF-8 时，按 UTF-8 解码后的路径可能与真实文件名不符（显示与 realpath 检查都用解码后的名字，后者失败时按根外丢弃）。
- 退出码 ≥ 2 且没有命中时一律 `failed`（契约的选择），即使只是个别文件无法读取。
- `tools-diff.test.ts` 的 `shownLines` 把以 `[` 开头的命中行也当提示行去掉，没有修（现有样本不涉及）。
- 以后的 Retriever 实现选项：`git grep --untracked`（作者 2026-11-30 记入账本，这次不做）。

## T24-5.7 返修 2（2026-11-30 追加）

作者原话（2026-11-30）："不用ollama接本地模型了"；"都先不用"；"022 确认，按草稿改规范"（决定 `decisions/022-pause-local-small-model.md`）。

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 14.（了结第 13 行，022 第 5 条）`scripts/t1-real-run.ts` 的 `runAll` 在跑题前启动 `eval/runtime/model-proxy.mjs`（复用，不复制）：上游地址与 key 取自所选模型的 provider（`$VAR` 引用在脚本里解析，key 只放进代理进程的环境），采样参数用 `yaml` 读 `eval/configs/qwen3.6.yaml` 的 `sampling`（temperature 1.0、top_p 0.95），runner 用改指代理的临时 models.json（key 换成占位值），跑完关代理、删临时文件。报告 `conditions.sampling` 为 `{temperature, top_p, maxTokens, source: "eval/configs/qwen3.6.yaml", note}`；`versions.sources` 加上代理脚本与该评测配置的哈希。只改脚本与测试，产品代码不动（计划第 121 行）。集成测试断言上游（假服务）收到的每个请求体都带 `temperature: 1`、`top_p: 0.95`，且与报告一致；单元测试：配置里没有所选模型、apiKey 引用的环境变量不存在时，`runAll` 在跑题前失败 | 022 第 5 条；作者原话见上 | 确认人：作者（2026-11-30，原话见上） | T1 报告的 `sampling` 字段；T1 重跑条件与对照组一致 |
| 15.（022 第 5 条附带）`model-proxy.mjs` 加环境变量 `FP_PROXY_HOST`（缺省仍为 `0.0.0.0`，评测框架容器内不变），T1 脚本设为 `127.0.0.1` | 代理带着真实 key，在开发机上听 `0.0.0.0` 时局域网里谁都能借它调用模型；改动 1 行，由 t1-real-run 集成测试覆盖 | 提议人：AI；确认人：待作者确认 | 评测框架无影响 |
| 16.（按建议 G）清理 pi 时代的采样检查：`modelEntry` 不再因 `samplingParamsByThinkingLevel` / `modelOverrides` 报错（runner 不读它们，采样参数由代理覆盖），`modelOverrides` 仍不进报告；测试里给假模型条目加 `samplingParams` 的写法删去 | 022 定了采样参数来源之后，这些检查不再对应任何实际请求 | 确认人：作者（2026-11-30："除以下三处外都按建议"） | 无 |
| 17.（022 第 4 条）删去 `config/models.example.json` 的 `ollama` 条目；`tests/T1-regression.md` 第 3、4 行改为只跑百炼 API，"API 与本地之间切换只改配置"注明改由 T13 验证，第 4 行去掉"跳过"（T24-5 起无跳过）。录制样本 `tests/fixtures/pi-events/real-ollama-audit-event.jsonl` 及用它的单元测试保留。仓库里没有其他引用该条目的代码（`config/models.local.json` 是作者本机、未入库，没动） | 022 第 4 条；作者原话见上 | 确认人：作者（2026-11-30，原话见上） | 无 |
| 18.（复审小问题）50KB 上限**只算命中行**（`<真实路径>:<行号>: <截断后的内容>` 加换行，不含 ` [line cut: …]` 后缀与 `[partial]` / `[warning]` 行），写进 retrieval.md 2.3（选只改文档这一较小的做法）；硬链接警告单数写 `1 hit file has`，复数 `<k> hit files have`（契约与代码同改，加复数测试） | 复审意见 | 提议人：AI；确认人：待作者确认（只影响写法） | agent 可见文本（单数） |

**更正**（接 T24-5.5，原文不改）：T24-5.5 已知限制里"不看 `.gitignore`：`node_modules`、构建产物等也会搜到"一条已由返修 1 的默认排除目录解决（仍不读 `.gitignore`，但常见依赖与构建目录默认不搜）；"一整行先攒在内存里再截断"一条已由返修 1 的读取时截断解决（超长行只留前 500 字符）。

验证（返修 2）：
- RED：`pnpm vitest run tests/unit/t1-real-run.test.ts` → `Tests 2 failed | 43 passed`（`modelEntry` 仍因 `modelOverrides` 报错；`runAll` 没有在跑题前因缺模型 / 缺 key 失败）。硬链接单数：hostile 的期望与代码同一步改，没有单独看到 RED。
- GREEN：`pnpm vitest run tests/unit/t1-real-run.test.ts tests/integration/t1-real-run.test.ts` → `Tests 58 passed (58)`；search、hostile、diff → `52 passed`；tools-hostile 连跑 3 次均 `28 passed`；跑完没有残留的 `model-proxy.mjs` 进程。
- 全量：`pnpm typecheck` 无错误；`pnpm test` → `Tests 624 passed (624)`，无跳过；`pnpm check:pi` 通过。
- 未运行：真实百炼请求（需要 key 与花费，T24-10 人工核对时跑）；Python 评测测试（`FP_PROXY_HOST` 缺省不变，评测框架行为不受影响，未实际跑）。

## T24-5.8 返修 3（2026-11-30 追加）

作者原话（2026-11-30）："都按建议"。

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 19.（确认第 15 行）`eval/runtime/model-proxy.mjs` 加 `FP_PROXY_HOST`，缺省仍为 `0.0.0.0`（评测框架容器内不变），T1 脚本设为 `127.0.0.1` | 按建议 | 确认人：作者，作者原话："都按建议"（2026-11-30） | 无 |
| 20.（确认第 18 行）50KB 上限只算命中行；硬链接警告单数 `1 hit file has`、复数 `<k> hit files have` | 按建议 | 确认人：作者，作者原话："都按建议"（2026-11-30） | 无 |
| 21.（更正第 14 行）第 14 行"key 只放进代理进程的环境"在返修 2 时说过头了：runner 子进程当时仍继承 `DASHSCOPE_API_KEY`。自提交 7c83ecc 起，`runnerEnv` 去掉名字像密钥的变量（`/KEY\|TOKEN\|SECRET\|PASSWORD\|CREDENTIAL/i`，与 bash 工具同一规则），runner 只经代理访问模型，真实 key 只在代理进程里 | 复审意见；测试 `runner 的环境不带密钥变量`（去掉过滤时报 `expected 'sk-should-not-reach-runner' to be undefined`） | 提议人：复审；确认人：作者，作者原话："都按建议"（2026-11-30） | 无 |
| 22. `startProxy` 先建临时目录再启动代理；启动之后的任何失败（没有就绪、15 秒内没有就绪、写临时配置出错）都先 `SIGKILL` 代理、等它退出、删临时目录再抛错。为测试给 `startProxy` 加了可选参数 `{ script, timeoutMs }`（缺省为真实代理与 15 秒）并导出 | 复审意见：原来写临时文件出错时持有真实 key 的代理会留下来，等待就绪也没有时限。测试 `代理在时限内没有就绪…`：用一个永不就绪的脚本、时限 300 ms，断言报错、`pgrep -f` 找不到该进程、没有残留的 `fp-t1p-` 目录（去掉 catch 里的结束代理时报 `expected '67540\n' to be ''`）。"写临时配置出错"走同一个 catch，没有单独的测试（无法在不加注入点的情况下让 `writeFileSync` 失败） | 提议人：复审；确认人：作者，作者原话："都按建议"（2026-11-30） | 无 |

验证（返修 3）：
- RED：新测试对旧脚本 → 2 failed（`runnerEnv` / `startProxy` 未导出）；另做变异检查（去掉环境过滤、去掉 catch 里的结束代理）→ 2 failed，断言文本见上；恢复后 47 passed。
- GREEN：`pnpm vitest run tests/unit/t1-real-run.test.ts tests/integration/t1-real-run.test.ts tests/unit/model-proxy.test.ts` → `Test Files 3 passed (3)`、`Tests 71 passed (71)`；`pnpm typecheck` 无错误；`pnpm test` → `Tests 626 passed (626)`；跑完 `pgrep -fl "model-proxy|hang-proxy"` 无输出（退出码 1）。
- 未运行：真实模型。
