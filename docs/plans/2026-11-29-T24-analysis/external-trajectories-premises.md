# 外部轨迹离线压缩分析：第一步前提核查记录

2026-11-30。服务于 T24 关卡 G 第 3 步（离线压缩分析）；计划 `docs/plans/2026-11-30-T24-G-offline-compaction-data.md`。只读外部数据，不调用模型、不花钱。

## 数据与复现

| 数据 | 版本 | 用途 | 规模 |
|---|---|---|---|
| open-athena SWE-bench Verified 压缩消融，Qwen3.6-35B-A3B，mini-swe-agent 2.1.0（只有 bash；工具输出 ≥1 万字符截首尾各 5000，见其 mini.yaml 的 `observation_template`） | revision `21991381`，只取 131k、65k 两个"不摘要"组 | 定 #17 压缩参数（任务类型最接近） | 131k：499 题 / 503 条轨迹；65k：500 题 / 509 条 |
| mercor ApexAgentsRecipe TB2.1，`Qwen3p6-35B_untrained_traces`（Terminus 2，按键进 tmux） | revision `82235a7a` | 长程补充：>13 万 token、撑爆窗口、折叠丢信息 | 89 题 × 3 次 = 267 条 |

```bash
python3 -I scripts/offline-compaction/fetch_data.py            # 下载并按 sha256 校验到 eval/.cache/external/
python3 -I scripts/offline-compaction/check_premises.py         # 两个 open-athena 组的前提统计（JSON）；Verified id 缺省取同目录 swebench_verified_ids.txt
python3 -I scripts/offline-compaction/diagnose_anomalies.py     # 多 attempt、api_calls 不一致、负增量、思考是否回传（缺省 131k 组）
python3 -I scripts/offline-compaction/overhead_error.py         # 用 usage 拆工具输出 token 的误差
python3 -I scripts/offline-compaction/length_check.py [arm.jsonl] # 最终上下文长度与步数（缺省 131k 组）
python3 -I scripts/offline-compaction/mercor_index_stats.py     # mercor 索引：长度、压缩次数、标签
python3 -I scripts/offline-compaction/mercor_traj_check.py <traj.json>...   # mercor 单条：call_log、残差、存储是否完整
```

## 结论（数字均由上面脚本算出）

**open-athena（131k 组为主，65k 组对照）**

1. **usage 覆盖 100%**：131k 组 36,394/36,394 条 assistant 消息带 `prompt_tokens`/`completion_tokens`/`reasoning_tokens`；65k 组 34,354/34,354。
2. **用 usage 拆工具输出 token，误差约 15 token/步（推断：取 p90 − p50）**：两次请求之间恰好一条 ≤80 字符工具输出的 5,405 步上，"增量 − 上一步 completion" p10/p50/p90 = 33/33/46（`overhead_error.py`；`check_premises.py` 的 `tiny_*` 字段同一口径，n 相同）。按字符估算（2k–10k 字符的 5,617 条输出）每 token 2.72–4.43 字符（p10–p90），误差约 ±25%，所以不用 tokenizer 重数。
3. **内容完整**：未截断的工具输出 `content` 与 `raw_output` 逐字一致（131k：35,332/35,332；65k：33,355/33,356，1 条不一致未查原因）。
4. **标签**：每行 `reward` 0/1，`task_name` 即 SWE-bench instance_id（499/499、500/500 在 Verified 中，对照 `scripts/offline-compaction/swebench_verified_ids.txt`，即 `SWE-bench/SWE-bench_Verified` revision `78f471bf` 的 500 个 id）。131k：339 成功 / 160 失败；65k：325 / 175。`exit_status=ContextLimit` 131k 组 6 次、65k 组 88 次；`AgentTimeoutError` 131k 组 4 次。
5. **截断可识别**：内容含 `"elided_chars"` 与 `Output too long.`；131k 组 569/35,901 条（1.6%）、312/503 条轨迹；65k 组 577/33,933（1.7%）、342/509 条。被截断的 `raw_output` 全文都在（均 ≥1 万字符）。极端值：sphinx-9320 一条原文 553,406,482 字符。
6. **思考内容会回传**：工具输出极短时"增量 − completion"恒约 33，与上一步思考 20 / 437 / 1,117 token 无关（n=3,713 / 261 / 7）。百炼默认丢弃回传思考，第二步须同时报"含思考 / 不含思考"两套。
7. **负增量 131 次（0.37%）全部紧跟格式错误的 user 消息**；推断为 Qwen3 chat template 只保留最后一条 user 消息之后的思考（未核实模板源码）。第二步单独处理这些步。
8. **一行多 attempt**：131k 组 1 题（sklearn-25232，5 次）、65k 组 3 题；评分对应哪次不明，逐题分析时剔除。`api_calls` 比 assistant 消息多的 133 条轨迹（131k 组差额合计 147）：141 来自格式错误的调用，其余 6 来自 6 条 `ContextLimit` 轨迹最后那次失败的请求（65k 组有 88 条属后一种）；不影响分析。
9. **Verified 轨迹并不"短"**（131k 组，单 attempt 498 条）：最终上下文去掉回传思考 p50/p90/p95/max = 36,935/72,924/81,218/128,312；模型请求数 p50/p95/max = 66/143/225；超过 65,536 的 63/498 条（12.7%），超过 131,072 的 0 条。65k 组（单 attempt 497 条）去思考后 p50/p95/max = 37,495/64,046/65,408，即触顶 65k 窗口（与 88 次 `ContextLimit` 一致）。

