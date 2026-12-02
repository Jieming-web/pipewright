# 023：主模型改用 qwen3.8-flash（百炼 API），暂停本地主模型部署

- **状态**：已确认（2026-12-02，作者："023 确认，在 step-24-core 上改规范"）
- **日期**：2026-12-02
- **相关**：**部分取代** 017（主模型）／ **修订** 015（"本地主模型"一行、"主模型须能本地部署"的前提）、020 决定 2 与第 4 条（Claude Code 接的模型与上下文长度）／ proposal.md 第 1 节定位、R9、S8、第 5 节"硬件""模型"、开放问题表 ／ design.md 3.11 ／ tasks.md T2 验收 10、T13、T24-S、T28 ／ CLAUDE.md 开头 ／ `config/models.example.json`、`eval/configs/`、模型代理计费

> 本记录确认后不再修改正文。改变决定时，新写一份记录，并把本记录的状态改为"已被 NNN 取代"。

## 背景

015、017 把主模型定为 Qwen3.6-35B-A3B，理由是"代码和数据不出部署方"：开发用它的 API 版本，产品默认在本地部署同一模型（T13）。

2026-12-01 至 12-02 讨论压缩方案时核实（来源：百炼模型页与缓存文档、Hugging Face 模型卡、两次实测）：

| | qwen3.6-35b-a3b（现用） | qwen3.8-flash |
|---|---|---|
| 价格（元 / 百万 token，北京） | 输入 1.8、输出 10.8 | 输入 0.8、输出 2.7、缓存命中 0.1 |
| 前缀缓存 | 不支持（我们录下的 93 次调用 `cacheRead` 全为 0） | 支持隐式缓存，不用加标记；实测原样重发命中 14,336 / 15,099 |
| 上下文窗口 | 262,144 | 1,000,000（最大输出 131,072） |
| 开源权重 | 有 | API 版本身没有；开源的是 Qwen3.8-Flash-Next（125B 总 / 6B 激活，约 180B 含 n-gram embedding 与 MTP，"experimental preview"），模型卡只说 flash "based on" 它；许可证 Qwen Community License 1.0 第 2 条对"AI Work Assistant"（AI 辅助编程产品）商用要另行授权 |
| 带日期的快照 | 无 | 无 |

离线模拟（`scripts/offline-compaction/cache_sim.py`，open-athena 131k 组 498 条轨迹，按 qwen3.8-flash 价格）：同样不压缩，带缓存 148 元、不带缓存 878 元。

2026-12-02 实测 qwen3.8-flash（各 1 次，花费不到 0.01 元）：OpenAI 兼容接口 `enable_thinking` + `thinking_budget` + 工具调用正常（返回 `reasoning_content` 与 `tool_calls`）；Anthropic 兼容接口 `https://dashscope.aliyuncs.com/apps/anthropic/v1/messages` 返回 200，内容为 `thinking` 与 `tool_use` 块（020 的 Claude Code 对照组可接）。

作者 2026-12-02：

> "现在不想做本地部署了，可以直接换吗"

> "先用qwen3.8flash"

正式基线还没跑（`docs/evals/` 为空；T24-S 未开始），现在换不需要重跑已有基线。

## 备选方案

| 方案 | 优点 | 缺点 |
|---|---|---|
| A. 维持 qwen3.6-35b-a3b | 开发与本地部署同一模型，评测结论可迁移到本地 | 不能缓存，费用约为 B 的 6 倍（同一批轨迹 878 vs 148 元）；与作者"不想做本地部署"不符 |
| B. 主模型换 qwen3.8-flash，本地主模型部署**暂停**（不删除） | 便宜、能缓存、窗口大；规范与现状一致；接口仍是 OpenAI 兼容，恢复本地部署时只需重新选型 | "代码不出部署方"在 MVP 中不成立；评测结论只代表 API 模型；恢复本地部署时要另选模型并重跑对照 |
| C. API 换 qwen3.8-flash，本地部署改为 Flash-Next | 保留本地部署 | 与 API 不一定同一模型；预览版；硬件约为现在的 5 倍；许可证对编程产品有限制；与作者"不想做本地部署"不符 |

## pi 的做法

不涉及。pi-ai 通过 `models.json` 接任意 OpenAI 兼容端点；隐式缓存不需要 pi-ai 发任何字段（本项目 compat 下不发 `cache_control` 与 `prompt_cache_key`，`openai-completions.js` 第 557–570 行），`usage.prompt_tokens_details.cached_tokens` 映射为 `cacheRead`。

## 决定

作者 2026-12-02 的决定：**方案 B**。

