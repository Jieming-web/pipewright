# 实现说明：外部轨迹离线压缩分析迁入仓库

计划：`docs/plans/2026-11-30-T24-G-offline-compaction-data.md`（关卡 G 第 3 步的前置）。只追加，不改正文。

## Task 1：数据锁文件与获取脚本（2026-11-30）

提交：ffee8ce（锁文件、`scripts/offline-compaction/fetch_data.py`、测试）、84644d5（审查返修）。

### 与计划的偏差

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. open-athena 不下载 `MANIFEST-qwen36.json`，锁文件直接记两个 `.zst` 的 sha256 | 固定 revision `21991381` 下 HF tree API 给出的 LFS oid（sha256）与 MANIFEST 所列一致（`6548fc1f…766c`、`67b2f550…ba89`），规格审查独立取 MANIFEST 核实过 | 提议人：AI；确认人：作者，作者原话："不下载 MANIFEST，锁文件直接记 sha256——同意"（2026-11-30） | 无 |
| 2. 锁文件不设 `dest` 字段，目录由数据集 id 推导（`eval/.cache/external/<id 中 / 换成 __>`），另加 `prefix`、`note` | 目录可由 id 唯一推出，少一处要同步的字段；`prefix` 供 `--pin` 列文件 | 提议人：AI；确认人：作者，作者原话："去掉 dest 字段，由数据集 id 推导目录，加 prefix/note——同意"（2026-11-30） | 无 |
| 3. 计划写在 `--list` 下的"列出并下载 mercor、按 oid 校验后写 sha256"拆成单独的 `--pin <id>` | `--list` 保持只读、不改锁文件 | 提议人：AI；确认人：作者，作者原话："拆出 --pin，--list 保持只读——同意"（2026-11-30） | 无 |

### 审查与返修

规格+质量审查与 ponytail-review 各一次；返修 84644d5：

- Important：`.zst` 解压中途被杀会留下半截 `.jsonl` 且之后永远跳过（审查实测 SIGTERM 留下 227 MB 半截文件）→ 每次重新解压到 `.part` 再改名。测试 `test_decompress_replaces_truncated_jsonl` RED→GREEN。
- Minor（采纳）：`git_blob_sha1` 测试改为断言 `git hash-object` 常量 `f672ebf0…4685`；`pin()` 的路径来自外部 tree API，抽成 `verify_tree_file` 检查路径不出缓存目录与 oid/大小（`test_verify_tree_file_rejects_oid_mismatch_and_paths_outside_dest` RED→GREEN），去掉未用到的 LFS 分支与 `pin()` 内重复的 `.part` 流程；`--only`/`--pin` 拼错 id 改为报错退出；删一条多余断言。

### 验证

- `eval/.venv/bin/python -m pytest eval/tests/test_offline_compaction_fetch.py -q` → 6 passed。
- `python3 -I scripts/offline-compaction/fetch_data.py --list` → open-athena 2 个文件 37.5 MB（最大 19.6 MB）；mercor 268 个文件 82.9 MB（最大 6.7 MB）。
- `--pin mercor/…` 268 个文件 oid 全部通过；用返修后的代码重跑 `--pin`，锁文件 0 行差异。
- `fetch_data.py` 两份数据 sha256 全部通过；已存在时不重下（第二次 2.4 秒，含重新解压）；解压后 `131k-16k-no-summary.jsonl` 1,297,921,491 字节，与此前临时目录中的一致。
- 未运行：分页（mercor 一页返回完，没有 `Link` 头）、LFS 文件的 `--pin`（已删分支，遇到会因 oid 不符失败）。

### 附带改动：既有 Python 测试标记 xfail

全量 `pytest eval/tests` 有 12 个既有失败（`test_run_task.py` 11 个、`test_report.py::test_end_to_end_smoke_with_fake_model` 1 个），原因相同：`eval/configs/qwen3.6.yaml:21` 仍是 pi 工具名，T24 之后的 runner 报 `--tools must be a comma-separated list of tools (read, edit, write, bash, search)`，即 T24 计划待决事项 #13。按作者要求（"先用 pytest.mark.xfail 标记，reason 里写明对应 T24 待决事项 #13，strict=True……让其余测试保持全绿，不要等到 T24-S"，2026-11-30）在 `eval/tests/conftest.py` 定义 `XFAIL_T24_13`（strict）并标在这 11 个函数上。验证：`pytest eval/tests -q` → 251 passed, 12 xfailed。T24-S 修好 #13 后这些用例会 XPASS 报错，届时去掉标记。

## Task 2：前提核查脚本迁入仓库（2026-11-30）

在 worktree `.claude/worktrees/step-24-offline`、分支 `step-24-offline`（自 `step-24-core` 的 b8fae65 切出）上执行。提交：5f52307（迁入）与审查返修（见下）。

### 与计划的偏差

