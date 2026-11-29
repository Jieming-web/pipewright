# 020：评测对照组改为 Claude Code（同一模型），不再与 pi-coding-agent 比较

- **状态**：已确认（2026-11-29）；决定 3 与第 12 条已被 021 取代
- **日期**：2026-11-29
- **相关**：proposal.md R1、S10、第 1 节"Agent 引擎复用 pi"、第 5 节模型约束 ／ design.md 3.11（对照组） ／ tasks.md T2（验收 6）、T12、T24（验收 7）、T28 ／ **修订** 018 决定 6（"以 pi-coding-agent 作为评测对照"）、决定 12（"Claude Code 对照不在 MVP"）；005 加注

> 本记录确认后不再修改正文。改变决定时，新写一份记录，并把本记录的状态改为"已被 NNN 取代"。

## 背景

018 定的是：引擎改接 pi-agent-core，以 pi 自带的 Harness（pi-coding-agent）作为评测对照组；T2 的 dev-v1 Qwen 基线就是对照组数据。2026-11-29 准备租服务器跑这份基线时，作者改变了对照对象：

> "不用跑这个了，最后是要和claude code这种模型比，不用和pi- coding-agent比较了"

## 备选方案

| 方案 | 优点 | 缺点 |
|---|---|---|
| A. Claude Code 接同一个 Qwen3.6-35B-A3B | 两组只差 harness，差异可归因；花费与 Qwen 基线同级 | Anthropic 不支持把 Claude Code 路由到非 Claude 模型；Claude Code 的提示词与工具是为 Claude 调的，结果代表"Claude Code 的 harness 在 Qwen 上"，不代表 Claude Code 产品 |
| B. Claude Code 用 Claude 自己的模型 | 展示与顶尖产品的差距 | 模型差异与 harness 差异混在一起；按公开数据粗估 dev-v1 30 题 10–60 美元，占预算 10–60% |
| C. 两组都做 | 两种结论都有 | 花费与工作量最大 |

## pi 的做法

不涉及。pi-coding-agent 不再作为对照组；pi-agent-core 与 pi-ai 仍是本项目引擎的基础（018 决定 6 的其余部分不变）。

## 决定

作者 2026-11-29 的决定：

1. **对照组改为 Claude Code，不再与 pi-coding-agent 比较**（原话见「背景」）。
2. **Claude Code 用同一个模型 Qwen3.6-35B-A3B**（作者在两组选项中选了"同一个 Qwen3.6"，即方案 A）。
3. **原定的服务器运行（pi-coding-agent 的基线、噪声底、难题探针）全部暂停，等 core 版**（作者选了"全部暂停，等 core 版"）：T24-2（pi-agent-core + 仅 bash）做好后租一次服务器，在同一次会话里用我们自己的版本跑探针、基线和噪声底。

**可行性验证**（作者 2026-11-29 批准，"批准验证调用，跑吧"；三次调用合计约 0.01 元）：

