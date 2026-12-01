# 关卡 G 第 3 步前置：外部轨迹的离线压缩分析迁入仓库 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 本项目覆盖规则：每个小任务做完 → 审查 → ponytail-review → 停下等作者。

**Goal:** 把已在临时目录跑过的 6 个只读分析脚本和两份外部数据的获取方式迁入仓库，让第一步（前提核查）的数字能只凭仓库复现，并为第二步分析打底。

**Architecture:** 脚本放 `scripts/offline-compaction/`（与现有 `scripts/context-replay.py`、`run-anatomy.py` 同层）；数据下载到已被 git 忽略的 `eval/.cache/external/`，按锁文件里的数据集 revision 与 sha256 校验，不进 git；测试用小型合成样本放 `eval/tests/`（沿用 `test_score_localization.py` 按路径加载脚本的做法）。

**Tech Stack:** Python 3（标准库，`python3 -I`）、`zstd` CLI（/opt/homebrew/bin/zstd）、pytest（`eval/.venv`）。

**Spec / 依据:** `docs/plans/2026-11-28-T24-core-engine.md` 关卡 G Step 3（离线压缩分析）；作者 2026-11-30："同意用两份数据，分工是对的"、"脚本现在就进仓库……计划写短一点就行"；第一步核查结果见本对话汇报（下方 Task 2 写成记录文件）。

**不在本计划内:** 第二步的 7 项分析与报告（作者确认本计划落地后另起）；open-athena 两个摘要组（B 不用）。

## Global Constraints

- 只读外部数据，不调用模型、不花钱；原始数据不改，分析输出不写进数据目录。
- 数据版本固定：open-athena revision `21991381dc1910473789b63b8bbde1353c0491d0`，只取 `traces/qwen36/131k-16k-no-summary.jsonl.zst`（sha256 `6548fc1f…766c`）与 `65k-16k-no-summary.jsonl.zst`（sha256 `67b2f550…ba89`）及 `MANIFEST-qwen36.json`；mercor revision `82235a7ab05e5d903a24ae49edb33b1f46e1c6c5`，只取 `Qwen3p6-35B_untrained_traces/`（268 个文件、82.9 MB，单文件最大 6.7 MB）。
- 下载前先列文件并报总大小；校验不通过的文件删除并报错，不留半截文件。
- 所有数字由脚本算出，输出注明轨迹条数。
- 提交 `类型(step24): 说明`，在 `step-24-core` 本地提交；不推送。

## Review Focus

1. 下载中断或被替换：sha256 不符时必须删除并失败（Task 1 测试）。
2. 锁文件里的 revision 被上游改写：按固定 revision 的 URL 下载，不用 `main`（Task 1 测试断言 URL）。
3. 轨迹里某次调用 `prompt_tokens=0`（mercor 中撑爆窗口后的失败调用）：增量统计跳过，不当作上下文变短（Task 2 测试）。
4. 一行多个 attempt（open-athena 有 1–3 题）：逐题统计时剔除并计数（Task 2 测试）。
5. 截断识别：内容含 `"elided_chars"` 与 `Output too long.` 才算截断（Task 2 测试）。

---

### Task 1：数据锁文件与获取脚本

**Files:**
- Create: `scripts/offline-compaction/data.lock.json`、`scripts/offline-compaction/fetch_data.py`、`eval/tests/test_offline_compaction_fetch.py`

**Interfaces:**
- Produces: `data.lock.json` = `{"datasets": [{"id", "revision", "dest", "files": [{"path", "size", "sha256"}]}]}`；`fetch_data.py [--only <id>] [--list]`，数据落在 `eval/.cache/external/<id 中 / 换成 __>/<path>`，open-athena 的 `.zst` 另解压为同名 `.jsonl`；`fetch(entry, file, dest, opener) -> Path`（`opener` 可注入，测试用假实现）。

