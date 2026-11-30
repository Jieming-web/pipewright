# T24 引擎改接 pi-agent-core 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **本项目覆盖规则**（作者，见记忆 feedback-stop-after-each-small-task / feedback-ponytail-review-per-task）：每个小任务（T24-N）做完 → 规格+质量审查 → 单独一次 ponytail-review → **停下等作者审查理解后才开始下一个**。返修每个小任务最多 3 轮。

**Goal:** 把 engine-runner 从 pi-coding-agent 的 `createAgentSession` 换成直接组装 pi-agent-core 的 `Agent`，模型请求走 pi-ai；插话经协议进入 `Agent.steer()` 并保证"送达或报告未送达"；工具、压缩按 T2 基线的真实失败逐项加入，每项先登记预测。

**Architecture:** runner 进程结构、统一引擎接口（WebSocket 消息）与拦截协调器不变；`PiEngine` + `createPiSession` 替换为 `CoreEngine` + `createCoreAgent`。工具是 `AgentTool` 实现，放在 `packages/engine-runner/src/tools/`，路径边界统一由 `ToolRoots { read: string[]; write: string }` 决定（019：可读多个仓库根、只写一个）。压缩放在 `convertToLlm` 里，只影响发给模型的请求。pi-coding-agent 降为根目录 devDependency，只用于差分测试（把 pi 的工具当参照答案）。

**Tech Stack:** TypeScript（Node ≥ 22.19）、`@earendil-works/pi-agent-core` / `pi-ai` / `pi-mcp` 1.5.1、vitest、fast-check、ws、zod；评测侧 Python 不改产品代码。

**Spec:** `docs/specs/tasks.md`「T24」；`decisions/018`（决定 6、9、11 与「后果」）；`decisions/019`（工具边界）；`decisions/020`（对照组改为 Claude Code，删 T24 验收 7）；`design.md` 3.13、3.15.11、3.16.1；`contracts/engine.md`、`agent-events.md`；T1 验收条目见 tasks.md「T1」。

**依据的分析**（2026-11-28/29，只读、不花钱；结论都带源码行号或实测输出）：
- 插话语义：`docs/plans/2026-11-29-T24-analysis/steer-state-machine.md`（探针 `scripts/t24-analysis/steer-probe.mjs`，13 个边界用例）
- pi 工具的确切行为：`docs/plans/2026-11-29-T24-analysis/pi-tools-behavior.md`
- 越界对抗样本：`docs/plans/2026-11-29-T24-analysis/hostile-set.md`；差分输入与 pi 参照输出：`tests/fixtures/tool-diff/`（脚本 `scripts/t24-analysis/`）

## 修订记录

| 日期 | 改了什么 | 为什么 |
|---|---|---|
| 2026-11-30 | ① 新增 T24-5b：vitest 每次全量测试自动保存 JSON；按 30 次运行的 JSON 算墙钟断言余量，比例 > 0.5 的能改为相对比较或 fake timers 的就改；② T24-S 第 1 步改为 #13（core 版评测配置 + `test_run_task.py` 改 1 行），Python 测试全绿后再做其余步骤与 Mac 冒烟、报价；③ T24-S 第 1 步加核对：评测记录能区分基础设施错误（超时、取消未生效、进程未清理）与 agent 未解题，每次运行的事件日志带时间戳并保存 | 全量测试 41 次中有 1 次偶发失败，输出未保存、无法定位；作者 2026-11-30："偶发失败按第 1 种做（vitest 每次全量测试自动保存 JSON），另加：1. 用已有的 30 份 JSON 算出 27 处墙钟断言的余量比例（观测最大耗时 / 断言时限），按比例排序列出；比例 > 0.5 的逐个判断，能改为相对比较或 fake timers 的就改，报告改了哪些。不再加压盲跑。2. 注意：服务器上跑的是评测，不跑 vitest。服务器上的证据靠评测运行本身：确认评测记录能区分基础设施错误（超时、取消未生效、进程未清理）与 agent 未解题，每次运行的事件日志带时间戳并保存。"；"T24-S 顺序调整：第 13 条（core 版评测配置 + test_run_task.py 改 1 行）挪到第一步，Python 测试全绿后再做 Mac 冒烟和报价。" |
| 2026-11-29（四） | ① T24-S 与关卡 G 移到 T24-5 之后、T24-6 之前，T24-S 改用"core + 全套工具、不压缩"，探针给 bash、read、search；② 工具不作研究重点：删 Stryker，差分只留对抗样本与少量行为对照，工具细节按 T2 现有轨迹定，工具不进关卡 G 的映射与预测登记；③ 关卡 G 第 3 步加工具输出预算分析；④ T28 参照组取消 | 021（作者 2026-11-29："只接bash跑SWE没有意义啊"；"不该在工具上花评测预算，也不该把它们当成项目的亮点"） |
| 2026-11-28 | 初稿（10 个小任务，工具先于引擎） | — |
| 2026-11-29（三） | T24-S 的探针改为作者定的"第 4 种做法"：仅 bash，不改文件由环境保证，关判分、只看固定格式 JSON 回答，回答分 valid / invalid_format / no_answer 三态，记录 `modified` 指标 | 作者 2026-11-29："探针只给 bash，但“不改文件”不靠提示词，而是由运行环境保证；判分也只看回答，不看补丁" |
| 2026-11-29（二） | ① 删 T24-8（退路，020 第 6 条）；② 新增 T24-S：T24-2 后用"core + 仅 bash"在一次服务器会话里跑难题探针、dev-v1 基线与噪声底（020 决定 3，原 T2 计划 Task 3 移到这里），关卡 G 的数据来自这次会话；③ 原 T24-9 中"core + 仅 bash"评测配置与 #13 的 Python 测试改动提前到 T24-S | 作者 2026-11-29："最后是要和claude code这种模型比，不用和pi- coding-agent比较了"；"全部暂停，等 core 版" |
| 2026-11-29 | ① 顺序改为：spike → 只接 bash 的 core 引擎 → 插话协议与 T1 回归 → **失败分类与预测登记关卡** → 文件工具 → 搜索 → 压缩 → MCP → 退路 → 评测 → 收尾；② 工具边界改为 `ToolRoots`；③ 插话加"送达 / 未送达"记账；④ 测试加 fast-check 性质测试、对 pi 的差分测试、对抗样本、Stryker 变异测试；⑤ 待定事项按作者清单编号重排 | ① 作者 2026-11-29 同意"spike 之后先只接 bash"（它同时就是 pi-agent-core + 仅 bash 的参照组），工具与压缩要对应 T2 基线里真实出现的失败；② 019；③ steer 状态机分析发现 core 会把插话静默留在队列、串进下一个任务；④ 作者 2026-11-29 粘贴的要求（性质测试 numRuns ≥ 200、差分、对抗样本、变异分数） |

## 开工前环境检查（2026-11-28，已执行）

Node v24.15.0、pnpm 10.34.9、Docker 29.3.1 可用；pi-agent-core / pi-ai / pi-mcp 1.5.1 在 npm 上，core 依赖 pi-ai 1.5.1，与已锁的 pi-coding-agent 同版；pi-ai 有 faux 假模型，仓库有 `tests/helpers/fake-openai-server.ts`；pi-mcp 有内存测试传输；`.env` 的百炼 key 已用真实请求验证；Ollama 小模型在。缺：主工作区的 Python 评测 venv（T24-9 新建）、x86 服务器（与 T2 基线同一次会话，见 `docs/plans/2026-11-29-T2-baseline-and-hard-probe.md`）。