- 百炼的 Anthropic 兼容接口 `https://dashscope.aliyuncs.com/apps/anthropic` 接受 `qwen3.6-35b-a3b`（该模型不在其文档的支持列表里，但实测可用）：`POST /v1/messages` 返回 200、`msg_` 开头的 id，内容含 `thinking` 与 `text` 块。
- Claude Code 2.1.332，`claude -p --bare --output-format json`，环境变量 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`（百炼 key）、`ANTHROPIC_MODEL` 与三个 `ANTHROPIC_DEFAULT_*_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL` 都设为 `qwen3.6-35b-a3b`：exit 0，回复正确；有一条 `[claude-code:unrecognized_model]` 提示。
- 工具调用：`--allowedTools "Bash(wc:*)"`、`--output-format stream-json`，模型调用 Bash 执行 `wc -c note.txt`，拿到结果后正确回答，共 2 轮。
- `--bare` 模式只提供 3 个工具（Bash、Edit、Read），不是完整的 Claude Code。

## 由 AI 提出、经作者确认或修改的部分

作者 2026-11-29："020 确认方案 A 与 AI 提议第 2、5、6、7、8、9 条。以下修改后提交"，并对第 1、3、4、5、10 条给出修改、新增第 11、12 条（下面标"作者修改"的为作者原意，引号内为原文）。

1. **用完整版 Claude Code**（作者修改）："用完整版，但用 --disallowedTools 禁用 WebSearch、WebFetch；任务容器出网只允许访问模型代理。理由：SWE-bench 的修复 PR 公开可查，联网会导致泄题，也破坏'只差 harness'。报告写明禁用的工具及理由。"另：用隔离的配置目录（`CLAUDE_CONFIG_DIR` 指向任务容器里的空目录），不加载作者本机的钩子、插件与 MCP；版本锁定（当前 2.1.332）。任务容器只接 internal 网络、只能访问模型代理——这是 T2 评测框架现有的做法（`eval/forgepilot_eval/sandbox.py`），两组同样适用。
2. **运行方式**（作者确认）：在每题的 SWE-bench 容器里以 `claude -p … --output-format stream-json --verbose` 无人值守运行，与我们的引擎用同一个任务提示词、同一个工具调用上限与超时；评测框架把 stream-json 转成本项目的事件与记录（补丁提取、判分不变）。
3. **危险命令拦截**（作者修改："两组都记录拦截次数，写进报告；写明 -p 模式下的权限方式"）：Claude Code 不经过我们的拦截协议，用它的 PreToolUse 钩子调用同一份危险命令清单，命中则拒绝；两组的拦截次数都记录并写进报告。-p 模式下的权限方式：`--allowedTools` 放行完成任务所需的内置工具、`--disallowedTools WebSearch,WebFetch`，危险命令由 PreToolUse 钩子拒绝；是否还需要 `--permission-mode`、钩子在该模式下是否照常生效，冒烟时核实并写进报告。
4. **采样参数与上下文**（作者修改）：temperature、top_p 由同一个模型代理统一注入（见第 11 条）；`CLAUDE_CODE_MAX_CONTEXT_TOKENS=262144`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192`，与我们的模型配置一致。作者："冒烟时从代理日志核实 CLAUDE_CODE_MAX_CONTEXT_TOKENS 是否生效（实际自动压缩发生在多少 token）。"
5. **T2**（作者修改）："T2 标完成，验收 6 注明'转由 T28 的 core 版基线满足'；α 重算以关卡 G 第 3 步为准。"`eval/configs/frozen-baseline-v1.yaml` 保留作为 pi 配置的记录，不再被对照组引用。
6. **T24 验收 7 删除**（作者确认）：没有 pi 对照组，就没有触发退路的比较；对 pi 工具的差分测试保留（只把 pi 当参照答案）。
7. **T12 改写**（作者确认）：Claude Code 适配器（第 2、3 条）并入 T28；2×2（有无编排层）评测仍推迟。
8. **T28 改写**（作者确认）：对比对象由"pi-agent-core 版 vs pi-coding-agent"改为"pi-agent-core 版 vs Claude Code（同一模型）"；噪声底、配对检验、消融的做法沿用 T28 说明（2026-11-29）。
9. **报告措辞**（作者确认）：结论写成"在 Qwen3.6-35B-A3B 上，本项目的 harness 与 Claude Code 的 harness 相比……"，不写成"比 Claude Code 好/差"；注明 Anthropic 不支持非 Claude 模型、Claude Code 的提示词是为 Claude 调的。
10. **花费与冒烟**（作者修改："冒烟选一道中等难度的题；写明 Claude Code 的 --max-turns 与我们的工具调用上限如何对应"）：T28 开跑前用 1 道中等难度（15 分钟–1 小时）的题冒烟实测后报价。对应关系（AI 提议）：我们的上限按工具调用次数计（100 次，到达即取消）；Claude Code 的 `--max-turns` 按助手轮次计，一轮可以有多个并行工具调用，两者不等价。所以由评测框架在 stream-json 中数 `tool_use` 块，到 100 次即终止 Claude Code 进程（与我们一组"到达即取消"相同），`--max-turns` 设为 200 只作兜底；报告写明这一对应方式。
11. **两组经同一个模型代理**（作者新增）："两组都经同一个模型代理。Claude Code 的 ANTHROPIC_BASE_URL 指向代理，容器内只放占位 key，真实 key 只在代理。代理负责：统一注入 temperature/top_p（第 4 条改为由此保证）；逐条记录原始请求与 usage，两组按同一口径计费（包括 Claude Code 的辅助调用）；按任务累计花费，超过单题上限即拒绝。先核实代理是否支持 /v1/messages，报改动量。"
    - **核实结果（2026-11-29）**：现有代理 `eval/runtime/model-proxy.mjs`（164 行）只放行 `POST /<route>/chat/completions`；日志只记元数据（路由、状态、字段名、采样参数），不记请求内容与 usage；没有按任务累计花费。容器内占位 key、真实 key 只在代理，已是现状。
    - **要加的**：① `POST /<route>/v1/messages` 转发到百炼的 Anthropic 兼容接口，固定 model（Claude Code 的辅助调用用的 haiku/sonnet 别名一律改写成同一模型）、覆盖 temperature/top_p、删除服务端工具（如 web_search 类）；② 逐条把原始请求体与 usage 写进日志文件（两种协议的流式 usage 分别从 OpenAI 的末尾块、Anthropic 的 `message_start`/`message_delta` 解析）；③ 按任务累计花费：任务标识放进 URL 路径（`/<route>/<task>/…`），代理按配置的单价累加，超过单题上限返回明确的错误；④ 评测框架侧：把任务标识写进两组的 base URL、把单价与单题上限传给代理、开跑后用代理日志对账。
    - **改动量（估计）**：代理约 +120–180 行；代理测试（`tests/unit/model-proxy.test.ts`）约 +150 行；评测框架 Python 约 +30–60 行（这部分框架代码原先为 pi 基线冻结，现已不需要冻结）。约 1 个工作日。
