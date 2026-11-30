# 契约：引擎消息与生命周期（engine）

> 职责：调用方与 runner 之间 JSON over WebSocket 的全部消息、任务生命周期、错误与超时语义。不写内部实现。

- **提供方**：`packages/engine-protocol`（schema 与解析器）；runner 服务（T1-9A）实现服务端语义
- **调用方**：TS 客户端（T1-9B）；Python 客户端（T2）；策略直连（T3）；恢复（T5）
- **相关设计**：design.md 引擎层；事件类型见 `agent-events.md`（本文不重复）

## 1. 接口

每条消息是一个 JSON 文本帧，含与消息同名的 `type` 判别字段。所有 string 字段除特别说明外必须非空（纯空白也算空）；例外：`ContextFile.content` 可为空串（空文件存在）。**未知字段被忽略**：不报错，也不出现在解析结果中。标为 `input` 的字段键必须存在，值可为任意 JSON（含 `null`）。事件的 `at` 是以 `Z` 结尾的 UTC ISO 时间（`z.string().datetime()`）。校验实现为 `packages/engine-protocol/src/engine-messages.ts`；`parseClientMessage(raw)` / `parseRunnerMessage(raw)` 返回 `{ok:true, message}` 或 `{ok:false, error}`，**不抛异常**（非法 JSON 也返回 `ok:false`）。一个方向的消息会被另一方向的解析器拒绝。

### 1.1 caller → runner（`ClientMessage`）

| type | 字段 | 说明 |
|---|---|---|
| `start_task` | `requestId, sessionId, prompt: string`；`model: {provider, id}`；`contextFiles: ContextFile[]`（必传，可为空）；`interceptMode: "callback" \| "policy"`；`resume?: {sessionFileRef}`；`sessionDir?: string`（T24-2 起返回 `not_implemented`，见 2.1） | 启动任务 |
| `intercept_decision` | `requestId, callId` + `Decision` | 回答 `intercept_request` |
| `confirm_response` | `requestId, confirmId` + `Confirmation` | 回答 `confirm_request` |
| `cancel` | `requestId` | 取消任务 |
| `steer` | `requestId, text: string` | 插话：运行中把一条用户消息交给引擎，在下一次模型请求前进入上下文，见 2.5（T24-3） |

### 1.2 runner → caller（`RunnerMessage`）

| type | 字段 | 说明 |
|---|---|---|
| `accepted` | `requestId, sessionId` | 仅用于启动确认；`requestId` 回显 `start_task` 的 |
| `event` | `event: SequencedEvent` | 事件，见 `agent-events.md`；`sessionId` 非空，`seq` 正整数，`at` 为 UTC ISO 时间，以 Z 结尾 |
| `intercept_request` | `ToolRequest`（无 `requestId`） | 仅 `interceptMode: "callback"`，同一时刻最多一个在等待 |
| `confirm_request` | `ConfirmRequest`（无 `requestId`） | 决定为 `confirm` 后发出 |
| `error` | `requestId?: string; code; message` | 协议错误，见第 3 节；`requestId` 回显出错的那条客户端消息的，无法解析时可缺 |

### 1.3 辅助类型（无消息 `type`）

| 类型 | 字段与规则 |
|---|---|
| `ContextFile` | `repo, path, content, sourceCommit`。`repo` 是稳定 id，不含 `/`；`path` 必须是规范相对路径：不以 `/` 开头、无反斜杠、无 NUL、无盘符前缀（`C:`），且没有 `""`、`.`、`..` 段（即拒绝 `./a`、`a//b`、`a/`、`a/../b`）。路径不做 URL 解码，`%2e%2e` 按字面处理。同一 `(repo, path)` 不得重复；不同 repo 下同名 path 合法（多仓库同名文件） |
| `ToolRequest` | `callId, toolName: string; input: unknown` |
| `Decision` | `{decision:"allow"}` 或 `{decision:"block"\|"confirm", reason}`，`reason` 非空 |
| `ConfirmRequest` | `confirmId, callId, toolName, reason: string; input: unknown` |
| `Confirmation` | `approved: boolean; by: string; reason?: string`。`by` 必填；`approved:false` 时 `reason` 必填且非空 |