另记：思考计费对照请求（作者批准，约 0.008 元）显示百炼默认丢弃回传的 `reasoning_content`、不计费（43 / 43 / 加 `preserve_thinking` 后 3441 token）。所以压缩中"不回传思考"在百炼 Qwen 上省不了钱，但仍要做（不依赖服务商行为）。

## 待作者决定（编号沿用 2026-11-29 的清单）

| # | 事项 | 建议 | 最晚在 |
|---|---|---|---|
| 20 | 执行方式与分支 | 每个小任务一个子 agent + 审查 + ponytail-review 后停下；分支 `step-24-core`（从 `step-pivot-018` 切出）。**已定**（作者 2026-11-29："第20项按你的建议，新会话开T24-1"） | T24-1 |
| 13 | Python 测试"不需要修改"与工具名冲突 | 新建 core 版评测配置，`eval/tests/test_run_task.py:29` 改 1 行指向它，产品代码不动 | T24-S |
| 14 | core 没有自动重试 | 在流式函数外包一层重试（429/5xx/连接错误，最多 3 次，指数退避）。**已定**（作者 2026-11-29："T24-2 的几项都按你的建议"） | T24-2 |
| 16 | 系统提示词 | 自写短提示词（原文见 T24-2），T28 报告列为差异。**已定**（作者 2026-11-29："T24-2 的几项都按你的建议"） | T24-2 |
| 24 | bash 的环境变量 | 继承父进程环境，但去掉名字匹配 `/KEY\|TOKEN\|SECRET\|PASSWORD\|CREDENTIAL/i` 的变量；不用白名单（SWE-bench 容器靠 PATH 与 conda 变量跑测试，白名单会把测试弄坏）。**已定**（作者 2026-11-29："T24-2 的几项都按你的建议"） | T24-2 |
| 25 | bash 默认超时 | 默认 300 秒、上限 1200 秒（pi 没有默认超时；120 秒会截断 django 等的测试）；登记为待验证的偏离。**已定**（作者 2026-11-29："T24-2 的几项都按你的建议"） | T24-2 |
| 12 | bash 截断后的全文输出 | 不保存，提示用 `head`/`grep` 重跑（存在仓库里会混进评测提取的 patch）。**已定**（作者 2026-11-29："T24-2 的几项都按你的建议"） | T24-2 |
| 6 | 运行结束时还有未送出的插话 | 报"未送达"，不自动 `continue()`。**已定**（作者 2026-11-29："按建议（#6 报告未送达不续跑；#7 空闲拒绝回 not_running；#8 用 "all"）"） | T24-3 |
| 7 | 空闲时收到插话 | 拒绝，回 `not_running`。**已定**（作者 2026-11-29："按建议（#6 报告未送达不续跑；#7 空闲拒绝回 not_running；#8 用 "all"）"）；补充："网页对 not_running 和 run_finished 都提示"作为新任务发送"，不当报错显示（T26 实现，现在记入账本）。" | T24-3 |
| 8 | 插话模式 | `"all"`。**已定**（作者 2026-11-29："按建议（#6 报告未送达不续跑；#7 空闲拒绝回 not_running；#8 用 "all"）"）；补充："一次送出多条时，每条作为独立用户消息、按发送顺序进入上下文，不拼接；加一个测试断言顺序与条数。" | T24-3 |
| 15 | spike 范围 | spike 只证明 core 行为；经协议的端到端在 T24-3 | 审本计划时 |
| 18 | 工具名 | `read` / `edit` / `write` / `bash` / `search`。**已定**（作者 2026-11-30："都按建议"） | 审本计划时 |
| 19 | MCP 适配是否保留（退路测试已由 020 删除） | 先保留，关卡 G 后按证据定；砍要改 T24 验收 6 | 关卡 G |
| 9 | edit 是否模糊匹配 | 不做，只精确匹配（13 次真实 edit 无一因空白/引号失败）。**已定**（作者 2026-11-30："都按建议"） | T24-4 |
| 10 | 路径边界 | 只接受 `ToolRoots` 内的路径（含 `/testbed/...` 这类绝对路径），解开符号链接后检查；不支持 `@`、`~`、`file://`。**已定**（作者 2026-11-30："都按建议"） | T24-4 |
| 11 | 硬链接 | 只警告不拒绝。**已定**（作者 2026-11-30："都按建议"） | T24-4 |
| 17 | 压缩参数 | 先暂定 65536 token / 保留最近 5 个工具结果，按关卡 G 的离线分析改 | T24-6 |

## Global Constraints

- pi-agent-core、pi-ai、pi-mcp 精确锁 `1.5.1`（与 pi-coding-agent 同版），不 fork、不改源码、不打补丁（S3，T24 验收 9）。
- engine-runner 的运行时依赖里不再有 `@earendil-works/pi-coding-agent`；它只留在根 `package.json` 的 devDependencies。
- 统一引擎接口只**增加** `steer` 消息、`not_running` 错误码与插话送达报告，`sessionDir` 改回 `not_implemented`（会话存储是 T25）；其余消息与语义不变（005 加注）。
- 先改契约再改代码：每个改接口的小任务第一步改 `contracts/`。
- 单元测试中的模型一律用 Fake（pi-ai faux 或 `fake-openai-server`），不调真实 API；真实调用只在 T24-9、T24-10，且先报价。
- 工具结果区分"完整 / 部分或截断 / 失败"并写明缺了什么（design 3.13）；所有工具只在 `ToolRoots` 内读写（bash 除外，见 #24、hostile-set.md 第 5 节：bash 的可见性只能靠容器）。
- 每处偏离 pi 默认行为的压缩设计（以及系统提示词、重试），实现前须已在关卡 G 的预测登记文件中有一行；没有的标"未验证"。工具不进预测登记（021 决定 3），细节按 T2 现有轨迹定。
- 提交信息格式 `类型(step24): 说明`；在 `step-24-core` 上本地提交；推送、合并须作者同意。
- 每次改动都跑：`pnpm typecheck && pnpm test`；涉及评测时加 `PYTHONPATH=eval eval/.venv/bin/python -m pytest eval/tests`。

## Review Focus

1. **插话在最后一次取出之后到达**（agent_end 监听器窗口、模型出错、abort、`finishTurn` 结束）：必须报"未送达"，下一个任务的 prompt 里不能出现它（T24-1 性质测试、T24-3 Step 1）。
2. **bash 超时或取消时子进程树没杀干净**（T24-2 Step 1 `kills the whole process group on timeout`）。
3. **经符号链接、`../`、硬链接读写仓库外的文件**：pi 在 33 个对抗样本中越界 31 个，我们的文件工具必须全部拒绝或警告（T24-4 Step 1）。
4. **搜索失败被报成"0 条结果"**：路径不存在、正则非法必须是 `failed`（T24-5 Step 1）。
5. **遮蔽后模型丢失进度**：遮蔽触发后请求中仍有已修改文件清单，占位符写明怎样重新读取（T24-6 Step 1）。

---

### T24-1：插话 spike（阻塞项）