| 偏差 | 理由与证据 | 提议人 / 确认人 | 影响 |
|---|---|---|---|
| 1. 不在 `step-24-core` 上提交，改在独立 worktree 与分支 `step-24-offline` | 另一个会话在主目录同一分支上做 T24-5 | 提议人：作者；确认人：作者，作者原话："请用独立的 worktree 和分支来做……之后 Task 2 的所有修改、测试和提交都在这个 worktree 里进行"（2026-11-30） | 合并方式待定 |
| 2. worktree 的数据用逐文件软链接指向主目录已校验的缓存（270 个），未重新下载 | 先按作者给的第一种做法在 worktree 内重新下载：open-athena 131k 文件三次被截断（HTTP 200，断在 10,485,760 / 6,988,868 字节，sha256 校验拦下并删除）；改用第二种做法。逐文件而非整目录链接：`fetch_data.py` 透过软链接校验 sha256（270/270 通过），解压的 `.jsonl` 与 `.part` 都写在 worktree 内（inode 不同，主目录文件 mtime 未变） | 提议人：作者给出二选一；选择人：AI；作者原话："重新获取……或者用软链接指向主目录的缓存，二选一，并说明你选了哪个"（2026-11-30） | 删主目录缓存后 worktree 需重跑 `fetch_data.py` |
| 3. Verified id 清单作为文件提交（`scripts/offline-compaction/swebench_verified_ids.txt`，500 个 id，来自 `SWE-bench/SWE-bench_Verified` revision 78f471bf），作为 `--verified-ids` 缺省值；不在仓库里引入 parquet 依赖 | 规格审查 Important：原先用的清单在 git 忽略的目录里，"499/499 在 Verified 中"只凭仓库无法复现；dev-v1 的 30 个 id 全在清单中 | 提议人：AI（审查意见）；确认人：待作者确认 | 无 |
| 4. `check_premises.py` 只统计 B 用的两个"不摘要"组（原为四组） | 摘要组不在 B 的范围（作者 2026-11-30 同意的两份数据分工） | 提议人：AI；确认人：待作者确认 | 无 |
| 5. `length_check.py` 改为可导入的 `lengths(path) -> dict`（计划 Interfaces 只列了 `arm_stats` 与 `check`），并修正"保留的思考"取错 user 消息：原取整条轨迹最后一条 user，改为最后一个 assistant 之前的最后一条 user | 规格审查 Minor，按影响定为 Important：65k 组 7 条轨迹最后一个 assistant 之后还有 user 消息，其中 scikit-learn-25102 少扣 312 个思考 token；131k 组不受影响（重跑数字不变） | 提议人：AI（审查意见）；确认人：待作者确认 | 65k 组长度统计 |
| 6. `check_premises.py` 的 `tiny_*` 字段改为与 `overhead_error.py` 同一口径（两次请求之间恰好一条 ≤80 字符的 tool），键名不变；分位数写法统一为 `int(p*(n-1))` | ponytail 与规格审查：原口径混入 (tool, user) 与多工具步，n=5,418 与记录引用的 5,405 不一致；改后 n=5,405 | 提议人：AI（审查意见）；确认人：待作者确认 | `tiny_*` 数值（记录未引用旧值） |
| 7. `mercor_traj_check.check()` 新增 `residual_n`；`hidden_*` 剔除 `prompt_tokens=0` 的失败调用 | 规格审查：失败调用给出负的 hidden 值；`residual_n` 让"中间失败调用被跳过"可测 | 提议人：AI（审查意见）；确认人：待作者确认 | 最长轨迹 hidden 合计 107,035 → 107,134（记录未引用） |

### 审查与返修

规格+质量审查（逐项复算记录中 20 余个数字，全部一致）与 ponytail-review（结论 Ship）各一次。返修：

- 测试：新增 `test_truncation_needs_both_markers`、`test_tiny_tool_residual_uses_single_tool_steps_only`、`test_length_skips_multi_attempt_and_uses_user_before_last_assistant`，改 `test_zero_prompt_calls_are_skipped`（失败调用放在中间、断言 `residual_n` 与 hidden 合计）；新样本 `oa_length.jsonl`。先 RED（2 个失败）后 GREEN。
- 变异检查（`PYTHONDONTWRITEBYTECODE=1`，每次只改一处、跑完恢复）：截断双标记改 `or`、跳过失败调用只看后一次、hidden 不剔除失败调用、`tiny_*` 放宽筛选、user 取法改回旧写法、不剔除多 attempt 行——6/6 被测试抓到。第一次检查曾有 3 个未抓到：2 个是样本问题（`"elided_chars"` 被 JSON 转义未命中；两个残差值时分位数取到同一个数），已修；1 个是字节码缓存造成的假阴性。
- 记录文件：补 65k 组 33,355/33,356；改写"api_calls 差额"一条（141 格式错误 + 6 条 ContextLimit 最后一次失败请求）；"约 15 token/步"标为推断；"截首尾各 5000"注明出处；"正常约 3.5"改为引用第 2 条的 3.58；补 65k 组长度。
- 未采纳（Minor，记入此处）：空输入时 `overhead_error`/`length_check` 的分位数与 `max()` 会抛错（报错而非悄悄出错）；合成样本 `oa_tiny` 结尾用 role=user 而真实数据是 `exit`（不影响断言）；`truncated_*_chars_total` 两个键记录未引用；65k 组那 1 条 content 与 raw_output 不一致未查原因。