`InterceptDecision`、`ConfirmResponse` 是对应完整消息类型；`ToolRequest`、`ConfirmRequest` 是去掉消息 `type` 后的载荷。

### 1.4 requestId 与配对规则

- `requestId` 只存在于 caller → runner 的消息（`start_task`、`intercept_decision`、`confirm_response`、`cancel`、`steer`），是调用方给**这条消息**起的 id，在一个连接内唯一。
- runner 在 `accepted` 和任何针对该消息的 `error` 中回显它。例如迟到的决定得到 `stale_response`，其 `requestId` 就是那条迟到决定自己的 id。
- 决定与请求的配对用 `callId`；确认与请求的配对用 `confirmId`。`ProtocolError` 不另带 `callId`/`confirmId`。
- runner 回显 `requestId` 的真实行为由 T1-9A 实现并测试；本契约的 schema 测试只校验消息形状。

## 2. 行为约定

### 2.1 生命周期

一个 runner 进程对应一个客户端、一次成功启动的任务。状态：`idle → running → stopping → finished`。

- 第二个连接被拒绝。五道题各启动新 runner。
- 启动被接受后，runner 先发 `accepted`，再发事件。
- **第一事件规则**：`accepted` 之后的第一个事件是 `run.started` 或 `run.failed`。加载器或会话创建失败时只发布带原因的 `run.failed`（没有 `run.started`）；客户端不得假设第一个事件一定是 `run.started`。诊断文件（`--record-pi-events`）打不开同样属于启动失败：runner 在创建引擎（pi-agent-core 的 `Agent`）前等待文件打开结果，最多 5 秒；打开失败或超时，只发布带原因的 `run.failed`（没有 `run.started`）、不创建会话、不执行任何工具，清理成功时退出码为 0。等待期间收到取消，立即结束等待、按 `run.cancelled` 收尾（此时打开尚未完成、也没有失败，不适用 2.3 中“随后启动失败改为 `run.failed`”的例外）。打开卡住（例如没有读端的 FIFO）时，卡住的系统调用可能让 runner 无法自行退出，由启动者到停止时限强杀（见 3「进程退出」）（作者 2026-11-25 决定，Task 11 整体审查 M3）。
- `running` 时再收到 `start_task`：返回 `already_running`（带该次启动自己的 `requestId`），不影响原任务。
- `finished` 后不复用：任何 `start_task` 返回 `run_finished` 并关闭连接。
- 有效启动前的拒绝（非法消息、`not_implemented`）保持 `idle`，客户端可修正后重试。
- `interceptMode: "policy"` 与 `resume` 在 T1 返回 `not_implemented`，且不创建会话、不执行工具。（Python 客户端 T2、策略直连 T3、恢复 T5 实现。）
- 带 `sessionDir` 的 `start_task` 自 T24-2 起同样返回 `not_implemented`（会话存储改为自研，T25 实现）。

### 2.2 拦截与确认

- `callback` 模式下，每个待执行工具先发 `intercept_request`，等待 `intercept_decision`，默认 30 秒。
- 决定为 `confirm` 时发 `confirm_request`，等待 `confirm_response`，**另计**默认 10 分钟（600 秒，等真人回复；与 Claude PreToolUse 钩子的默认上限一致；作者 2026-11-23 决定）。
- 两个超时都可在 runner 配置。出错或超时一律按 `block`。
- `Confirmation.by` 是调用方报告的测试身份，**不代表已完成 T4/T8 的鉴权**。
- 迟到、重复、与等待项不匹配的决定或确认返回 `stale_response`，不改变已完成的决定。
- 无法解析的请求回 `error`，可不带 `requestId`；正常任务继续。

### 2.3 取消与终止