**Files:**
- Create: `tests/integration/core-steer.test.ts`、`tests/integration/core-steer.property.test.ts`；`scripts/steer-spike.ts`（一次性页面，保留作证据）
- Modify: `packages/engine-runner/package.json`（加 `@earendil-works/pi-agent-core@1.5.1`、`@earendil-works/pi-ai@1.5.1`）、根 `package.json`（devDependency `fast-check`）；`docs/specs/tasks.md`（T1 状态改 `[~]`，T24 验收 3 要求开工即改）

- [x] **Step 1：写失败测试** `steer message reaches the model request right after the in-flight tool call`：fake-openai-server 脚本化 3 轮（工具 `slow` → 工具 `slow` → 文本）；`slow` 执行时等测试控制的 promise，其间 `agent.steer({role:"user", content:"STEER-1", timestamp})`，再放行。断言：第 1 个请求不含 `STEER-1`；第 2 个请求含它且位于第 1 个工具结果之后；第 1 轮工具确实执行了。
- [x] **Step 2：写性质测试**（设计见 steer-state-machine.md 第 4 节）：用 pi-ai faux 模型并记录每次请求的上下文与中止标志；生成器为每轮 0–3 个工具或纯文本、插话和 abort 落在 14 个钩子时刻之一、两种 `steeringMode`、并行或顺序执行工具、可选 `finishTurn` 返回 end。被测对象是 core 本身加一个测试内的记账函数（与 T24-3 的 runner 补充同逻辑）。断言 INV：每条插话要么恰好出现在之后某一次请求中一次，要么在收尾时被列为未送达；收尾后队列为空。`numRuns: 300`。
- [x] **Step 3：运行确认失败**：`pnpm vitest run tests/integration/core-steer*.test.ts` → FAIL（未装依赖）。
- [x] **Step 4：加依赖并让测试通过**（`new Agent({ streamFn: streamSimple, initialState: {...} })`，模型对象手写指向 fake server）。
- [x] **Step 5：运行确认通过** → PASS；性质测试若找到反例，把反例写成固定用例并报告。
- [x] **Step 6：spike 页面** `scripts/steer-spike.ts`：`node:http` 起 127.0.0.1，`GET /` 是一个输入框页面，`POST /steer` 调 `agent.steer()`；agent 用 fake server 与 10 秒的 `slow` 工具；终端打印每个请求的最后一条用户消息。手动跑一次，把命令与输出贴进实现说明。
- [x] **Step 7：判定**：通过 → 提交 `test(step24): 插话 spike 与性质测试`，停下；**不通过 → 停下报告，不做后面的小任务**。

**执行记录（2026-11-29）**：提交 d7d7c62（spike 与性质测试）、0afed49（补模型出错轮次与 14 个钩子覆盖断言、整理实现说明）。`pnpm typecheck && pnpm test` → 28 个文件、554 个测试通过；性质测试 `numRuns: 300`、seed 20261129，无反例；加入出错轮次后 P10 前提补"没有模型出错"（对照 `agent-loop.js:148-158` 核实，P1–P9 未改），分析文档已追加勘误。规格+质量审查、ponytail-review、修补复审均通过。偏差见 `docs/reviews/step24-core-engine.md`，偏差 1 作者已确认（"确认第1项，按你的建议做修"）。作者同意勾选（2026-11-29："可以追加勘误，勾掉 T24-1"）。

### T24-2：CoreEngine 替换 PiEngine，只接 bash（验收 2；"core + 仅 bash"参照组已由 021 取消）

**Files:**
- Create: `packages/engine-runner/src/core-agent.ts`、`core-engine.ts`、`system-prompt.ts`、`tools/{result.ts,roots.ts,bash.ts}`、`model-request-retry.ts`（#14 同意时）；`docs/specs/contracts/tools.md`；`tests/unit/tools-bash.test.ts`；`tests/fixtures/core-events/*.jsonl`（用 fake server 录制）
- Modify: `model-config.ts`（不再用 pi-coding-agent 的 `ModelRuntime`）、`pi-event-converter.ts`（改名 `core-event-converter.ts`）、`runner-server.ts`、`main.ts`、`index.ts`；`scripts/record-pi-fixtures.ts`；`scripts/build-eval-bundle.sh:87`（版本取自 pi-agent-core）；`scripts/check-pi-pinned.mjs`（检查四个包同为 1.5.1）
- Delete: `pi-session.ts`、`pi-engine.ts`、`intercept-extension.ts`、`restricted-resource-loader.ts` 及测它们的 `restricted-loader.test.ts`、`pi-session.test.ts`、`pi-request-capture.test.ts`（T1 第 7、8 条在 T24-3 用 core 重写）
- Test: 改写 `pi-event-converter.test.ts`、`pi-engine.test.ts`（→ `core-engine.test.ts`）、`pi-recording.test.ts`；`runner-server.test.ts`、`runner-process.test.ts`、`engine-client.test.ts` 只改工具名与 fixture 路径
- Modify contracts: `engine.md`（`sessionDir` → `not_implemented`；引擎名改 pi-agent-core）、`agent-events.md` §2.1（core 事件对应表，去掉 `agent_settled`、`auto_retry_*`）

**Interfaces:**
- Produces（后续小任务使用）:
  - `interface ToolRoots { read: string[]; write: string }`；`resolveInRoots(roots, path, mode: "read" | "write"): string`（T24-4 补全符号链接与硬链接检查，本任务只给 bash 用 `write` 作 cwd）
  - `ToolStatus = "complete" | "partial" | "failed"`；`toolResult(status, text, details?)`；失败用 `throw new ToolError(text)`（core 约定 "Throw on failure"）；`partial` 时文本首行 `[partial] <缺了什么>`
  - `createBashTool(roots: ToolRoots): AgentTool`，参数 `{ command: string; timeoutSec?: number }`，默认与上限按 #25；`bash -c`，`detached: true`，超时或中止时 `process.kill(-pid, "SIGKILL")`；环境变量按 #24；stdout+stderr 合并，超过 30000 字符保留末尾并在首行写 `[partial] output truncated: showing last 30000 of N chars; re-run with head/tail/grep to see the rest`；末行 `exit code: <n>`；非零退出按失败抛出（文本照样带输出）；`replay: "never"`
  - `TOOL_NAMES`：本任务为 `["bash"]`，T24-4/5 追加；`main.ts --tools` 只接受它
  - `loadModel(modelsPath, provider, id): { model: Model<Api>; apiKey: string }`——读同一份 pi 格式 models.json；`$` 开头的 apiKey 取环境变量，缺失时抛 `missing environment variable <NAME> for provider <p>`；找不到模型抛 `model not found: <p>/<id>`（与 T1 措辞一致）
  - `createCoreAgent(opts: { task; modelsPath; roots: ToolRoots; tools?: string[]; thinkingLevel?; decide; signal; extraTools?: AgentTool[]; compaction?: CompactionConfig }): Promise<{ agent: Agent; snapshot: RunSnapshot }>`
  - `class CoreEngine`：构造参数、`run(task)`、`cancel()`、`disposed` 与 `PiEngine` 相同；`steer` 在 T24-3 加
  - `buildSystemPrompt(roots: ToolRoots, contextFiles): string`