### 验证

- `PYTHONDONTWRITEBYTECODE=1 eval/.venv/bin/python -m pytest eval/tests/test_offline_compaction_premises.py eval/tests/test_offline_compaction_fetch.py -q -p no:cacheprovider` → 14 passed（解释器用主目录的 `eval/.venv`）。
- 真实数据重跑 6 个脚本：131k 组全部数字与第一步一致；`overhead_error`、`diagnose_anomalies`、`mercor_index_stats` 输出与返修前逐字相同；`check_premises` 用缺省 id 清单复现 499/499、500/500。
- 未运行：全量 `pytest eval/tests`（worktree 里没有自己的 venv，主目录 venv 的 `forgepilot_eval` 指向主目录代码，在 worktree 里跑全量会测到主目录的代码，结果不说明本分支）。

### 作者确认（2026-11-30 追加）

上表偏差 3–7 作者全部确认，原话："7 处偏差全部确认：③ Verified id 清单进仓库作为默认值——同意 ④ check_premises 只统计两个不压缩组——同意 ⑤ length_check 改成可导入函数并修掉 user 消息选错——同意 ⑥ 残差统一口径、键名不变——同意，但请在实现说明里补一张对照……⑦ mercor_traj_check 加 residual_n、hidden 统计剔除失败调用——同意"。

**偏差 6 的旧值 → 新值对照**（数字取自三次运行的输出：迁移前 scratchpad 的 `premises.json`、提交 5f52307 的重跑、返修后的重跑；`overhead_error.py` 只算 131k 组且口径未变）：

| 组 | 字段 | 旧值：`check_premises.py`（迁移前与 5f52307 相同） | `overhead_error.py`（不变） | 新值：`check_premises.py`（返修后） |
|---|---|---|---|---|
| 131k | 极短工具步数 `tiny_tool_steps` | 5,418 | 5,405 | 5,405 |
| 131k | `tiny_inc_minus_completion_median` | 33 | p50 = 33 | 33 |
| 131k | `…_wo_reasoning_median` / p10–p90 | 66 / [46, 214] | — | 66 / [46, 214] |
| 65k | `tiny_tool_steps` | 4,858 | — | 4,831 |
| 65k | `tiny_inc_minus_completion_median` | 33 | — | 33 |
| 65k | `…_wo_reasoning_median` / p10–p90 | 66 / [46, 202] | — | 67 / [47, 203] |

旧口径多出的 13 步（131k）与 27 步（65k）是两次请求之间不止一条消息的步（如 (tool, 格式错误 user) 或多条 tool）。

**引用旧值的地方**：`grep -rn -E "5,?418|4,?858"` 查主目录 `docs/`、本 worktree `docs/` 与 `eval/cards/`，只有本文件上表偏差 6 一处（说明改动用）。记录文件 `external-trajectories-premises.md` 第 2 条与计划 Task 2 Step 3 引用的是 `overhead_error.py` 的 n=5,405，与新值一致，无需更正。

### 更正与 worktree 全量验证（2026-11-30 追加）

- **更正**：上文 Task 2"验证"一节说"主目录 venv 的 `forgepilot_eval` 指向主目录代码，在 worktree 里跑全量会测到主目录的代码"——不对。主目录 venv 并没有安装 `forgepilot_eval`（`import forgepilot_eval` 报 `ModuleNotFoundError`），测试靠 `eval/pyproject.toml` 的 `[tool.pytest.ini_options] pythonpath = ["."]` 按 rootdir 导入，所以在哪个工作树里跑 pytest 就测哪里的代码。
- **worktree 独立环境**（作者要求，2026-11-30："在 worktree 里建一个独立的 venv……跑一次全量 pytest eval/tests"；第一次结果不符后作者选："选 1，下载缓存用逐文件软链接，跑完全量再开始第二步"）：`/usr/local/bin/python3.13 -m venv eval/.venv && eval/.venv/bin/pip install -r eval/requirements.txt`（与 requirements.txt 头部写的安装方式相同；项目本身不做 editable 安装，pyproject 无 build-system，故未做）；`pnpm install --frozen-lockfile`；`eval/.cache/downloads/` 下 3 个运行包依赖逐文件软链接到主目录缓存（构建脚本对已存在文件仍校验 sha256）。
- **第一次全量**（未装 Node 依赖时）：221 passed、7 failed、31 errors、12 xfailed——31 个 errors 是 `build-eval-bundle.sh` 第 81 行 `pnpm -r build` 失败，7 个 failed 是 `test_engine_client.py` 找不到 `packages/engine-client/dist/stdio-bridge.js`；均为环境缺失。
- **第二次全量**（补齐后）：`eval/.venv/bin/python -m pytest eval/tests -q -p no:cacheprovider` → **259 passed, 12 xfailed, 1 warning**；同进程打印 `forgepilot_eval` 来自 `…/step-24-offline/eval/forgepilot_eval/__init__.py`。259 = 主目录的 251（已含 Task 1 的 6 个下载测试）+ Task 2 新增 8 个。warning 来自已标 xfail 的 `test_end_to_end_smoke_with_fake_model` 收尾时的未处理异常。
