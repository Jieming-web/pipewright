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