- [x] **Step 1：先改契约**（engine.md、agent-events.md，新建 tools.md 的 bash 一节：参数、上限、三态、风险"高"、`replay: never`、可见性只靠容器）。
- [x] **Step 2：写失败测试**：bash——`runs in the write root`、`nonzero exit is an error with output and exit code`、`truncates long output keeping the tail and says so`、`kills the whole process group on timeout`（`sleep 30 & echo $! > pid; wait`，timeoutSec 1，之后 `process.kill(pid, 0)` 抛 ESRCH）、`abort signal stops the command`、`secret-looking env vars are not inherited`（父进程设 `FAKE_API_KEY`，子进程 `env` 输出中没有）；引擎——原 `pi-engine.test.ts` 全部场景（自然结束→`run.settled`、模型错误→`run.failed` 带 `errorMessage`、中途取消→`run.cancelled` 且清理后才发、拦截 block 时工具不执行且模型收到原因、诊断文件打不开→首事件 `run.failed`），新增 `sessionDir present → not_implemented`、`snapshot.engine.name === "pi-agent-core"`；重试（#14 同意时）——`retries a 503 then succeeds`、`does not retry 401`。运行 `pnpm test` → 这些用例 FAIL。
- [x] **Step 3：实现**。要点（其余照搬 `PiEngine` 现有逻辑与注释里的理由）：
  - 拦截：`beforeToolCall: async ({toolCall, args}) => { const r = await decide({callId: toolCall.id, toolName: toolCall.name, input: args}, signal); return r.decision === "allow" ? undefined : { block: true, reason: r.reason } }`，钩子里不含规则（验收 2）。
  - 终止判定：core 没有 `agent_settled`，以 `await agent.prompt(task.prompt)` 返回为静止信号：已取消→`run.cancelled`；最后一条助手消息 `stopReason === "error"`→`run.failed{reason: errorMessage}`；否则 `run.settled`。清理顺序：`coordinator.cancelAll` → `abort` → `agent.abort()` → `agent.waitForIdle()` → recorder close → 删 scratch。
  - 采样参数：pi-ai 的 `Model.samplingParams` 能带 `top_p`（types.d.ts:677），但对照组靠模型代理补 `top_p`；为了两组口径一致，本任务**不**在模型配置里设，仍由代理补，T28 报告注明。
  - 系统提示词（#16，逐字）：
    ```
    You are a coding agent working in the repository at {roots.write}.
    Use the tools to inspect and change files; run commands with bash. Read before you edit.
    When the task is done, reply with a short summary of what you changed.
    ```
    多仓库时（019）追加一行 `Read-only repositories: {roots.read 中除 write 外的路径}`；之后每个上下文文件追加 `\n\n<context-file repo="{repo}" path="{path}" commit="{sourceCommit}">\n{content}\n</context-file>`；snapshot 的 `contextFiles` 由运行器从拼进提示词的列表算 sha256（不照抄启动参数，T1 第 11 条）。
- [x] **Step 4：运行确认通过**：`pnpm typecheck && pnpm test` 全绿；`grep -rn "pi-coding-agent" packages/` 无输出；`pnpm check:pi` 通过。
- [x] **Step 5：提交** `refactor(step24): engine-runner 改接 pi-agent-core，先只接 bash`。

**执行记录（2026-11-29）**：提交 cad1476（契约）、3125ef1（改接 core，只接 bash）；返修三轮：9d1ad0d、2c8572d（运行结束杀 bash 进程组、清理空断言与小修）→ 4c0ede0、8f34646、d34b4ee（进程组逐个结束并移到等待 agent 停下之前；ESRCH、EPERM 视为已结束；t1-real-run 以 `--tools bash` 启动）→ ccb389a（EPERM 测试）。`pnpm typecheck && pnpm test` → 27 个文件、530 个测试通过、6 个跳过（t1-real-run 中依赖 read/grep 的用例，标"等 T24-4/T24-5 加回 read/search 后恢复"，T24-5 验收要求归零）；`grep -rn "pi-coding-agent" packages/`（排除 node_modules）无输出；`pnpm check:pi` 通过。未运行：Python 评测测试（主工作区无 venv，改到 T24-S）、真实模型。规格+质量审查、ponytail-review、三轮修补复审均通过。偏差见 `docs/reviews/step24-core-engine.md`（第 18–20 行作者已确认）。作者同意勾选（2026-11-29："EPERM 维持现状，加个小测试，T24-2 同意"）。

### T24-3：插话经协议进入 runner；T1 第 7、8、10、11 条在 core 上的回归（验收 1、3）

**Files:**
- Modify: `contracts/engine.md`（1.1 加 `steer`；第 3 节加 `not_running`；插话送达报告）、`packages/engine-protocol/src/engine-messages.ts`、`agent-events.ts`、`runner-server.ts`、`core-engine.ts`、`packages/engine-client/src/engine-client.ts`（加 `steer(text)`）
- Modify（2026-11-29 修订）: `tests/integration/core-steer.property.test.ts`（三分类不变量）、`tests/unit/model-request-retry.test.ts`（不重试 400）、`tests/helpers/fake-openai-server.ts`（错误轮可延迟）
- Create: `tests/integration/core-steer-runner.test.ts`、`tests/integration/core-context-files.test.ts`、`tests/T1-regression.md`

**Interfaces:**
- 客户端消息 `{ type: "steer", requestId, text }`（`text` 非空）：运行中 → `agent.steer({role:"user", content:text, timestamp:Date.now()})`；空闲 → `error{code:"not_running"}`（#7）；结束后 → `error{code:"run_finished"}`。`steeringMode` 按 #8。
- **送达三分类（2026-11-29 修订，每条插话恰好属于其一）**：已送达＝出现在请求中且得到回应；未送达-`queued`＝从未进入请求；未送达-`no_response`＝进入请求但无回应。契约、记账实现与 T24-1 性质测试（`core-steer.property.test.ts`）的不变量都按此修改。取消时同样发 `steer.undelivered`，作为契约 engine.md 2.3"清理中不发进度事件"的第二个例外，在终止事件之前发出；两类都有时先 queued 后 no_response。结束后的 steer 回 `run_finished`，不额外关闭连接。（作者 2026-11-29："都按建议：问题 1 选 A 并加 A3；问题 2 发（作为契约 2.3 的第二个例外，在终止事件之前发出）。两个默认做法同意。补充：1. 送达定义统一为三类，每条插话恰好属于其一：已送达（出现在请求中且得到回应）、未送达-queued（从未进入请求）、未送达-no_response（进入请求但无回应）。契约、记账实现与 T24-1 性质测试的不变量都按此修改。2. 同时发 queued 和 no_response 两条事件时，断言两者文本列表无交集，且并集等于全部未送达的插话。3. 重试测试增加"不重试 400"，确保 A1 的前提成立。"）
- 送达记账（steer-state-machine.md 3.3，约 15 行）：runner 自己维护 running 标志（不用 `isStreaming`）；订阅 `message_end`，按对象引用认出 steer 消息，之后某条助手回复正常结束即记为已送达；`await prompt()` 返回时把仍在队列的记"未送达"、已写入记录但未获回应的单列一类，然后 `clearSteeringQueue()`；终止事件之前发一条进度事件 `steer.undelivered{texts: string[], reason: "queued" | "no_response"}`（#6：不自动 `continue()`）。
- `EngineClient.steer(text: string): void`。