- `cancel` 幂等；`idle` 时无操作。终止前的有效取消使任务进入 `stopping`；终止结果一旦选定就不被覆盖。唯一例外：会话创建完成前收到的取消，如果随后加载器或会话创建失败，结果改为带原因的 `run.failed`（第一事件规则，见 2.1；作者 2026-11-23 决定）。诊断文件打开等待期间收到的取消不属于这个例外：等待立即结束、不再创建会话，按 `run.cancelled` 收尾（见 2.1）。
- 清理过程中不再发布进度事件，例外有两个，都一定在终止事件之前发出：`model.request.finished`（被中止的请求在清理中才结束）；`steer.undelivered`（插话送达报告，取消时同样发出，见 2.5；作者 2026-11-29："问题 2 发（作为契约 2.3 的第二个例外，在终止事件之前发出）"）。runner 被强杀时，正在进行的请求不会有这个事件。最终只发布一种终止事件（`run.settled` / `run.failed` / `run.cancelled`，见 `agent-events.md`）。
- 错误完成与取消竞态时，取引擎串行观察到的第一个终止原因。内部清理失败改为 `run.failed`。
- 收到终止后，runner 关闭连接与监听并退出。
- 无客户端连接，或连接后一直未启动，默认 30 秒空闲超时退出。客户端断线触发取消和退出，不等待重连。

### 2.4 错误分层

协议校验错误用 `error` 消息；已接受任务的运行异常用 `run.failed` 事件。原始引擎事件录制（pi-agent-core 事件与本项目重试层的 `model_request_retry`，见 `agent-events.md` 2.1）只写 runner 本地诊断文件，不进入协议。

### 2.5 插话（`steer`，T24-3）

- **何时接受**：从 `run.started` 发布起，到运行结束的清理中 core 已停下（`prompt()` 已返回、`agent_end` 监听器已跑完）、runner 开始给出送达报告为止。自然结束后、清理中到达的插话也会被接受，并被报告为 `queued`。接受时 runner 调用 pi-agent-core 的 `agent.steer({role:"user", content:text, timestamp})`，不回任何确认消息。
- **拒绝**（都带该条 `steer` 的 `requestId`，任务不受影响）：runner `idle`（还没有 `start_task` 被接受）或任务已接受但 `run.started` 尚未发布 → `error{code:"not_running"}`（决定 #7：空闲时不当作新任务）；送达报告已给出（清理后段）或 runner 已 `finished` → `error{code:"run_finished"}`。拒绝 `steer` 不关闭连接（与 `start_task` 的 `run_finished` 不同；任务结束后 runner 本来就会关闭连接）。网页如何提示这两个错误码由 T26 实现。
- **进入上下文**：每条插话是一条独立的 `role:"user"` 消息，按 runner 收到的顺序进入上下文，不拼接。`steeringMode` 为 `"all"`（决定 #8）：同一取出点之前到达的插话在同一次请求里一起送出。具体在哪次请求出现由 core 决定（`docs/plans/2026-11-29-T24-analysis/steer-state-machine.md` 第 2 节）：工具执行或模型回复期间到达的，在这一回合结束后的下一次请求里；最后一轮纯文本回复期间到达的，core 会多跑一轮把它送出。
- **送达三分类**（作者 2026-11-29："送达定义统一为三类，每条插话恰好属于其一"）：这里的"请求"指 runner 交给模型层的一次模型请求（含本项目重试层的重试，算同一次；已中止的请求也算），"得到回应"指这次请求最终的助手回复（重试之后）`stopReason` 不是 `error`/`aborted`。每条被接受的插话恰好属于下面一类：
  - **已送达**：出现在某次请求中，且该请求得到回应；
  - **未送达-`queued`**：从未进入任何请求（例如在 core 最后一次取队列之后才到达、模型回复出错或被中止时还在队列里）；
  - **未送达-`no_response`**：进入过请求，但带着它的请求都没有得到回应（例如它所在的请求被取消或出错）。
- **送达报告**：清理中 core 停下后（自然结束、模型失败、取消都一样），runner 停止接受插话、清空 core 的插话队列（之后不会拼进别的任务），并在终止事件之前为每个非空的类别发一条进度事件 `steer.undelivered{texts, reason}`（`agent-events.md`）：先 `queued` 后 `no_response`；两条的 `texts` 无交集，并集等于全部未送达的插话；已送达的不报告。runner 不为未送达的插话自动续跑（决定 #6，不调用 `continue()`）。清理失败或超时（`run.failed` 带清理原因）时可能没有这条报告。

## 3. 错误与状态语义

