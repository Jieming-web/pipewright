# 压缩方案（Spine + ReFold + ACE）与离线分析的对齐、调研与待测清单

2026-12-01。输入：作者的设计输入 `docs/specs/design-inputs/2026-12-01-context-compaction-spine-refold-ace.md`（未纳入规范）。T24 顺序不变（T24-S → 关卡 G → T24-6）；本文只读分析，不改代码、不改规范。数字来自 `offline-compaction-report.md` 第 1、2 节和本文第 2 节的脚本；调研结论附来源。

## 1. Task 5–7 分别检验方案里的哪一条

| 分析 | 检验方案里的哪条假设 | 口径 | 不能回答什么 |
|---|---|---|---|
| Task 5 `duplicate_outputs` | 第 3 节"重复工具输出用引用替代"（ReFold 去重）：重复材料多到值得做 | **按内容 hash**：模型看到的工具输出（shown）全文相同才算重复，不按路径（文件改过再读，内容变了）。可省 = 后出现那份的 token − 引用占位的 token，按 Task 4 类型分列；"同路径不同内容"只作参考 | 部分重叠（同一文件不同行段）不计；mercor 的终端回显带提示符与整屏重画，精确 hash 会低估 |
| Task 5 `lookbacks` | 第 3 节 `read_history`：agent 回头用前面内容的频率，估算取回工具会被调用多频繁 | 后面的步引用此前输出里的长字符串（报错、路径、行号，Review Focus 3）或重读同一内容，按回看间隔（隔了多少步）出分布，供按不同折叠位置换算 | 只是"需求"的上界代理：真实调用率取决于模型是否会用这个工具（T28 测） |
| Task 6 `attribute` | 第 1.1 节"长时任务，一定会经过多次压缩"背后的收益上限：失败里有多少和上下文过长有关 | 每条失败轨迹只归一类（窗口撑爆 → 超时 → 后期退化 → 其他），抽 5 条给作者核对 | 不能说明压缩后能救回多少题 |
| Task 7 `fold_loss_eval` | 第 2 节 Spine 折叠：在某些位置折叠后，被折掉的内容后面还会不会用到（即 close 时的 `memory` 需要带上什么） | **检验的是"在这些位置折叠会丢什么"，不是检验 Spine 本身**：B 的阶段是从 bash 命令推断的，不等于 Spine 运行时由 agent 自己声明的分支边界。边界规则可换，冻结小样本 + sha256 | agent 实际怎么开关分支、memory 写得好不好，只能真跑（第 4 节） |

## 2. 方案和现有数据：哪些有支持，哪些有冲突

### 有数据支持

- **去重和"读文件"是对的靶子。** 工具输出 token 的 43.1% 来自读文件（131k 组，n=8,602 步），搜索 15.7%，编辑只有 1.5%（报告 2 节）。去重能省多少等 Task 5；ReFold 论文附录 E（Qwen3.6-27B，Verified）单开去重每题 token 降 33%。
- **"保留活动任务细节"代价不大的那部分成立**：修改阶段只占 1.5% 的工具 token，改代码本身很省。
- **"超长日志兜底"在工具层已有上限**：我们的 bash 输出截在 30,000 字符（`packages/engine-runner/src/tools/bash.ts:10`），read 截在 2,000 行 / 50KB（`read.ts:6-7`）。open-athena 单次工具输出 p95 约 1.45k token、max 约 1.07 万（截在 1 万字符）。"一份日志数万行"在进上下文前就被截了，兜底的"程序化提取、外置"大部分已由工具上限承担。
- **3.15.11 的"任务进度"和 Spine 的任务树天然对应**：Spine 的 open/close 记录就是任务进度的结构化来源。

### 和数据有冲突

1. **"这是一个长时任务，整个过程一定会经过多次上下文压缩"在 Verified 上不成立。** open-athena 131k 组（498 条，去掉回传思考）最终上下文 p50/p95/max = 36,935 / 81,218 / 128,312，**没有一条超过 131,072**；我们的窗口是 262,144。按阈值看（本节脚本见文末）：

   | 触发阈值 | 会触发的轨迹 | 超过阈值的请求 | 这些请求占全部输入 token |
   |---|---|---|---|
   | 32,768 | 291 / 498 | 30.8% | 58.5% |
   | 49,152 | 145 / 498 | 12.9% | 31.6% |
   | 65,536 | 63 / 498 | 5.1% | 15.2% |
   | 98,304 | 10 / 498 | 0.5% | 2.1% |

   也就是说，在 dev-v1（Verified 子集）上，按超预算触发的压缩多数题不会发生，T28 在 dev-v1 上**测不出压缩对成功率的影响**，只能测成本；要看效果得用长任务（mercor TB2.1：>65k 的 69/267 条，>131k 的 36 条；Spine 论文用的也是 SWE-Milestone、ProgramBench 这类长程基准）。