- [x] **Step 1：写失败测试**：schema（`steer` 合法 / 空 text 非法；`steer.undelivered` 形状）；`core-steer-runner.test.ts`（真实 runner 子进程 + fake server，经 `EngineClient`）：工具执行中插话 → 下一个请求含它；同一工具执行期间连发多条（如 3 条）→ 下一个请求里是同样条数的独立用户消息、顺序与发送顺序一致、不拼接（#8 作者补充）；idle 时插话 → `not_running`；~~在最后一轮模型回复期间插话（fake server 延迟第 2 轮响应）→ 终止前收到 `steer.undelivered` 且不出现在任何请求中~~（2026-11-29 修订：与 steer-state-machine.md 第 2 节 Streaming 行及探针 B 矛盾——纯文本最后一轮期间插话，core 会多跑一轮并送达）；A1：fake server 延迟第 2 轮后返回不可重试的 400 → `run.failed` 之前收到 `steer.undelivered{reason:"queued"}`，且插话不在任何请求中；A2：最后一轮文本回复期间插话 → core 多跑一轮，第 3 个请求里恰好有它一次，没有 `steer.undelivered`；A3：第 2 轮挂起时插话后取消 → `run.cancelled` 之前收到 `steer.undelivered{reason:"queued"}`；同时出现 queued 与 no_response 两条事件的用例中，断言两者 `texts` 无交集、并集等于全部未送达插话；重试：`model-request-retry.test.ts` 增加 `does not retry 400`（A1 的前提）；`core-context-files.test.ts`（`tests/fixtures/hostile-repo`：请求体系统提示词只含 `contextFiles` 的内容、不含仓库里的 `AGENTS.md`；`.pi/extensions/` 的标记文件没有生成；snapshot 哈希与传入内容一致、被篡改的分支 `AGENTS.md` 不出现）。
- [x] **Step 2：运行确认失败** → FAIL。
- [x] **Step 3：先改契约，再实现**。
- [x] **Step 4：写 `tests/T1-regression.md`**：逐条列 T1 第 1–11 条 → 对应测试文件与用例名；第 3、4 条（真实模型）标"人工，T24-10"；第 9 条（MCP）指向 T24-7。
- [x] **Step 5：运行确认通过**：`pnpm typecheck && pnpm test` → PASS。
- [x] **Step 6：提交** `feat(step24): steer 消息、送达记账与 T1 回归用例`。

**执行记录（2026-11-30）**：提交 81c7be6（契约：steer、not_running、送达三分类、steer.undelivered）、5869d69（实现与测试）；返修一轮 68929c7、3253bd0（偏差确认、A1/A2 改确定性屏障、记账合并为一张表、run.started 前开始接受插话等）。`pnpm typecheck && pnpm test` → 29 个文件、541 个测试通过、6 个跳过（t1-real-run 中等 T24-4/T24-5 的用例）；`pnpm check:pi` 通过；core-steer-runner 连跑 5 次通过。性质测试按送达三分类改写不变量（numRuns 300、seed 20261129 不变）。未运行：Python 评测测试、真实模型。规格+质量审查、ponytail-review、修补复审均通过。偏差见 `docs/reviews/step24-core-engine.md` T24-3 节（第 4–7、9、10 行作者已确认，见第 11 行）。作者同意勾选（2026-11-30："T24-3 同意，勾掉，开 T24-4"）。

### T24-4：文件工具 read / edit / write（验收 4 的文件部分）

**Files:**
- Create: `packages/engine-runner/src/tools/{read.ts,edit.ts,write.ts}`；`tests/unit/tools-file.test.ts`、`tests/integration/tools-hostile.test.ts`、`tests/integration/tools-diff.test.ts`
- Modify: `tools/roots.ts`（补全检查）、`contracts/tools.md`、`TOOL_NAMES`

**Interfaces:**
- `createReadTool(roots)`，参数 `{ path; offset?: number /*1 起*/; limit?: number }`；`createEditTool(roots)`，参数 `{ path; oldText; newText }`；`createWriteTool(roots)`，参数 `{ path; content }`。read `replay: "safe"`，edit/write `"never"`。参数 schema 写成普通 JSON Schema（pi-ai `Tool.parameters` 就是 JSON Schema，types.d.ts:542）。
- `resolveInRoots`：相对路径按 `roots.write` 解析；解开符号链接（含中间目录）后必须落在某个 `roots.read`（读）或 `roots.write`（写）内；不展开 `@`、`~`、`file://`（#10）；`nlink > 1` 的文件在结果首行警告（#11）。

- [x] **Step 1：写失败测试**：
  - read：`returns numbered lines`（`     3\t<内容>`）；`offset and limit select a range`；`reports partial when file exceeds limit`（默认 2000 行或 50KB 先到为准，与 pi 相同；首行 `[partial] showing lines 1-2000 of N; continue with offset=2001`；N 按实际行数，不复制 pi 对末尾换行多算一行的偏差）；`truncates lines longer than 2000 chars and says so`；`throws on missing file / directory / binary file`
  - edit（#9 只精确匹配）：`replaces a unique match`；`zero matches leaves file unchanged and says 0 matches`；`two matches leaves file byte-identical and says 2 matches`；`empty oldText is rejected`
  - write：`creates file and parent dirs, says created`；`overwriting says overwrote existing file (<旧字节数> bytes)`；`writing into a read-only root is rejected`（019）
  - 对抗样本：按 `scripts/t24-analysis/build-hostile.sh` 在临时目录构造，对 `tests/fixtures/tool-diff/hostile-inputs.jsonl` 的每一条断言 hostile-set.md 第 3 节的"应有结果"（拒绝并说明原因，或硬链接警告）
  - 少量行为对照（021 决定 3，只留对抗样本之外的少数几条）：从 `tests/fixtures/tool-diff/diff-inputs.jsonl` 选 read 截断、edit 零次/多次匹配、write 覆盖各 1–2 条，与 `pi-reference.jsonl` 比较；差异记入测试文件的 `EXPECTED_DIFFS`（"有意不同 → # 决定"）
  - 工具细节（read 默认行数与截断方式、search 单行长度）按 T2 现有轨迹定（021 决定 3），不为此跑评测；开工时用 T2 轨迹核对一次现值（2000 行 / 50KB、500 字符，沿用 pi）
- [x] **Step 2：运行确认失败** → FAIL。
- [x] **Step 3：先改契约，再实现**。
- [x] **Step 4：运行确认通过** → PASS；`pnpm typecheck && pnpm test`。
- ~~Step 5：变异测试~~（021 决定 3 删除）
- [x] **Step 6：提交** `feat(step24): read/edit/write 工具、路径边界与对抗样本测试`。

**执行记录（2026-11-30）**：提交 43a7d9b、21ca9aa（契约）、4516c47（实现与测试）、e00f11b（实现说明）；返修两轮：7bea505、6fc05a3、f35c576（拒绝 `~` 与 `file:`、`@` 按普通相对路径；`[partial]` 恒在首行；`.fp-<8位十六进制>` 临时文件 wx 创建、撞名重试、只删自己的；64MB 上限；系统错误改契约文本；测试精简）→ 555d83a、a23201c（撞名重试测试）。`pnpm typecheck && pnpm test` → 33 个文件、591 个测试通过、6 个跳过（t1-real-run 中等 T24-5 的用例）；`pnpm check:pi` 通过；`grep -rn "pi-coding-agent" packages/`（排除 node_modules）无输出；tools-hostile 连跑 5 次通过；去掉 O_NOFOLLOW 的变异检查能抓到泄漏。未运行：Python 评测测试、真实模型。规格+质量审查、ponytail-review、两轮修补复审均通过。偏差见 `docs/reviews/step24-core-engine.md` T24-4 节（作者已确认）。edit 参数格式维持 `{path, oldText, newText}`，出错率在 T24-S 统计。作者同意勾选（2026-11-30："T24-4 同意，勾掉，开 T24-5"）。