| 情况 | 返回 | 调用方应如何处理 |
|---|---|---|
| 消息非法 JSON、缺字段、类型/路径/决策不合法 | `error{code:"invalid_message"}`，`requestId` 可缺 | 修正后重发；未启动时仍为 `idle` |
| 运行中再次 `start_task` | `error{requestId: 第二次的, code:"already_running"}` | 用 `requestId` 与首次启动区分；原任务不受影响 |
| 任务结束后再启动 | `error{code:"run_finished"}` 并关闭 | 启动新 runner |
| 运行前（`idle` 或 `run.started` 之前）收到 `steer` | `error{code:"not_running"}`，不关闭 | 插话没有被接受；作为新任务发送或等运行开始（T26） |
| 送达报告已给出（清理后段）或 `finished` 后收到 `steer` | `error{code:"run_finished"}`，不关闭 | 插话没有被接受；作为新任务发送（T26） |
| `policy`、`resume` 或 `sessionDir` | `error{code:"not_implemented"}` | 尚不支持，改用 `callback` 且不带 `resume`、`sessionDir` |
| 迟到/重复/不匹配的决定或确认 | `error{code:"stale_response"}` | 忽略，已完成的决定不变 |
| runner 内部错误（非任务失败） | `error{code:"internal"}`（保留：T1 的 runner 还没有发出它的路径，见实现说明「T1 收尾」整体审查 M6） | 视为不可恢复，重启 runner |
| 已接受任务的运行异常 | `run.failed{reason}` 事件 | 按终止事件处理 |

### 超时与默认值

| 项 | 默认 | 可配置 |
|---|---|---|
| 拦截等待 | 30 秒，超时按 block | 是（runner 配置） |
| 确认等待 | 10 分钟（600 秒），另计，超时按 block | 是 |
| 空闲/未启动连接 | 30 秒后退出 | 是 |
| 清理（取消或结束后） | 5 秒；超时或失败发带原因的 `run.failed`，runner 非零退出 | 否 |
| 诊断文件打开（`--record-pi-events`，创建会话前） | 5 秒；失败或超时只发带原因的 `run.failed`，不执行工具；等待中收到取消立即按 `run.cancelled` 收尾 | 否 |
| 模型请求重试 | 本项目在流式函数外的重试层（core 没有自动重试，决定 #14）：只重试 pi-ai `isRetryableAssistantError` 判为暂时性的错误（429、5xx、连接错误等），上下文超限不重试；最多重试 3 次，退避 2/4/8 秒，用尽约 14 秒后 `run.failed`；退避期间收到取消立即停止 | 否 |

**连接来源**：runner 只监听 127.0.0.1，并在握手阶段拒绝带 `Origin` 头的连接（浏览器页面一定带，启动者的进程客户端不带），被拒绝的连接不占用唯一客户端位置。这只挡同机浏览器页面，调用方身份鉴权由 T4/T8 实现（作者 2026-11-23 决定）。

**进程退出**：runner 在终止事件发出且清理完成、空闲超时、客户端断线或收到 SIGTERM 后退出。退出码只反映清理结果：清理成功为 0，清理失败或超过清理时限为非零；任务本身失败（`run.failed` 来自模型或工具）不影响退出码（作者 2026-11-23 决定）。

清理卡在系统调用上时（例如诊断文件写入阻塞），runner 会先发出带原因的 `run.failed`，但进程可能无法自行退出（Node 退出时要回收卡住的线程池线程）。因此启动者必须设停止时限（默认 10 秒，不少于清理 5 秒 + 关闭连接 1 秒），到时强杀 runner 的整个进程组，并按非零退出处理（作者 2026-11-23 决定）。停止时限从启动者最早有理由认为 runner 该退出的时刻开始计时：发出取消或 SIGTERM、收到终止事件（`run.settled`/`run.failed`/`run.cancelled`）、或客户端连接关闭/断开，取其中最早者；runner 自己的空闲超时启动者不一定能感知，可不覆盖。计时用单调时钟（如 `performance.now()`），不用系统时间。停止时限必须明显长于 runner 内部收尾上限：引擎清理 5 秒 + 兜底 1 秒 + 等客户端关闭 1 秒 = 7 秒 < 10 秒，否则会把正常收尾中的 runner 强杀（作者 2026-11-24 决定）。诊断文件打开等待（最多 5 秒）发生在终止事件之前，并与取消竞速：发出取消时等待立即结束，等待超时时才发出终止事件，二者都早于清理开始，不与清理时限叠加，所以停止时限仍从最早的退出信号起算、上述 7 秒 < 10 秒的算术不变；打开卡住的线程池线程让 runner 无法自行退出时，同样由启动者到时强杀（作者 2026-11-25 决定）。