12. **三组同模型对照**（作者新增）："T28 增加'core + 仅 bash'组（T24-2 产物），形成三组同模型对照；该组跑多少题，等 Claude Code 冒烟报价后一起定。"

## 理由

见作者原话。补充（AI）：方案 A 让两组只差 harness，T28 的结论可以归因；与 proposal 反目标"说不清哪些能力是 pi 提供的、哪些是本项目做的"不冲突——引擎仍基于 pi-agent-core，只是对照对象换了。

## 后果

- **018**：决定 6 中"以 pi-coding-agent 作为评测对照"与决定 12 中"Claude Code 对照不在 MVP"由本记录修订，状态行注明；其余不变。
- **CLAUDE.md** 开头"并以 pi 自带的 Harness（pi-coding-agent）作为评测对照"改为以 Claude Code（同一模型）作为评测对照。
- **proposal**：R1 的对照组表述、第 1 节、第 5 节模型约束（"Claude Code 对照组除外"不再适用，两组都用 Qwen）、S10 的 2×2 说明。
- **design 3.11**：对照组定义。
- **tasks**：T2 验收 6 说明、T12 状态、T24 验收 7、T28 目标与验收。
- **计划**：`docs/plans/2026-11-29-T2-baseline-and-hard-probe.md` 的 Task 3 暂停（Task 1、2 的产物保留：冻结记录、噪声底子集、难题候选、定位探针都可用于 core 版）；`docs/plans/2026-11-28-T24-core-engine.md` 去掉 T24-8，关卡 G 改为等 core 版的数据。
- **风险**：Claude Code 对非 Claude 模型的兼容由百炼与 Claude Code 双方的未承诺行为决定，版本升级可能失效——锁定版本；长任务里思考块、并行工具调用等可能出现问题，T28 冒烟时先验证。