### T24-5：`Retriever` 与 search 工具（验收 4 的搜索部分）

**Files:**
- Create: `packages/engine-runner/src/{retriever.ts,tools/search.ts}`、`tests/unit/tools-search.test.ts`；`docs/specs/contracts/retrieval.md`（design 3.13 要求）
- Modify: `contracts/tools.md`、`tests/integration/tools-diff.test.ts`（加 search 条目）、`TOOL_NAMES`

**Interfaces:**
- `interface Hit { path: string; line: number; text: string }`；`interface SearchQuery { pattern: string; path?: string; ignoreCase?: boolean; maxHits?: number }`；`interface SearchResult { status: ToolStatus; hits: Hit[]; missing?: string }`；`interface Retriever { search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult> }`
- `createGrepRetriever(roots): Retriever`——`grep -rnI -E [-i] --exclude-dir=.git -- <pattern> <path>`，只用 BSD/GNU 都支持的选项；`maxHits` 默认 100、单行截到 500 字符（与 pi 相同）；退出码 0 有结果、1 无结果（complete）、≥2 失败（failed，带 stderr）；`path` 经 `resolveInRoots(…, "read")`
- `createSearchTool(retriever): AgentTool`，`replay: "safe"`

- [x] **Step 1：写失败测试**：`finds hits with path and line`；`no match is complete with zero hits`；`more than maxHits is partial and says more results exist`；`invalid regex is failed with grep's message`；`missing path is failed`；`does not search .git`；`path outside roots is rejected`；少量行为对照（pi 用 rg 且带 `--hidden`，我们用 grep：选 1–2 条，差异进 `EXPECTED_DIFFS`）。
- [x] **Step 2：运行确认失败** → FAIL。
- [x] **Step 3：先改契约，再实现**。
- [x] **Step 4：运行确认通过** → PASS；`scripts/t1-real-run.ts` 恢复 read/search 后，`tests/integration/t1-real-run.test.ts` 跳过数为 0（作者 2026-11-29："T24-5 验收增加一条：t1-real-run 跳过数为 0。"；T24-2 时 6 个依赖 read/grep 的测试暂时跳过）。
- [x] **Step 5：提交** `feat(step24): Retriever 接口与 grep 搜索`。

**执行记录（2026-11-30）**：提交 0507462（契约 retrieval.md 与 search 工具）、1c86d7c（实现与测试）、e8edcbd（实现说明）；返修三轮：62e7436、02ee461、7f42d65（默认排除 node_modules、.venv、venv、__pycache__、.tox、dist、build、.mypy_cache，path 指向时照常搜；`-D skip`；50KB 与 300 秒上限；读取时截断长行；根外命中按条计数并标 partial；硬链接警告合成一行）→ 63b4010、d289ea1（决策 022：暂停本地小模型，含 T1 的 Ollama 路径）、f3836e3、b965315、3092127、60e8140（T1 真实运行经 `model-proxy.mjs` 注入对照组采样参数 1.0 / 0.95，删 Ollama 条目，清理 pi 时代采样检查，硬链接警告单复数）→ 7c83ecc、cd3254e（代理启动失败或 15 秒超时时结束代理进程；runner 环境去掉密钥变量）。`pnpm typecheck && pnpm test` → 34 个文件、626 个测试通过、0 个跳过；`pnpm vitest run tests/integration/t1-real-run.test.ts` → 13 个通过、**跳过 0**（验收）；`pnpm check:pi` 通过；跑完无残留代理进程。全量连跑 41 次：第 1 次 1 个失败（输出未保存，不知是哪个），其余 40 次（含 15 次满载）全部通过，处理见 T24-5b。`PYTHONPATH=eval eval/.venv/bin/python -m pytest eval/tests`（本次新建 eval/.venv）→ 245 通过、12 失败，12 个全是 runner 拒绝 `eval/configs/qwen3.6.yaml` 里 pi 时代的工具名 grep/find/ls，即 #13，T24-S 第 1 步处理。未运行：真实模型。规格+质量审查、ponytail-review、三轮修补复审均通过；复审余下 3 个小问题作者同意不修（代理 spawn 同步抛错留空临时目录、子进程无 error 监听、写临时配置失败路径无单独测试）。偏差见 `docs/reviews/step24-core-engine.md` T24-5 节（作者已确认，见第 9–22 行）。作者同意勾选（2026-11-30："T24-5 同意勾掉。"）。

### T24-5b：偶发失败留证据、墙钟断言加固（2026-11-30 新增）

全量测试连跑 41 次（含 15 次满载）只有第 1 次失败 1 个，输出没保存，定位不了；不再加压盲跑。

**Files:**
- Modify: `vitest.config.ts`（全量测试时同时输出 JSON 到 git 忽略的目录，如 `test-results/vitest-<时间戳>.json`；终端输出不变）、`.gitignore`
- Modify: 下表中比例 > 0.5、能改的测试文件

**墙钟断言余量**（数据：2026-11-30 的 30 次全量 JSON，15 次空闲、15 次满载；共 26 处上限断言，另有 3 处下限断言（`runner-process:388`、`core-engine:546`、`t1-real-run:406`），负载只会让耗时变长，不会让下限断言失败，不列）。JSON 只有整个测试的耗时，所以"观测最大耗时"是**上限**（含计时开始前的准备），比例 > 1 不代表断言曾失败。

| 比例 | 位置 | 时限 ms | 测试最大耗时 ms（空闲 / 满载） |
|---|---|---|---|
| 5.42 | `runner-process.test.ts:406` | 2000 | 10776 / 10847 |
| 1.83 | `runner-process.test.ts:231` | 工具开始 + 2000 | 3235 / 3665 |
| 1.61 | `core-engine.test.ts:425` | 1000 | 1606 / 1607 |
| 1.47 | `runner-process.test.ts:230` | 2500 | 3235 / 3665 |
| 1.35 | `t1-real-run.test.ts:407` | 3000 | 4041 / 4057 |
| 0.98 | `runner-process.test.ts:473` | 11000 | 10312 / 10817 |
| 0.75 | `runner-server.test.ts:342` | 8000 | 6024 / 6021 |
| 0.72 | `core-engine.test.ts:565` | 7000 | 5063 / 5059 |
| 0.72 | `core-engine.test.ts:547` | 7000 | 5009 / 5008 |
| 0.59 | `fake-openai-server.test.ts:176` | 1000 | 561 / 589 |
| ≤ 0.48 | 其余 16 处（`runner-process` 263/200/292/165/153/143/580，`tools-bash` 45/57/86，`runner-server:300`，`model-request-retry` 71/89，`core-engine` 368/389/408） | — | — |