**工具进程**：bash 工具的子进程单独成一个进程组，不在 runner 的进程组里。超时、取消时向它的整个进程组发 `SIGKILL`；运行结束的清理中（自然结束、失败、取消都走这一步，在中止 agent 之后、等它停下之前，因而在终止事件之前，等待超过 5 秒清理时限时也已执行）向本次运行中 bash 启动过的每个进程组发 `SIGKILL`；某个组结束失败时其余组照样尝试，全部尝试完再按清理失败报告第一个错误（ESRCH、EPERM 视为该组已结束，见 `tools.md` 1.2），包括命令已正常退出、只留下后台子进程的（`tools.md` 1.2；作者 2026-11-29："运行结束时杀掉 bash 的整个进程组"）；runner 被强杀时正在运行的工具可能残留。这是已知限制，由沙箱任务用容器或 cgroup 整体回收（作者 2026-11-23 决定）。

**激活工具**：runner 启动参数 `--tools <名字,名字>` 指定 `tools.md` 的工具清单（`TOOL_NAMES`，T24-5 起为 `read, edit, write, bash, search`）中激活哪些，只有它们会声明给模型；未给时激活清单中的全部工具；名字为空或不在清单中时，runner 不监听、非零退出。系统提示词是固定短文本（决定 #16），不随工具清单变化。声明清单只是第一道防线：调用方拦截仍须拒绝清单之外的工具（作者 2026-11-24 决定；T24-2 改为本项目工具清单）。

**思考级别**：runner 启动参数 `--thinking <级别>` 设置 pi-agent-core 的思考级别，取值为 core 支持的级别名（off/minimal/low/medium/high/xhigh/max）；模型条目不支持思考时按 pi-ai `clampThinkingLevel` 降级；未给时为 `off`（与此前行为一致）；不认识的取值时 runner 不监听、非零退出。思考内容只在原始事件中，不进入 `message.completed` 等交给调用方的最终回答文本（作者 2026-11-24 决定）。

**外部程序与离线**：~~pi 的 grep 依赖 ripgrep，runner 要求 `rg` 在 PATH 上，由部署方安装。runner 进程设 `PI_OFFLINE=1`，pi 不得在运行时联网下载工具或包；缺 `rg` 时 grep 调用以错误结果返回，不静默下载（作者 2026-11-24 决定）。~~ T24-2 起 runner 不再含 pi-coding-agent（也就没有会联网下载的 pi 内置工具），只有 bash，不依赖 `rg`，也不再设 `PI_OFFLINE`；搜索工具对外部程序的要求在 T24-5 重新规定。T24-5 起：search 要求 PATH 上有 BSD grep 或 GNU grep ≥ 2.12（`retrieval.md` 2.1），不需要 `rg`，不联网。

**会话根目录**：runner 启动时必须配置 `sessionsRoot`（CLI `--sessions-root`），没有默认值。~~`start_task.sessionDir` 只能是它下面的相对路径；绝对路径、`..` 越界、经软链接跳出根目录时，任务以带原因的 `run.failed` 结束，不创建会话（作者 2026-11-23 决定）。~~ T24-2 起 `sessionDir` 返回 `not_implemented`（见 2.1），会话存储在 T25 实现，届时重新规定 `sessionDir` 的校验。

**传输：stdio 桥**：评测框架在容器里跑 runner、经 `docker exec -i` 通信，只有 stdin/stdout 可用，因此提供桥 `node stdio-bridge.js --runner <runner main.js> -- <runner 参数…>`（`packages/engine-client/src/stdio-bridge.ts`）。桥用启动者（`spawnRunner`）启动 runner，读到 `RUNNER_LISTENING` 端口后连接 `ws://127.0.0.1:<端口>`（不带 `Origin`）。stdin 的每一行原样作为一个 WebSocket 文本帧发出；收到的每个帧原样写成 stdout 的一行，stdout 只有协议行。桥不校验、不改写消息，校验留在两端（非法 JSON 行照常转发，runner 回 `invalid_message`）。帧里含换行时，桥向 stderr 写说明、终止 runner 并以 2 退出。stdin EOF 时桥关闭 WebSocket，runner 按断线取消并退出（见 3「进程退出」）；WebSocket 关闭后桥按启动者的停止时限等 runner 退出，桥的退出码等于 runner 的退出码，runner 被强杀（信号终止或到停止时限）时为 137。runner 的 stderr 在 runner 退出后原样写到桥的 stderr（不是实时流）。runner 在监听前退出时，桥写出其 stderr，以其退出码（没有则 1）退出（作者 2026-11-25 决定，T2-4）。

