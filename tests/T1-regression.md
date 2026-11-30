# T1 验收在 core 上的回归对照（T24 验收 3）

T1 第 1–11 条（`docs/specs/tasks.md`「T1」）→ 现在由哪些自动化测试覆盖。除标"人工"或"跳过"的以外，都在 `pnpm test` 里每次运行。T24-3 建立（2026-11-29）；T24 后续小任务改动时同步更新本表。

| T1 条目 | 内容（简） | 覆盖的测试（文件 › 用例） | 状态 |
|---|---|---|---|
| 1 | 统一引擎接口：启动、流式事件、拦截、确认、取消；正确判断结束 | `tests/unit/engine-messages.test.ts`（全部 schema 用例，含 `steer`）；`tests/integration/runner-server.test.ts` › "accepted 回显 requestId → 事件流 → run.settled…"、"决定/确认往返…"、"运行中第二次 start_task…"；`tests/integration/engine-client.test.ts` › "文本/终止：start 在 accepted 后 resolve…"、"确认批准：工具执行"；`tests/integration/core-engine.test.ts` › "工具后继续回答：allow 时真实 bash 在临时目录产生 marker"、"重试后最终结束：中间失败不终止，只有一个 run.settled"；`tests/integration/runner-process.test.ts` › "正常结束：唯一 run.settled 在最后…" | 自动 |
| 1（插话，T24 验收 1） | 插话经协议进入 runner | `tests/integration/core-steer-runner.test.ts`（全部 5 条）；`tests/integration/core-steer.test.ts`；`tests/integration/core-steer.property.test.ts` | 自动 |
| 2 | 引擎事件转成本项目事件协议，用录制事件做单元测试 | `tests/unit/core-event-converter.test.ts`（全部）；`tests/integration/core-recording.test.ts`；`tests/unit/run-events.test.ts`；`tests/unit/agent-events.test.ts` | 自动 |
| 3 | 经配置使用 Qwen 主模型的 API 版本完成任务（022 起不再有本地 Ollama 小模型；"API 与本地之间切换只改配置"改由 T13 验证） | — | **人工，T24-10**（需要真实模型，只跑百炼 API） |
| 4 | 小仓库上 5 道"在哪里被调用"题，Qwen 主模型的 API 版本全部答对（022 起不再记录本地小模型） | 真实模型部分：—。用假模型跑 `scripts/t1-real-run.ts` 流程（runner 前经模型代理注入对照组采样参数，022 第 5 条）：`tests/integration/t1-real-run.test.ts` 全部用例，含 "五题各用新 runner、内存会话与临时 git 副本…"、"格式错误（带原因）与内容答错分开列出…"、"--max-tool-calls：越限的题单列为超出上限…"、"已声明工具：一次 read 只计一次…"、"反复调用未声明的 bash：每次都计数…"、"副本内 search 带行号…" | **人工，T24-10**（只跑百炼 API）；假模型用例自动（T24-5 起无跳过） |
| 5 | 取消正在运行的任务，引擎实例被正确清理 | `tests/integration/core-engine.test.ts` › "慢流中取消…"、"等待拦截决定时取消…"、"正在运行的延迟 marker 工具被取消…"、"取消幂等…"、"取消：同样被结束"（进程组）；`tests/integration/runner-process.test.ts` › "慢流时取消…"、"工具运行时取消…"、"等待确认时取消…" | 自动 |
| 6 | 依赖以锁定版本引入，不修改不 fork | `tests/unit/check-pi-pinned.test.ts`（全部）；命令 `pnpm check:pi` | 自动（`check:pi` 单独运行） |
| 7 | 不自动发现仓库里的 `AGENTS.md`；规则只来自平台提供的内容；任务分支改 `AGENTS.md` 不改变规则 | `tests/integration/core-context-files.test.ts` › "仓库里的 AGENTS.md、CLAUDE.md 与 .pi/ 资源都不进入请求…"；`tests/integration/core-engine.test.ts` › "修改任务分支后启动两次独立引擎…"、"系统提示词是 #16 的短文本加上下文文件；只声明 bash" | 自动 |
| 8 | 不加载仓库内 `.pi/` 资源（配置、提示词追加、扩展、skill），`.pi/extensions/` 扩展不被执行 | `tests/integration/core-context-files.test.ts`（同上：标记目录为空、请求中没有任何 `HOSTILE_` 文本） | 自动 |
| 9 | MCP 客户端的配置方式 | — | 指向 **T24-7**（pi-mcp 适配，T24 验收 6） |
| 10 | 规则由调用方从基准引用读取、作为上下文文件传入（注明来源仓库，支持多个）；runner 不从沙箱 git 读取 | `tests/unit/git-context.test.ts`（全部，含两仓库与"reads from base ref…"）；`tests/integration/core-context-files.test.ts`；`tests/integration/core-engine.test.ts` › "修改任务分支后启动两次独立引擎…" | 自动 |
| 11 | 运行快照：引擎名与版本、模型、规则文件（仓库、路径、来源提交、sha256），哈希按实际内容计算 | `tests/integration/core-engine.test.ts` › "纯文本：run.started(snapshot) → 文本 → run.settled…"（`engine.name` 为 `pi-agent-core`）、"修改任务分支后启动两次独立引擎…"；`tests/integration/core-context-files.test.ts`（snapshot 哈希等于基准内容，被篡改的分支 `AGENTS.md` 不出现）；`tests/unit/agent-events.test.ts` › "run.started snapshot 校验" | 自动 |
