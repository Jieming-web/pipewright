# 关卡 G 第 3 步前置（第二步）：外部轨迹离线压缩分析 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 本项目覆盖规则：每个小任务做完 → 审查 → ponytail-review → 停下等作者。全部在 worktree `.claude/worktrees/step-24-offline`、分支 `step-24-offline` 上做，不碰主目录。

**Goal:** 在两份外部轨迹上回答"压缩参数怎么定、预期收益多大、哪种折法会丢信息"，给出 #17 压缩参数与 T28 样本量的具体建议，并把"折叠丢信息检查"做成以后改折叠策略时可重复运行的离线回归。

**Architecture:** 每项分析一个只读脚本，放 `scripts/offline-compaction/`，默认读 `eval/.cache/external/`（`fetch_data.py` 获取），输出 JSON 到 stdout；纯函数部分用 `eval/tests/fixtures/offline-compaction/` 的合成样本测试。open-athena 用 131k 不摘要组为主、65k 组对照；mercor 只做可见文本能回答的项。所有数字由脚本算出并注明轨迹条数。

**Tech Stack:** Python 3 标准库（`python3 -I`），worktree 内的 `eval/.venv` 跑 pytest。

**Spec / 依据:** 作者 2026-11-30 粘贴的第二步要求（7 项 + 产出 + 注意事项）；第一步记录 `docs/plans/2026-11-29-T24-analysis/external-trajectories-premises.md`；T24 计划关卡 G Step 3、待决 #17。

## Global Constraints

- 只读外部数据，不调用模型、不花钱；不改原始数据；分析输出不写进数据目录。
- 每个数字注明样本量；"含思考 / 不含思考"两套都报（百炼丢弃回传思考）；Verified 阶段、工具类型是从 bash 命令推断的，mercor 只有可见文本，报告逐条标注受哪些因素影响。
- 多 attempt 行剔除；`prompt_tokens=0` 的失败调用与格式错误后的负增量步单独处理（第一步记录第 7、8、11 条）。
- 提交 `类型(step24): 说明`，只在 `step-24-offline` 本地提交；推送须作者同意。

## Review Focus

1. 命令分类规则把复合命令（`cd x && python -m pytest ...`、管道）分错类：按最后一个实际执行的程序分类，测试覆盖 `&&`、`|`、`;`。
2. 去重把"内容相同但文件已被修改后重读"算成可省：重读前若同一文件被 edit/sed -i/写入过，不计为可去重。
3. 折叠边界后引用检测把通用词（`self`、`test`、`error`）算作引用：只计长度 ≥ 8 且在折叠段之外此前未出现的字符串、路径、行号。
4. 失败归因把"窗口撑爆"与"后期退化"重复计数：每条失败轨迹只归一类，规则有先后。
5. 思考 token 扣除与第一步 `length_check.lengths()` 不一致：复用同一规则（最后一条 user 之后保留）。

---

### Task 3：上下文增长与单次输出长度（第二步第 2、7 项）

**Files:** Create `scripts/offline-compaction/growth.py`、`eval/tests/test_offline_compaction_growth.py`。
**Interfaces:** `step_series(traj_messages) -> list[dict]`（每次请求：`prompt`、`prompt_no_reasoning`、`completion`、`reasoning`、`tool_tokens`、`tool_chars_shown`、`tool_chars_raw`）；`summarize(series_list) -> dict`（最终上下文 p50/p95/max 两套口径、步数分布、单次工具输出 token 与字符 p50/p95/p99/max，shown 与 raw 分开）。
- [x] Step 1：合成样本测试（扣思考与 `length_check` 一致；截断输出 shown=1 万字符、raw=原长；失败调用与负增量步不计入工具 token）→ RED。
- [x] Step 2：实现 → GREEN；真实数据：open-athena 两组、mercor 267 条。
- [x] Step 3：报告草稿一节（数字 + 样本量 + 影响因素）；提交 `feat(step24): 上下文增长与工具输出长度分析`。
  - 完成（2026-12-01，作者确认偏差 1–5）：`eval/.venv/bin/python -m pytest eval/tests -q -p no:cacheprovider -k offline_compaction` → 26 passed。

### Task 4：token 去向与阶段（第 3 项）

**Files:** Create `scripts/offline-compaction/token_breakdown.py`、测试。
**Interfaces:** `classify(command: str) -> str`（`read_file` / `search` / `run_test` / `edit` / `run_other` / `inspect_env`，复合命令按 Review Focus 1）；`phase(step_index, commands_so_far) -> str`（`reproduce` / `localize` / `modify` / `verify`，规则写进脚本 docstring）；`breakdown(series, commands) -> dict`。
- [x] Step 1：`classify` 表驱动测试（≥ 20 条真实命令样例，含复合命令）、阶段规则测试 → RED；Step 2：实现、真实数据；Step 3：报告一节并提交。（实现与审查 798a83a、aea989e；`pytest eval/tests -k offline_compaction` → 78 passed；偏差 1–4 作者 2026-12-02 "确认"，见实现说明 Task 4）

