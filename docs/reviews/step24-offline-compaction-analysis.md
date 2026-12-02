# 实现说明：外部轨迹离线压缩分析（第二步）

计划：`docs/plans/2026-11-30-T24-G-offline-compaction-analysis.md`。在 worktree `.claude/worktrees/step-24-offline`、分支 `step-24-offline` 上执行，每个小任务由新的子 agent 实现，主会话审查。只追加，不改正文。

## Task 3：上下文增长与单次输出长度（2026-11-30）

提交：2941a18（实现）、c014a6b（更正第一步记录第 12 条）、770d508（审查返修）。

### 与计划的偏差（待作者确认）

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. 新增 `mercor_series(traj)`（计划接口只有 `step_series(messages)`） | mercor 的 token 用量在 `call_log` 里而不在消息里；两者输出同一组字段 | 提议人：AI；确认人：待作者确认 | 无 |
| 2. 每步工具 token 的口径：open-athena = 下一次 prompt − 本次 prompt − 本次 completion，**含**约 33 token 的消息包装（包装也占上下文）；mercor 直接用 `call_log` 的 `tool_call_output_tokens`（推断不含包装）。shown 字符：open-athena 去掉 JSON 包装；mercor 含终端前缀 | 两份数据可得的字段不同；报告 1 节已写明 1,455 vs 2,008 混用了口径 | 提议人：AI；确认人：待作者确认 | 两份数据的工具输出 token 不可直接比 |
| 3. mercor 不报"不含思考"（记 None），只报"按实际发送"，违背计划 Global Constraints"两套都报" | 全部 263 条、11,075 对相邻调用：增量 − completion − 工具输出 p10/p50/p90 = −932/−76/67，思考基本未整段回传，无从也无需扣除（第一步记录末尾的更正，主会话独立复算一致） | 提议人：AI；确认人：待作者确认 | mercor 的长度应与 open-athena"不含思考"列对比 |
| 4. 每条轨迹的最后一步、格式错误后的步不计每步工具 token（131k 145 步、65k 266 步）；mercor 448 次失败调用不计 token 但计步数，4 个无模型请求的文件排除（n=263） | 最后一步没有下一次 prompt 可求差；格式错误后的增量含思考清除，不是工具输出 | 提议人：AI；确认人：待作者确认 | p99/max 略偏低：漏掉了把窗口撑爆的那次输出（65k 88 条；mercor 223 次成功的最后调用，`tool_call_output_tokens` 最大 3,495） |
| 5. shown 字符在 `output` 为空时改计 `exception_info`（两组各 94 条 30 秒超时）；`output` 非空且带 `exception_info` 的（131k 18 条、65k 9 条）仍只计 `output` | 模型看得到超时报错文本 | 提议人：审查；确认人：待作者确认 | 131k shown p50/p95 478→479、4,424→4,427 |

### 待作者决定

- mercor 成功调用之后有 953 条 tool 消息其实是框架的解析报错（"Previous response had parsing errors"），目前算进了 mercor 的工具输出 shown 与 token。剔除还是保留？报告已注明"影响未评估"。

### 审查与返修

规格+质量审查（复算 20 余个数字，全部一致；与 `length_check.lengths()` 逐条比对 498/498、497/497 相等）与 ponytail-review（Ship）各一次。返修 770d508：mercor 改标"按实际发送（思考基本未回传）"并放到"不含思考"列旁（Important）；`peak_prompt_no_reasoning_over` 在无数据时为 None（ponytail）；截断按标记计（65k 565→564）；超时输出计 `exception_info` 字符；报告补最后一步不计的影响、两份数据包装口径差异、峰值≠最终的实测条数（不含思考 7/5，含思考 116/108）、completion 与思考是独立分位数、mercor 约 8k 字符上限的证据（shown 恰为 8,065 的 207 次、8,064 的 42 次，Terminus 源码未查）。新测试 3 个先 RED（`3 failed, 8 passed`）后 GREEN。

### 验证

- `eval/.venv/bin/python -m pytest eval/tests -q -p no:cacheprovider -k offline_compaction` → 25 passed, 257 deselected（主会话复跑一致）。
- 报告第 1 节数字与返修后 `growth.py` 输出逐项一致（子 agent 核对；主会话抽查 564 与 mercor 标注）。

### 作者确认（2026-12-01 追加）