## 4. 示例

正常：
```json
{"type":"start_task","requestId":"A","sessionId":"s1","prompt":"fix","model":{"provider":"fake","id":"m"},"contextFiles":[{"repo":"r1","path":"AGENTS.md","content":"...","sourceCommit":"abc"},{"repo":"r2","path":"AGENTS.md","content":"...","sourceCommit":"def"}],"interceptMode":"callback"}
{"type":"accepted","requestId":"A","sessionId":"s1"}
{"type":"intercept_request","callId":"c1","toolName":"bash","input":{"command":"ls"}}
{"type":"intercept_decision","requestId":"D1","callId":"c1","decision":"allow"}
{"type":"cancel","requestId":"C1"}
```

错误：运行中第二次启动（requestId 为 B）
```json
// 先前 start_task A 仍在运行；调用方又发了 requestId 为 B 的 start_task
{"type":"error","requestId":"B","code":"already_running","message":"a task is already running"}
```

## 5. 0B 能力对照（pi 与 Claude Agent SDK）

来源：`docs/reviews/step01-pi-integration.md` 的 `#### 0B.1 能力 × pi × Claude Agent SDK`（含出处与探测编号，此处为压缩版）。pi 一列已在 1.5.1 上探测；**Claude 一列只对照了 `sdk.d.ts`（0.3.322）与官方文档，未实测，T1 不接 Claude。**

| 能力 | pi 1.5.1 | Claude Agent SDK 0.3.322 | 统一接口的边界 |
|---|---|---|---|
| 工具执行前放行 | 扩展 `tool_call` handler 返回 undefined | PreToolUse 钩子返回 `{}` / allow；`canUseTool` 返回 allow | 两边都能表达 `allow`。Claude 适配器应选 PreToolUse（canUseTool 会被 allow 规则绕过）。工具不存在/参数校验失败的 pi 调用不经过 `tool_call`，不发拦截请求 |
| 阻止并让模型看到原因 | 返回 `{block:true, reason}`；handler 抛错也阻止（fail closed） | PreToolUse `deny` + 原因；回调抛错默认放行（fail open），须设 `onFailure:"block"` | 两边都能表达 `block`+reason。出错默认行为相反，将来 Claude 适配器必须设 `onFailure:"block"` |
| 改写输入 | handler 中原地修改 `event.input`，修改后不再校验 | `updatedInput` | `Decision` 无改写字段，T1 不要求 |
| 异步等待决定 | handler 可 async，无超时，不因 abort 放弃等待 | 回调有 `signal` 与 timeout（PreToolUse 默认 600 秒） | 拦截 30 秒、确认 600 秒的超时，超时按 block，取消时释放等待，都由 runner 负责 |
| 确认 | 无内置“问用户”决定值；`ctx.ui.confirm` 无 UI 时返回 false | PreToolUse `ask` 转 canUseTool | 确认在拦截等待内部由 runner 完成（`confirm_request`/`confirm_response`），不用引擎原生 UI |
| 取消 | `session.abort()` 返回时 `agent_settled{aborted:true}` 已发；`dispose()` 不等待 | `abortController`；`Query.interrupt()`/`close()` | 两边都能表达 `cancel`；`run.cancelled` 由 runner 在清理完成后判定。Claude 取消后结果形态未核实 |
| 流式事件 | `session.subscribe`：`text_delta`、`message_end`、`tool_execution_start/end`、`agent_settled` | `stream_event`、`SDKAssistantMessage`、`tool_use`/tool_result、`SDKResultMessage` | 统一接口只要求 text.delta、message.completed、tool.started/finished 与唯一终止事件，终止事件由 runner 产生。Claude 的 `message.completed` 需按 message id 聚合 |
| 会话文件与恢复 | `SessionManager.create/open/inMemory`，用文件路径定位 | `resume: session-id`，目录由 CLI 决定 | `resume.sessionFileRef` 为引擎不透明引用（pi 路径 / Claude 会话 ID）；`sessionDir` 只对 pi 有对应。T1 中 resume 返回 `not_implemented`，runner 用 inMemory 会话 |