### Task 5：去重收益与回看频率（第 4、5 项）

**Files:** Create `scripts/offline-compaction/redundancy.py`、测试。
**Interfaces:** `duplicate_outputs(steps) -> dict`（单靠去重可省 token）；`lookbacks(steps) -> dict`（再次读同一文件、引用此前报错字符串的步数与间隔分布）。
**口径（2026-12-01 作者："去重要按内容 hash 判断，不能按文件路径（文件被编辑后再读，内容已经变了），请按 hash 口径统计"）**：重复 = 模型看到的工具输出文本（shown，截断时为首尾拼接）的内容 hash 与此前某步相同；可省 = 后出现的那份 token 减去引用占位的 token（占位长度写进脚本）；按 Task 4 类型分列。"同一路径、内容不同"只作参考计数，不计入可省。检验方案第 3 节"重复工具输出用引用替代"（ReFold 去重）；`lookbacks` 用来估算 read_history 会被调用多频繁（ReFold 取回），按回看间隔报，供按不同折叠位置换算。
- [ ] Step 1：测试覆盖 Review Focus 2 → RED；Step 2：实现、真实数据；Step 3：报告一节并提交。

### Task 6：收益上限——失败中有多少与上下文过长有关（第 1 项）

**Files:** Create `scripts/offline-compaction/failure_context.py`、测试。
**Interfaces:** `attribute(traj, reward) -> str`（按先后：`context_limit`（ContextLimit 或 mercor 失败调用）→ `timeout` → `late_degradation`（后 1/3 步重复命令比例或格式错误率显著高于前 2/3，阈值写进 docstring）→ `other`）。
- [ ] Step 1：测试 → RED；Step 2：实现、真实数据；每类计数 + 随机抽 5 条（固定种子）列出题号、轨迹路径与判断依据，供作者人工核对；Step 3：报告一节并提交；**停下等作者核对 5 条**。

### Task 7：折叠丢信息检查（第 6 项）——可重复运行的离线 eval

**Files:** Create `scripts/offline-compaction/fold_loss_eval.py`、`eval/tests/test_offline_compaction_fold_loss.py`、`eval/tests/fixtures/offline-compaction/fold_cases.jsonl`、冻结小样本 `scripts/offline-compaction/frozen/fold-loss-sample-v1.jsonl`（2026-12-01 作者："同意冻结小样本"）。
**冻结小样本**：用固定种子从两份数据各抽一小批轨迹（规模在实现时按文件可提交定，写进实现说明），统一成每步一行（来源、轨迹 id、步号、命令、工具输出可见文本、tool_tokens、Task 4 的 `classify`/`phase` 结果）；`evaluate` 只读这个文件，输出 JSON 带该文件 sha256，比较两次结果时 sha256 不同就拒绝比较；抽取规则变了就发 v2，不改 v1。仓库公开：提交前先核对 open-athena 与 mercor 的许可证是否允许再分发摘录，不允许就只提交抽样清单（轨迹 id + 步号）与 sha256，由脚本从缓存重建。
**检验对象（2026-12-01 作者）**：B 的阶段是从 bash 推断的，不等于 Spine 运行时由 agent 自己声明的边界；Task 7 检验的是"在这些位置折叠，后面会不会用到被折掉的内容"，不是检验 Spine 本身。折叠边界怎么取（直接用阶段边界会切得过碎，见 Task 4 实现说明）开工前由作者定。
**Interfaces:** `fold(steps, boundary_rule) -> list[segment]`（在给定边界规则处折叠）；`references_after(segment, later_steps) -> list[ref]`（报错字符串、路径、行号；Review Focus 3）；`evaluate(dataset, boundary_rule) -> dict`（引用率、典型例子）。CLI 接受折叠策略名，输出可与上次结果对比的 JSON。
- [ ] Step 1：fold_cases 固定用例（被折叠段的路径在后面被引用 / 未被引用 / 通用词不算）→ RED；Step 2：实现、真实数据；Step 3：报告一节 + 说明以后改折叠策略时怎样当回归跑；提交。

### Task 8：报告与建议

**Files:** Create `docs/plans/2026-11-29-T24-analysis/offline-compaction-report.md`。
- [ ] 汇总 Task 3–7（每条结论附数字与样本量、受哪些因素影响）；给出 #17 参数建议（触发阈值、最近窗口下限 ≥ 单次输出 p95、去重规则）与 T28 样本量建议（标明需要 T24-S 噪声底才能定的部分）；提交，停下等作者。