- 偏差 1–5：作者 2026-12-01："五处偏差都确认，953 条剔除，推送后开始 Task 4"。上表"确认人"一栏读作作者（2026-12-01）。
- 953 条：按作者"剔除"执行时实测发现，953 = 69 条以 "Previous response had parsing errors" 开头（回复解析失败，命令没执行）+ 884 条以 "Previous response had warnings" 开头（884 条全部后接真实终端输出）。上面"待作者决定"一条把两类都说成解析报错，是描述错误（发现者：会话主 agent）。按作者给的理由"不是工具真正返回的内容"，只剔除 69 条，884 条保留，**待作者确认**。另有 443 条解析报错在失败调用之后，原本就不计。
- 剔除后 mercor：工具输出 n 11,117 → 11,048，token p50/p95/p99 349/2,008/3,379 → 352/2,020/3,383，shown p50/p95 1,082/5,640 → 1,095/5,662；残差 n 11,075 → 11,006，p10/p50/p90 −932/−76/67 → −913/−75/68，"减可见输出" 38/88/330 → 39/88/331。报告第 1 节已同步。新测试 `test_mercor_parse_error_after_ok_call_is_not_tool_output` 先 RED（`1 failed, 25 passed`）后 GREEN（`26 passed`）。
- Task 7 加冻结小样本：作者 2026-12-01："同意冻结小样本，继续"。计划 Task 7 已改。

## Task 4：token 去向与阶段（2026-12-01）

提交：798a83a（实现）、aea989e（审查返修）。脚本 `scripts/offline-compaction/token_breakdown.py`，报告第 2 节。

### 与计划的偏差（待作者确认）

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. 复合命令按最后一个实际执行的程序分类，跳过 `cd`/`export`/`source`/`echo`/`rm`/`mkdir`/`touch` 前缀与管道尾部过滤器（`head`/`tail`/`wc`/`sort`/`uniq`，`grep` 作过滤器时）；`\|\|` 右侧当兜底 | 计划 Review Focus 1 只说"按最后一个"，`pytest x \| tail` 按字面会分成 tail | 提议人：AI（主会话裁定 + 实现者细化）；确认人：待作者确认 | 抽查误分 open-athena 2/50（实现者）、1–3/40（审查） |
| 2. 实现者自定细节：`cat f \| grep x` 算 search；`cp`/`mv` 算 edit；写进文件再运行的 `test_*.py` 算 run_other；一步多个调用按换行合并后取最后一条；`python -m django test` 算 run_test；`apt-cache`/`dpkg` 算 inspect_env；`find -exec sed -i` 算 edit | 规则未覆盖，按数据里常见用法定 | 提议人：AI；确认人：待作者确认 | 小 |
| 3. mercor 只报类型、不报阶段；命令从终端回显的提示符行与 "> " 续行还原，160 字符整行接下一行 | 存下的 assistant 消息里没有按键；`command_history` 只有首行且不按步对齐；TB 不是修 bug 流程 | 提议人：AI；确认人：待作者确认 | 能分类的覆盖 73.6% tool token；抽查误分 7/25；未分类部分主要是等待/轮询，run_other 被低估 |
| 4. `growth.load_oa` 加 `fn` 参数（缺省 `step_series`） | 复用多 attempt 剔除规则 | 提议人：AI；确认人：会话主 agent 看过 | 无 |

### 待作者决定（Task 7 开工前）

- **阶段边界不宜直接作折叠边界**：131k 组 498 条轨迹共 14,981 个阶段片段，片段长度 p50 = 1 步、每条轨迹切换 p50 = 26 次；"修改 → 定位 → 验证"出现 774 次（改完后查看改动被记为定位）。可选：只在"第一次真正改源码"等粗边界折叠，或在 Task 7 里合并、平滑短片段（不改 `phase()`）。
- **"假编辑"**：写 `/tmp` 脚本、`test_*`/`repro*` 复现文件、`.bak` 也算 edit，把"复现 → 验证"分界提前。文件名启发式粗估：126/498 条、532 步、177,129 token；复现 7.8% → 约 9.0%，验证 29.2% → 约 28.0%。
- 抽查脚本是否提交（目前在会话临时目录，2.4 节已注明只能按方法与种子重做）。

### 审查与返修

规格+质量审查一次（返修后通过：报告第 2 节数字全部复算一致；变异 11 种中 10 种被抓住，M11 反斜杠转义未被抓住，已补用例）。返修 aea989e：mercor 160 列换行接回（163 个有 token 的步分类改变）、`find -exec sed -i` 算 edit、转义用例、报告补"假编辑"与"未分类偏向"、两句推断标注。ponytail-review 一次：Ship，可选精简约 5 行，未采纳（见账本 deferred）。`find -exec sed -i` 在 131k 组的条数三处统计不一（审查 4、实现者 2 步、主会话正则 1 条），影响 ≤ 4 步，未追查。

### 验证

- `PYTHONDONTWRITEBYTECODE=1 eval/.venv/bin/python -m pytest eval/tests -q -p no:cacheprovider -k offline_compaction` → 78 passed, 257 deselected（主会话复跑）。

### Task 4 作者确认（2026-12-02 追加）

- 偏差 1–4：作者 2026-12-02："确认"。上表"确认人"一栏读作作者（2026-12-02）。计划 Task 4 已勾选。
- 仍待作者决定（不影响 Task 4 勾选）：884 条 "Previous response had warnings" 是否保留（Task 3 追加记录）；"假编辑"规则；抽查脚本是否提交；Task 7 的折叠边界（缓存模拟 `cache_sim.py` 暂用"短于 3 步的片段并入前一段"，Task 7 开工前定）。