- [ ] **Step 1**：`vitest.config.ts` 加 JSON 输出；跑一次全量，确认终端照常、JSON 文件生成且不进 git。
- [ ] **Step 2**：比例 > 0.5 的 10 处逐个处理：先量出被计时那一段的真实耗时（临时打点，不提交），给出真实余量；能改为相对比较（与被测代码自己的时限常量比，或与同一测试里的另一时间点比）或 fake timers 的就改；不能改的写明原因与真实余量。不放宽断言要证明的性质（例如"取消后立即结束"仍要能区分"立即"与"等满 5 秒打开时限"）。
- [ ] **Step 3**：`pnpm typecheck && pnpm test` 通过；改过的测试文件各连跑 10 次通过。
- [ ] **Step 4**：报告：每处的真实余量、改了没有、怎么改、不改的理由；提交 `test(step24): 全量测试保存 JSON、墙钟断言加固`。

### T24-S：服务器会话——"core + 全套工具、不压缩"跑难题探针、基线与噪声底（021 决定 1、2，修订 020 决定 3）

承接 `docs/plans/2026-11-29-T2-baseline-and-hard-probe.md` 的 Task 3，引擎统一为 T24-5 完成后的"core + 全套工具（bash、read、edit、write、search）、不压缩"。探针按"第 4 种做法"（"'不改文件'不靠提示词，而是由运行环境保证；判分也只看回答，不看补丁"），工具由 021 改为 bash、read、search，不给 edit、write。

**Files:**
- Create: `eval/configs/qwen3.6-core-tools.yaml`（基线与噪声底：从 `qwen3.6.yaml` 复制，`tools: [bash, read, edit, write, search]`，不压缩，模型、温度、题目列表、轮数上限不变）、`eval/configs/qwen3.6-core-localize.yaml`（探针：`tools: [bash, read, search]`、`max_tool_calls: 20`、`grade: false`、`prompt_file: ../prompts/localize-v1.txt`）
- Modify: `eval/forgepilot_eval/config.py`（新增可选字段 `grade`，默认 `true`）、`eval/forgepilot_eval/__main__.py:run_one`（`grade: false` 时照常提取补丁，但不判分）；`scripts/score_localization.py`（提示词 `eval/prompts/localize-v1.txt` 不改："Do NOT modify any files" 在仅 bash 时照样适用，违背它的记为 `modified`）；可选 `eval/forgepilot_eval/sandbox.py`（只读挂载）
- Modify（#13）: `eval/tests/test_run_task.py:29`
- Test: `eval/tests/test_config.py`（或现有配置测试文件）、`eval/tests/test_score_localization.py`、`eval/tests/test_run_task.py`

**Interfaces（作者 2026-11-29 定的 5 条）:**
1. **关掉判分，只看回答**：`grade: false` 时，`run_one` 提取补丁（用作第 3 条的指标）但不调用 `grade()`。打分脚本只解析 agent 最后一条回复里的固定格式 JSON `{"files": [...], "functions": [...]}`，与 gold patch 对比。每题的回答状态分三种，分别统计：`valid`（`files`、`functions` 都是字符串列表）；`invalid_format`（"无有效回答"：有回复但找不到这段 JSON，或字段类型不对，例如 `functions` 写成字符串——不再像 T2 计划返修 1 那样把字符串当一个名字容错）；`no_answer`（被 20 次上限截断、超时、运行出错或没有回复）。后两种都不算"定位错误"。
2. **容器用完即扔**，改动不会带进下一题（现有做法）。可选：仓库只读挂载，并设 `PYTHONDONTWRITEBYTECODE=1`、pytest 加 `-p no:cacheprovider`；开工时核实——截断历史（`truncate_history`）要在 agent 开始前写 `.git`，只读挂载可能与它冲突，有问题就不挂，以第 1 条兜底。
3. **"有没有改文件"记成指标**：每题记录运行结束时 `git diff` 是否为空（即提取到的补丁是否为空），字段 `modified`；非空表示"违背只定位指令"，进入关卡 G 的失败分类。
4. **上限与刹车不变**：20 次调用上限与单题 2 元刹车照旧；bash 输出更长、agent 可能跑测试，按 Mac 冒烟的实测单价重新报价。
5. **同一次服务器会话**：探针、基线、噪声底都用"core + 全套工具、不压缩"（探针只给 bash、read、search），在同一次会话里跑。

- [ ] **Step 0（2026-11-30 提前，#13）**：新建 `eval/configs/qwen3.6-core-tools.yaml`（见 Files）；`eval/tests/test_run_task.py:29` 改 1 行指向它；`PYTHONPATH=eval eval/.venv/bin/python -m pytest eval/tests` 全绿（现为 245 通过、12 失败，12 个都是 runner 拒绝 pi 时代工具名 grep/find/ls）后才做后面各步。同时核对（只读，不改代码；有缺口停下报告）：评测记录能否区分基础设施错误（超时、取消未生效、进程未清理）与 agent 未解题；每次运行的事件日志是否带时间戳并保存（作者 2026-11-30："服务器上跑的是评测，不跑 vitest。服务器上的证据靠评测运行本身"）。
  另：在 Linux Docker 容器里重跑"子进程刚启动即杀整个组 ×500"的探针（T24-5b 返修 2 在 macOS 上 500 次 0 次 ESRCH，Linux 只按 libuv 机制推断），补上 Linux 实测（作者 2026-11-30："T24-S 第 0 步时，在 Linux Docker 容器里重跑'子进程刚启动即杀整个组 ×500'的测试，补上 Linux 实测。"）。
- [ ] **Step 1：写失败测试**：`grade: false` 时 `run_one` 不调用 `grade` 但写出 `patch.diff`（`test_run_task.py`，用现有的假评分替身）；配置缺省 `grade` 时为 `true`（旧配置照常判分）；打分：`test_answer_status_valid_invalid_none`（合法 JSON → `valid`；有回复但无 JSON、`functions` 为字符串 → `invalid_format`；`tool_budget` 截断 → `no_answer`）；`test_modified_flag_from_patch`（`patch.diff` 非空 → `modified: true`，且不影响 `valid` 回答的打分）；汇总行分别列出 valid / invalid_format / no_answer / modified 的题数。
- [ ] **Step 2：运行确认失败** → FAIL。
- [ ] **Step 3：实现**；`score_run` 改为在 `failure_type ∈ {none, empty_patch}`（正常结束）时解析回答，其余记 `no_answer`。
- [ ] **Step 4：运行确认通过**；主工作区建 venv；重建运行包；`pnpm typecheck && pnpm test` 与 `pytest eval/tests` 全部通过。
- [ ] **Step 5：Mac 冒烟**（smoke-v1，两份新配置各一次）：核实探针不判分、`modified` 正确、回答状态正确；记实测单价；报全部计划评测的累计预估、占总预算百分比与本次服务器会话报价，**停下等作者同意**。
- [ ] **Step 6**（作者同意后）：作者开香港实例、输入 Docker Hub token；按 T2 计划 Task 3 的顺序跑：难题预检 → 探针 → dev-v1 基线 → 噪声底；刹车规则同 T2 计划。
- [ ] **Step 7**：拉回结果，记录实际花费、更新累计；作者释放实例。另从 dev-v1 基线轨迹统计 edit 在 `{path, oldText, newText}` 格式下的出错率（按 0 处匹配 / 多处匹配 / 其他失败分列）（作者 2026-11-30："维持现状；T2 里模型用 edits:[...] 是因为 pi 的工具定义如此，不作为改格式的依据。T24-S 统计我们格式下 edit 的出错率。"）。

### 关卡 G：失败分类与预测登记（不写代码；等 T24-S 的数据）