2. **"按任务状态折叠、不按新旧"与实际工作形态不太对得上。** 从 bash 推断的阶段，片段长度 p50 = 1 步，每条轨迹阶段切换 p50 = 26 次，"修改 → 定位 → 验证"出现 774 次（Task 4 实现说明）。真实修复不是方案 1.3 节那样整齐的四段，而是反复交错。推断阶段 ≠ agent 声明的分支，但它说明：如果 agent 把分支开得细，开关的开销大；开得粗，定位阶段（61.5% 的工具 token）会长期是"活动分支"，Spine 折不到它，压力落回兜底策略。
3. **前缀缓存这条约束在我们当前的模型服务上不存在，但部署后会存在。** 百炼对 `qwen3.6-35b-a3b` 不支持上下文缓存（第 3.3 节），我们真跑的 93 次调用 `cacheRead` 全是 0。所以**现在每次重发都按全价计费**，越早折叠越省钱，缓存不是约束；但 018 的企业服务器部署（自建推理服务，例如 vLLM 的前缀缓存）下缓存会生效，那时 ReFold 的"分批改写"（每 3 步前移一次边界，命中率 87% vs 每步改写 51%）和 Spine 的"只替换活动分支之后的后缀"才有意义。方案里应把它写成"部署形态相关的约束"，并让触发方式可配置。

## 3. 调研

### 3.1 Spine 的 Pi 包

- 论文写的是 `pi install npm:@spinejit/pi-spinejit`；仓库 https://github.com/GhabiX/spine-plugin，**许可证 Apache-2.0**（不是 MIT），最近推送 2026-11-28；npm 最新 0.1.8（2026-11-24）。
- 接口：工具 `spine_open`、`spine_close`（参数 `memory`）、`spine_next`（`closed_memory`、`next_summary`，关当前开兄弟）、`spine_spawn`（`packages/sdk/src/host/tools.ts`、`packages/sdk/src/protocol.ts:154-155`）。**每次 close 都折叠**，论文没有"超预算才折"。方案里引用的三句提示词不在论文里，出自仓库 `packages/sdk/spine.toml` 的 `[prompt].jit`，原文一致。
- 接入方式：它是 **pi-coding-agent 的 extension**（`registerTool`、`context` 钩子整体替换 messages、`before_agent_start` 追加系统提示、`session_before_compact` 接管压缩、大量用 `ctx.sessionManager`）；peerDependencies 要 `@earendil-works/pi-coding-agent: "*"`；核心是一个 1.27MB 的 Rust 编译 WASM。
- 兼容性：它引用的符号在本地 pi-coding-agent 1.5.1 的类型声明里都在，仓库 CI 矩阵也有 1.5.1（运行结果未看）。**但我们不用 pi-coding-agent 的 Harness 和 SessionManager**（018 决定 6），所以不能直接接；`spine-sdk` 本身不依赖 pi，但宿主协议（归档、所有权声明、压缩屏障）较重，且核心是 WASM 黑盒。
- **评估：自己实现**，语义和提示词参考 `spine.toml`（借用提示词要保留 Apache-2.0 署名与许可声明）。三个工具 + 在 pi-agent-core 的 `transformContext`（`dist/agent.d.ts`、`dist/types.d.ts:188`）里把已关闭分支换成 memory、只改后缀；粗估几百行 TS 加测试。
- 论文的评测：Pi 上用 Qwen 3.8 27B（本地 vLLM），SWE-Milestone 8/98 → 14/98，ProgramBench 平均通过率 56.28% → 58.71%；**协议遵守率没有报告**（最接近的是 72.6% 的请求处在深度 > 1 的分支里、224 次 close 中 223 次之后输入变短）；没有缓存命中率实测。

