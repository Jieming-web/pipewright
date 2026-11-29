# core 原始事件样本

这里的 `.jsonl` 全部是**真实 CoreEngine 输出**（T24-2 起），没有手写事件，由 `scripts/record-pi-fixtures.ts` 录制；校验：`tests/integration/core-recording.test.ts` 对现场录制和本目录文件跑同一组断言。pi-coding-agent 时期的样本与 10B/10C 真实 API 样本仍在 `../pi-events/`（事件名与形状和 core 相同，转换器测试继续用真实 API 样本）。

- 引擎：`CoreEngine`（`@earendil-works/pi-agent-core` **1.5.1**，未修改）+ 本项目重试层与 bash 工具；录制即 runner 的 `--record-pi-events` 文件：core `Agent.subscribe` 事件加重试层的 `model_request_retry`，收到即 `JSON.stringify`
- 模型：Task 2A 的假 OpenAI 兼容服务，provider `fake`、model `fake-model`
- 重试：`maxRetries: 2, baseDelayMs: 20`（与 0B.2 的快速配置同样的次数）；拦截一律放行；`contextFiles` 为空
- 工作目录是每次新建的临时目录，里面只有 `hello.txt`（内容 `hello from fixture\n`），录完删除
- 录制函数在假服务 `errors` 非空、请求数不等于脚本轮数、或终止事件不是 `run.settled` 时抛错，不写文件

| 文件 | 场景（`--scenario`） | 假服务脚本 |
|---|---|---|
| `text-only.jsonl` | `text` | 1 轮文本 `Hello` `, ` `world` |
| `tool-call-then-text.jsonl` | `tool` | `bash({command:"cat hello.txt"})`（id `call_fixture_1`），再文本 `The file ` `says hello.` |
| `retry.jsonl` | `retry` | HTTP 500，再文本 `recov` `ered` |
| `retry-drop.jsonl` | `retry-drop` | 发出 `par` `tial-` 后断开，再文本 `recov` `ered` |

生成：`pnpm tsx scripts/record-pi-fixtures.ts --scenario <场景> --output tests/fixtures/core-events/<文件>`。

关键序列：被重试的失败尝试没有 `message_end`，只有一条 `model_request_retry{attempt, message}`；整个运行只有一个 `agent_end`（core 没有 `agent_settled`、`auto_retry_*`）。`retry-drop` 里失败尝试已发出的增量不撤回。

脱敏：`timestamp`、`durationMs` 的数字换成 `0`；临时根目录（含 realpath）换成 `<tmp>`，家目录换成 `<home>`；替换后仍含临时目录或家目录时录制函数抛错。