- [x] **Step 1：写失败测试**：`test_mismatched_sha256_deletes_file_and_raises`（假 opener 返回内容与锁文件 sha256 不符 → 抛 `ValueError`，目标文件不存在）；`test_url_uses_pinned_revision`（请求 URL 含 `/resolve/<revision>/`，不含 `/main/`）；`test_existing_verified_file_is_not_redownloaded`（目标已存在且 sha256 一致 → opener 未被调用）。
- [x] **Step 2：运行确认失败**：`eval/.venv/bin/python -m pytest eval/tests/test_offline_compaction_fetch.py -q` → FAIL。
- [x] **Step 3：实现**：先写锁文件——open-athena 两个文件的 sha256 取自其 `MANIFEST-qwen36.json`；mercor 268 个文件由 `--list` 模式经 HF tree API 分页列出后下载一次，先用 tree API 给出的 git blob `oid`（sha1）逐个校验，再算 sha256 写入（`--list` 打印文件数与总大小，作者要求"先算总大小再下"）。下载写临时名，校验通过再改名。
- [x] **Step 4：运行确认通过**；实际下载两份数据，打印每份的文件数、总大小与"全部校验通过"。
- [x] **Step 5：提交** `chore(step24): 外部轨迹数据锁文件与获取脚本`。

**执行记录（2026-11-30）**：提交 ffee8ce、84644d5（审查返修）；`pytest eval/tests/test_offline_compaction_fetch.py` → 6 passed；两份数据下载并全部 sha256 校验通过。偏差 3 项与 xfail 附带改动见 `docs/reviews/step24-offline-compaction-data.md`，作者已确认。作者同意勾选（2026-11-30："三处偏离计划都确认，可以写进实现说明并勾选 Task 1"）。

### Task 2：迁入 6 个前提核查脚本并记录第一步结果

**Files:**
- Create: `scripts/offline-compaction/{check_premises.py, diagnose_anomalies.py, overhead_error.py, length_check.py, mercor_index_stats.py, mercor_traj_check.py}`（自 scratchpad 迁入，默认读 `eval/.cache/external/`）、`eval/tests/test_offline_compaction_premises.py`、`eval/tests/fixtures/offline-compaction/{oa_tiny.jsonl, mercor_tiny.json}`、`docs/plans/2026-11-29-T24-analysis/external-trajectories-premises.md`

**Interfaces:**
- Consumes: Task 1 的数据路径。
- Produces: `check_premises.arm_stats(path) -> dict`（键名与现有 `premises.json` 相同）；`mercor_traj_check.check(traj: dict) -> dict`（`calls`、`assistant_msgs`、`zero_prompt_calls`、`max_prompt`、`chars_per_token`、`residual_p50`）。

- [x] **Step 1：写失败测试**（合成样本：open-athena 2 题——1 题含 1 次截断输出与 1 条格式错误 user 消息，1 题含 2 个 attempt；mercor 1 条——第 3 次调用 `prompt_tokens=0`）：`test_usage_coverage_and_truncation_counts`（`assistant_with_usage == assistant_msgs`，`tool_truncated == 1`）；`test_multi_attempt_rows_are_counted`；`test_negative_increment_after_format_error`（`negative_increments == 1`）；`test_zero_prompt_calls_are_skipped`（`zero_prompt_calls == [2]`，残差不含该步）。
- [x] **Step 2：运行确认失败** → FAIL。
- [x] **Step 3：迁入并改成可导入的函数**（保留现有 CLI 与输出格式）；写记录文件：命令、数据 revision、关键数字（usage 覆盖 36,394/36,394；残差 p10/p50/p90 = 33/33/46，n=5,405；截断 569/35,901；Verified 最终上下文去思考 p50/p95/max = 36,935/81,218/128,312，n=498；mercor 最大 prompt p50/p90/p95/max = 25,124/162,098/195,003/261,793，n=267）与"受哪些因素影响"。
- [x] **Step 4：运行确认通过**：pytest 全绿；在真实数据上重跑 6 个脚本，数字与记录文件一致（不一致就停下报告）。
- [x] **Step 5：提交** `chore(step24): 外部轨迹前提核查脚本迁入仓库`；停下等作者确认后开始第二步。

**执行记录（2026-11-30）**：在 worktree `.claude/worktrees/step-24-offline`、分支 `step-24-offline` 上执行（作者要求隔离）；提交 5f52307、5325c15（审查返修）；`pytest eval/tests/test_offline_compaction_premises.py eval/tests/test_offline_compaction_fetch.py` → 14 passed，变异检查 6/6；真实数据重跑与记录一致。偏差 7 项见 `docs/reviews/step24-offline-compaction-data.md` Task 2 节，作者已确认。作者同意勾选（2026-11-30："7 处偏差全部确认……写进实现说明，然后在计划里勾选 Task 2"）。