### 3.2 ReFold 论文要点（对方案的修正）

- ReFold 的折叠范围**由模型决定**（每步输出 `STALE`），程序只接受最近 k 步内的索引；一行注记由程序拼（不调模型）。方案"不需要再让模型判断折叠范围"只借了它的引用与取回，这一点要写明。
- 取回：模型发 `restore <step>`（当作 bash 命令，harness 拦截），原文**追加到上下文末尾、不改前缀**。
- 去重：按全文比较（论文没提 hash，等价于内容 hash），**保留第一次出现、替换后面的**，存根带路径和行号范围。这与作者"按内容 hash、不按路径"一致，且只改新追加的内容，天然不破坏前缀缓存。
- 缓存是明确约束：边界每 k=3 步前移一次；命中率每步改写 51%、分批 87%、不压缩 84%；估算成本降 18–45%。
- 模型含 **Qwen3.6-35B-A3B**（vLLM），基准含 Verified、Pro、TB 2.1 各 50 题；restore 的调用频率没报告；代码"will release"，暂无仓库。

### 3.3 百炼缓存与我们的事件记录

- 百炼有隐式缓存（自动，命中约按输入价 20%）和显式缓存（`cache_control: {"type":"ephemeral"}`，写入 125%、命中 10%、5 分钟有效），最小 1024 token（https://help.aliyun.com/zh/model-studio/context-cache ，页面更新日期为空）。
- **`qwen3.6-35b-a3b` 不在支持列表里，其模型页能力表"上下文缓存"一栏写"不支持"**（https://help.aliyun.com/zh/model-studio/qwen3-6-35b-a3b）。单价：输入 1.8 元 / 百万 token，输出 10.8 元 / 百万 token。
- 我们的事件里有缓存字段：`packages/engine-protocol/src/agent-events.ts:31` 的 usage 含 `cacheRead`、`cacheWrite`，由 pi-ai 从 `prompt_tokens_details.cached_tokens` 映射（pi-ai `openai-completions.js:1161`）。在我们的 compat 配置下 pi-ai 不发 `cache_control` 也不发 `prompt_cache_key`。实测 `eval/traces/2026-11-28-astropy-13579-qwen3.6-cap100` 的 93 次调用 `cacheRead` 全为 0，与"模型不支持"一致。
- 推论：在百炼上跑 T28，所有成本差异都按全价算；若为了缓存改用 qwen3.6-plus/flash，就不再是 020 约定的同一模型。

## 4. 只能真跑才能验证的点（T28 待测清单）

| # | 待测 | 怎么量 | 依赖 |
|---|---|---|---|
| 1 | **Spine 协议遵守率** | 实质性工具调用落在已打开分支内的比例；分支正常 close 的比例（vs 到结束仍未关 / 被 harness 强制关）；分支深度与每条轨迹开关次数；新工具的格式错误率 | 事件里记录 open/close |
| 2 | **close 时 memory 是否带上后面用到的关键信息** | 用 Task 7 的引用检测：被折叠分支里、后面被引用的字符串有多少出现在 memory 里；不在的再看是否靠 read_history 取回；需要语义判断的用 LLM 评判，先按人工标注算 Cohen's κ 校准 | Task 7 检测器 |
| 3 | **read_history 实际调用率** | 每题调用次数、取回内容之后是否被用到（精度）、"需要但没取"（重跑命令再现已折叠内容）的次数；对照 Task 5 的回看需求上界 | — |
| 4 | **消融顺序** | 基线（T24-S：core + 全套工具、不压缩）→ +去重 → +Spine 折叠 → +ReFold 取回 → +ACE（ACE 不进 T24）。每一步逐题配对（McNemar / 配对 bootstrap，报 Δ 与 CI），翻转数对照 T24-S 噪声底 | T24-S 噪声底定重复次数 |
| 5 | **压缩是否真的发生** | 每个任务的触发次数、折叠次数；按"是否触发"分层报成功率。dev-v1 上多数题可能不触发（第 2 节），效果要在长任务上测（hard-v1 候选或长程基准，换任务集须先改规范） | 任务集决定 |
| 6 | **成本与开销** | 每题输入 / 输出 token、按 1.8 / 10.8 元计的成本；分支工具与 memory 自身增加的 token 和轮数；部署到自建推理后再测缓存命中率（`cacheRead`） | — |
| 7 | **ACE（以后）** | 手册只能从积累段（dev）学，在 held-out / 测试段上冻结；测试段的任何内容不进入 Reflector / Curator 的输入。tasks.md 里 T30 的经验实验集（django 题按时间分积累段 / 测试段）已有同样的隔离规则，可直接复用 | T30 |