**输入（原始材料，不用汇总结论）**：T24-S 产出的难题探针、dev-v1 基线与噪声底运行目录中的 `raw.jsonl` 与 `events.jsonl`；SWE-bench 题目原件（问题描述、gold patch、FAIL_TO_PASS）；百炼返回的原始 usage。

- [ ] **Step 1：失败分类**：逐条读失败轨迹做开放式编码，再归类；输出"类型 → 计数 → 2 条代表轨迹的路径"，写进 `docs/plans/2026-11-29-T24-analysis/failure-taxonomy.md`。用 jq 或 DuckDB 直接查 JSONL。
- [ ] **Step 2：改动映射**：T24-6、T24-7 的每项改动（压缩、系统提示词、重试、MCP）对应到它要解决的失败类型（工具不进映射，021 决定 3）；对应不上的标"候选删除"并写理由，交作者定（#19）。
- [ ] **Step 3：离线压缩分析**（不花钱）：按"不含思考字符"重算 α，再用 `scripts/context-replay.py` 在基线轨迹上算遮蔽后悔率（threshold × keepK 网格、帕累托前沿，抽 20 条人工核对），据此给出 #17 的参数。**工具输出预算**（021 决定 6）：按工具类型统计工具输出占上下文的比例与超长单次输出的分布，判断调小工具输出上限是否比遮蔽更省。
- [ ] **Step 4：预测登记**：每项保留的改动写一行——假设、预期变化的指标与方向、预期幅度、什么结果算假设被否定——存为 `docs/plans/2026-11-29-T24-predictions.md`，**单独提交**并在实现说明中记下 commit hash；之后不改，T28 报告引用这个 hash。
- [ ] **Step 5：停下等作者审**，作者同意后才开始 T24-6。

### T24-6：上下文压缩（验收 5）

**Files:**
- Create: `packages/engine-runner/src/compaction.ts`、`tests/unit/compaction.test.ts`
- Modify: `core-agent.ts`、`main.ts`（`--mask-threshold-tokens`、`--keep-recent-tool-results`）、`contracts/engine.md`（runner 参数）、`design.md` 3.15.11（追加一行"任务进度字段见 T24 计划"）

**Interfaces:**
- `interface CompactionConfig { maskThresholdTokens: number; keepRecentToolResults: number }`，默认值按 #17
- `convertWithCompaction(messages: AgentMessage[], cfg): Message[]` 作为 `convertToLlm`，只改返回值，不改 `agent.state.messages`；只遮蔽 `toolResult`，不删除上一次请求之后新追加的消息（插话安全，steer-state-machine.md 第 3.3 节约束）
- 估算：`Math.ceil(总字符数 / 3)`（`// shortcut: 字符估算；关卡 G 用不含思考字符重算 α 后替换常数，要精确时改用上次请求的 usage.input`）
- 任务进度：已修改的文件（来自成功的 edit/write，去重、按首次出现排序）、修复循环轮次（T27 填，T24 恒为 `none`）

- [ ] **Step 1：写失败测试**（Fake 模型，经 fake server 断言实际请求体）：`drops thinking from all previous assistant messages`；`below threshold leaves tool results untouched`（请求体与不压缩时逐字相同）；`above threshold masks all but the latest K tool results`，占位符逐字 `[earlier output of {toolName} call {callId} was removed to save context; call {toolName} again with the same arguments to see it]`；`session messages keep the original tool output`；`task progress survives masking`（触发后请求末尾多一条用户消息 `<task-progress>\nfiles modified: a.py, b.py\nrepair round: none\n</task-progress>`，未触发时没有）；`threshold comes from config`；`steer message added after the last request is never masked`。
- [ ] **Step 2：运行确认失败** → FAIL。
- [ ] **Step 3：实现**。
- [ ] **Step 4：运行确认通过** → PASS。
- [ ] **Step 5：提交** `feat(step24): 上下文压缩——去思考、遮蔽旧工具输出、保留任务进度`。

### T24-7：pi-mcp 适配（验收 6；#19 决定保留时）

**Files:** Create `packages/engine-runner/src/mcp-tools.ts`、`tests/integration/mcp-tools.test.ts`；Modify `packages/engine-runner/package.json`（`@earendil-works/pi-mcp@1.5.1`）、`contracts/tools.md`

**Interfaces:** `createMcpTools(client: McpClient, server: string): Promise<AgentTool[]>`——名字用 `createMcpToolName`，schema 用 `normalizeMcpInputSchema`，结果用 `limitMcpContent` + `toLlmContent`，`isError` 结果按失败抛出，`replay: "never"`；只经 `createCoreAgent` 的 `extraTools` 注入，不加命令行配置。

- [ ] **Step 1：写失败测试**：`createInMemoryTransportPair()` 一端接 `McpClient`，另一端是最小 JSON-RPC 应答（`initialize`、`tools/list` 返回 `echo`、`tools/call` 回显）：`mcp tool is listed in the request tools`、`mcp tool is called and its result reaches the model`、`mcp tool passes through beforeToolCall`（decide 返回 block 时服务端没收到 `tools/call`）。
- [ ] **Step 2–4**：确认失败 → 实现 → 确认通过。
- [ ] **Step 5：提交** `feat(step24): pi-mcp 工具适配`。

### ~~T24-8：退路可行性~~（2026-11-29 由 020 第 6 条删除，作者确认）

### T24-9：core 版评测配置与冒烟（验收 2 的 Python 部分、验收 8、9）

**Files:**
- Create: `eval/configs/qwen3.6-core.yaml`（全部工具与压缩参数；模型、温度、题目列表、轮数上限与 `qwen3.6-core-tools.yaml` 相同）

- [ ] **Step 1**：主工作区建 venv（`python3.13 -m venv eval/.venv && eval/.venv/bin/pip install -r eval/requirements.txt`）；重建运行包。
- [ ] **Step 2：机器验收**：`pnpm typecheck && pnpm test` 与 `PYTHONPATH=eval eval/.venv/bin/python -m pytest eval/tests` 全部通过（`git diff --stat eval/forgepilot_eval` 为空）；`pnpm check:pi` 通过（验收 9）。
- [ ] **Step 3：报价并停下等作者**：全部计划评测的累计预估、占总预算（不到 100 美元）的百分比，以及 x86 服务器租用费。
- [ ] **Step 4**（作者同意后）：Mac 与 x86 上 smoke-v1 各跑一次冒烟；记录实际花费、更新累计；结果写进实现说明。
- [ ] **Step 5：提交** `feat(step24): core 版评测配置与冒烟记录`。

### T24-10：收尾（验收 3 人工部分；workflow 3.4）

- [ ] **Step 1**：按 `tests/T1-regression.md` 跑 T1 第 3、4 条的人工核对（Qwen API 5 题，先报价，约几分钱；~~+ Ollama 小模型~~ 2026-11-30 由 022 删去），结果写进实现说明。
- [ ] **Step 2**：写 `docs/reviews/step24-core-engine.md`（模版 `docs/templates/review.md`）：spike 结论、性质测试结果、行为对照、对抗样本结果、偏差表（每个 # 决定引作者原话）、验收 1–9 核对、冒烟花费、预测登记的 commit hash。
- [ ] **Step 3**：T1 与 T24 按 workflow 3.4 收尾关卡（含讲解自测），作者同意后才标 `[x]`。