1. 开发、评测与产品默认的主模型改为百炼 `qwen3.8-flash`（北京端点），经 pi-ai 的 OpenAI 兼容接口调用，compat 与现在相同（`thinkingFormat: qwen`、`thinking_budget`）。
2. 本地主模型部署**暂停**：T13 中"租 GPU 部署同一主模型、对比本地与 API"一项暂停，恢复时重新选型并写新记录。proposal 的定位改为"MVP 使用云端模型 API；模型接口为 OpenAI 兼容，接入企业自有模型不在 MVP 内验证"。
3. Claude Code 对照组（020）改接同一个 `qwen3.8-flash`，经百炼 Anthropic 兼容接口；020 其余各条不变。
4. 版本锁定口径沿用 017：锁定模型 ID 与调用渠道，报告写明运行日期。
5. 计费按三项：未命中输入、命中输入、输出。评测配置的 `price` 增加命中单价，模型代理按 `cached_tokens` 分开计费与累计单题花费。
6. 冻结配置另建 `frozen-baseline-v2.yaml`（core 版、qwen3.8-flash），v1 不改。

### 参数（作者 2026-12-02："D1 用 26 万，D2、D3 按你的建议"）

- **D1 上下文上限**：`contextWindow` 与 020 第 4 条 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 都设 262,144（模型实际上限 1,000,000）。这个值在 Claude Code 中决定自动压缩何时触发；在本项目引擎中只用于判断失败是否属于上下文超长、从而不重试（`model-request-retry.ts` 第 37 行），**不截断请求**。open-athena 131k 组不压缩时峰值 p95 约 9.3 万、最大约 15 万，很少触顶。
- **D2 采样参数**：现在的 temperature 1.0 / top_p 0.95 出自 Qwen3.6 模型卡的 SWE-bench 脚注，对 qwen3.8-flash 没有出处。T24-S 第 1 步查 Qwen3.8-Flash-Next 模型卡与百炼文档；有 SWE 专用值就用它，没有就沿用 1.0 / 0.95 并在报告注明"无官方出处"。
- **D3 `maxTokens`**：沿用 8,192（模型上限 131,072），与 020 第 4 条一致。

## 理由

- 作者不再要求本地部署，"主模型必须能本地部署"这一选型前提随之暂停；在此前提下 qwen3.8-flash 在价格、缓存、窗口三项上都优于现用模型。
- 基线尚未跑，现在换不浪费评测预算；T24-S 开跑后再换，基线与噪声底要重跑。
- 压缩方案（设计输入 `2026-12-01-context-compaction-spine-refold-ace.md` 第 0 节）已按前缀缓存修订，与本决定一致。

## 后果

- **要改的规范**（确认后按此清单改，先规范后代码）：
  - proposal.md：第 13 行定位；R9（本地主模型部分暂停）；S8（"同一主模型本地部署与 API 版本对比"暂停）；第 5 节"硬件"（本地主模型部署的 GPU）、"模型"（第 142 行）；开放问题表第 158 行。
  - 015 状态行：注明"本地主模型"一行与"主模型须能本地部署"前提被 023 暂停；017 状态行：注明主模型被 023 取代；020 状态行：注明决定 2 与第 4 条中的模型由 023 修订。
  - design.md 3.11 及其他写明 Qwen3.6-35B-A3B 处；tasks.md T2 验收 10、T13、T24-S、T28；CLAUDE.md 开头"（接同一模型 Qwen3.6-35B-A3B）"。
- **要改的代码与配置**：`config/models.example.json` 增加 `qwen3.8-flash`；新建 core 版评测配置（T24-S 第 1 步原本就要新建）与 `frozen-baseline-v2.yaml`；评测配置 `price` 加命中单价、模型代理按 `cached_tokens` 计费；`scripts/t1-real-run.ts` 的模型 ID；`qwen3.6*.yaml` 与 v1 保留作历史记录。
- **已有材料**：2026-11-26 至 11-28 用 qwen3.6 的冒烟与第 1 题运行、open-athena / mercor 离线分析（Qwen3.6-35B-A3B 轨迹）保留，只作参考：行为规律可以借用，具体数字不代表 qwen3.8-flash。
- **报价**：T24-S 开跑前按新价格（含缓存命中）重报全部计划评测的累计预估及其占总预算（不到 100 美元）的百分比。
- **风险**：
  - API 无快照，平台可能静默更新模型；配对比较须在同一时段内跑完。
  - 隐式缓存"不保证命中"、保留时长"不确定"；实测只覆盖 2 秒间隔，agent 跑几分钟测试后能否命中，T24-S 从 `cacheRead` 统计。
  - Claude Code 接 qwen3.8-flash 只验证了单次请求；长任务中的思考块、并行工具调用在 T28 冒烟时验证（同 020 的风险条）。
  - 恢复本地部署时，Flash-Next 与 API 版不一定是同一模型，许可证对 AI 编程产品商用有限制，须另行评估。