## 5. 对方案本身的意见（直说）

1. **第 1.1 节的前提要改。** "一定会经过多次压缩"在 Verified + 262k 窗口下不成立（第 2 节表）。建议改成"长程任务会触发多次压缩；短任务上压缩主要影响成本"，并明确 T28 用什么任务测效果。否则 dev-v1 上的"无差异"会被误读为方案无效。
2. **Spine 每次 close 都折，和"先尽量完整保留"的设计哲学矛盾。** 第 2 节说"尽可能对正在进行的任务细节保留，先尝试完整保留"，而 Spine 论文是每次 close 都折。在百炼（无缓存、全价）上早折更省钱，但会提前丢信息。建议把触发方式做成配置（每次 close 折 / 超预算才折），由消融第 4 项决定，不在设计里先定。
3. **这和现行规范 3.15.11 是两种思路，需要一份决策记录。** 3.15.11 的 MVP 是"不回传思考 + 按新旧遮蔽旧工具输出（占位符写明怎样重新读取）+ 保留任务进度"，#17 的参数是 `maskThresholdTokens`、`keepRecentToolResults`。方案说"和最近 N 轮保留不一样"，就是在改 3.15.11 的核心规则。建议：遮蔽 + 去重作为 T24-6 的第一步（对应方案的兜底层，也是消融的第一档），Spine 折叠作为下一档；采纳前按第 4 节变更流程写决策记录。
4. **小模型的协议遵守是最大风险，而论文没报。** Spine 论文没有报告分支内工作比例和正常关闭率，Qwen 结果来自 27B 稠密模型（8/98 → 14/98，样本小）。我们的 35B-A3B 激活参数只有约 3B，open-athena 里格式错误的调用已有 141 次（131k 组）。新增 3–4 个必须正确调用的工具，可能先带来格式错误和漏关分支。建议 T24-6 之前先做一个小规模协议遵守探针（几道题，只看第 4 节第 1 项）。
5. **记录编号要有来源。** `read_history(record_ids)` 依赖"每条消息都有记录编号"。按 design，会话文件由后端写，运行器侧能稳定拿到的是事件的 `seq`。需要在契约里定：引用用什么编号、运行器怎么在不依赖后端的情况下取回原文。
6. **ACE 不是新组件，要落到已有的两条路之一。** 规范已经区分：长期记忆是在线、自动生效（009、3.15.12）；自我改进是离线、经人工审核（013、3.17.1），T30 的 Trace2Skill 也走这条。ACE 的 Curator 在线自动改手册，归长期记忆那条，要过 3.15.10 的中毒测试；走审核才算 013 意义上的自我改进。方案里"可以算成 RSI"的说法，按项目自己的定义需要先说清走哪条路。
7. **公开仓库提醒。** 存档原文里有一处个人信息，作者 2026-12-01 要求删去，已删。

## 6. 未核实

- Spine 包在 pi 1.5.1 上的 CI 是否跑通；extension 全文；类型签名是否一致。
- ReFold 的 restore 调用频率、代码仓库。
- 百炼两个文档页的更新日期（字段为空）；没有发请求实测显式缓存。
- open-athena 的 mini-swe-agent 与我们的引擎不同，第 2 节阈值表只能说明"这类题的上下文规模"，不是我们引擎的实际触发率。

第 2 节阈值表的计算（只读）：

```bash
python3 -I - <<'EOF'
import sys; sys.path.insert(0, "scripts/offline-compaction")
import growth
series, _ = growth.load_oa(growth.OA_DIR / "131k-16k-no-summary.jsonl")
steps = [x for s in series for x in s]; tot = sum(x["prompt_no_reasoning"] for x in steps)
for t in (32768, 49152, 65536, 98304):
    over = [x["prompt_no_reasoning"] for x in steps if x["prompt_no_reasoning"] > t]
    print(t, sum(any(x["prompt_no_reasoning"] > t for x in s) for s in series), len(over) / len(steps), sum(over) / tot)
EOF
```