**mercor（267 条）**

10. **长度**：单条最大 prompt p50/p90/p95/max = 25,124/162,098/195,003/261,793；>65k 69 条、>131k 36 条、>262,144 0 条；`compaction_count` 全为 0。`final_score` 1/0/空（出错）= 119/145/3；25/89 题 3 次结果不一致。
11. **每次请求的 usage 在 `usage_metrics.call_log`**（2 条抽样：call_log 条数 = assistant 消息数，125/125、25/25）。最长那条（最大 prompt 261,793）第 113 次与第 115–124 次调用（共 11 次）`prompt_tokens=0`，推断为接近窗口后的失败调用。
12. **思考只记 token、不存原文**：存储消息字符数 / 最大 prompt = 1.33（长）与 2.10（中位），而 open-athena 工具输出约 3.58 字符/token（第 2 条的 p50）；增量 ≈ 上一步 completion（含思考）+ 工具输出。只能分析可见文本。
13. 工具输出最长 7,522 字符、无截断标记（2 条抽样）；是否被 Terminus 2 截断未核实。

## 受哪些因素影响（第二步报告逐条标注）

- open-athena 只有 bash 一个工具、输出截在 1 万字符；mercor 是按键进终端，没有读文件/编辑/搜索工具。工具类型与阶段都只能从命令文本推断。
- 两份数据都回传思考内容，而百炼默认丢弃；思考 token 数逐步可得，可精确扣除。
- 我们的窗口是 262,144 token（`config/models.local.json`），open-athena 最大 131,072，"撑爆窗口"类失败用它会高估。
- 每题单次（open-athena）或 3 次（mercor）运行，不能代替我们自己的噪声底（T24-S）。

## 更正（2026-11-30 追加）

- **第 12 条"增量 ≈ 上一步 completion（含思考）+ 工具输出"不成立。** 当时只看了 2 条抽样，且中位长度那条的残差已经是 −70。用全部 263 条有模型请求的 mercor 轨迹、11,075 对相邻成功调用重算：增量 − completion − 工具输出 p10/p50/p90 = −932/−76/67；增量 − 可见输出（`user_output_tokens` + `tool_call_input_tokens`）− 工具输出 = 38/88/330。即思考内容基本**不**整段回传（p90 的 330 可能是部分保留或计数口径差异，未查明）。因此 mercor 的上下文长度只有"按实际发送"一套口径，"不含思考"无需也无法逐步扣除。发现者：第二步 Task 3（`scripts/offline-compaction/growth.py` 的 `mercor_residuals`），已由会话主 agent 独立复算一致。
- 第 12 条后半句"只能分析可见文本"仍成立（消息里不存思考原文）。
- （2026-12-01 追加）上一条的残差把 69 步"回复解析失败、只有框架报错"的 tool 消息也算作工具输出；剔除后 n=11,006，p10/p50/p90 = −913/−75/68，"减可见输出" 39/88/331，结论不变。