## 6. 变更记录

| 日期 | 变更 | 关联决策 | 受影响的调用方 |
|---|---|---|---|
| 2026-11-09 | 初版：全部消息、生命周期、错误码 | T1-4 | T1-9A、T1-9B、T2、T3、T5 |
| 2026-11-24 | 新增 runner 启动参数 `--tools`（激活工具清单） | 作者 2026-11-24（10B 0/5 后修流程缺陷：系统提示推 bash 而拦截拒绝 bash） | T1-10A4、T1-10B/10C、T3 |
| 2026-11-24 | runner 依赖 PATH 上的 `rg`，进程设 `PI_OFFLINE=1` 禁止运行时下载 | 作者 2026-11-24（10A4 发现 pi grep 缺 rg 时会从 GitHub 下载到工作区外） | T1-10A4、部署（含最终审查 Linux 镜像） |
| 2026-11-24 | 新增 runner 启动参数 `--thinking`（默认 off）；思考内容不进入最终回答文本 | 作者 2026-11-24（10B 第 2 次运行：流程缺陷已修好，格式失败表现为推理写进最终回答） | T1-10A6、T1-10B/10C、T2 |
| 2026-11-25 | 诊断文件（`--record-pi-events`）打不开属于启动失败：创建会话前等打开结果，最多 5 秒，失败或超时只发 `run.failed`、不执行工具；等待中收到取消立即按 `run.cancelled` 收尾；超时表加「诊断文件打开」 | 作者 2026-11-25（T1 整体审查 M3，A2+3 方案） | T2-1、T2 评测框架（使用 `--record-pi-events` 的调用方） |
| 2026-11-25 | 措辞更正：第一事件规则中等待期间取消一句，「此时没有打开任何文件」改为「此时打开尚未完成」（取消后底层打开仍可能稍后完成） | 作者 2026-11-25（T2-1 返修） | 无（不改行为） |
| 2026-11-25 | 2.3：清理过程中放行 `model.request.finished`（终止事件之前）；强杀时进行中的请求没有该事件 | 评测框架需求（T2-3） | T2 评测框架 |
| 2026-11-25 | 新增传输「stdio 桥」：stdin/stdout 行与 WebSocket 帧一一对应，退出码约定（runner 退出码，强杀为 137，帧含换行为 2） | 评测框架需求（T2-4） | T2 评测框架 |
| 2026-11-29 | 引擎改为 pi-agent-core（`RunSnapshot.engine.name` 为 `pi-agent-core`）：`sessionDir` 返回 `not_implemented`；`--tools` 改为本项目工具清单（T24-2 只有 bash，未给时全部激活）；模型请求重试改由本项目重试层实现（规则不变：最多 3 次、2/4/8 秒）；工具进程按进程组结束；不再依赖 `rg`、不设 `PI_OFFLINE`；诊断录制改为 core 事件 | 018（改接 pi-agent-core）；T24 计划 #14、#16；T24-2 | T24-S 评测、engine-client、T2 评测框架 |
| 2026-11-29 | 新增客户端消息 `steer`、错误码 `not_running`、2.5 插话（送达三分类与 `steer.undelivered` 报告）；2.3 清理中放行 `steer.undelivered` 作为第二个例外；`steer` 的 `run_finished` 不关闭连接 | 决定 #6/#7/#8（作者 2026-11-29）；T24-3 | engine-client（`steer(text)`）、T26 网页；Python 客户端不受影响（不发 `steer`） |
| 2026-11-30 | 激活工具：工具清单改为 `read, edit, write, bash`（`tools.md` 1.3–1.6） | T24-4；#18（作者 2026-11-30："都按建议"） | runner `--tools`、调用方拦截 |
| 2026-11-30 | 激活工具：工具清单加 `search`（`tools.md` 1.7、`retrieval.md`）；search 要求 PATH 上有 BSD grep 或 GNU grep ≥ 2.12 | T24-5；#18；018 决定 9 | runner `--tools`、调用方拦截、部署镜像（需要 grep） |
