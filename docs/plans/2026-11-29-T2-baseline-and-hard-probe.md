# T2 基线、噪声底与难题探针：执行计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 本项目覆盖规则：每个 Task 做完停下等作者审查；花钱、租服务器、对外操作都先报价并等作者同意。

> **状态（2026-11-29）**：由 `decisions/020` 暂停 Task 3（作者："全部暂停，等 core 版"）。pi-coding-agent 不再作为对照组；Task 1、2 的产物保留——冻结记录（只作 pi 配置的记录）、噪声底子集、难题候选、定位探针与打分脚本——等 T24-2 后改用 core 版（pi-agent-core + 仅 bash）在一次服务器会话里跑，见 T24 计划的 T24-S。

**Goal:** 在一台香港 x86 服务器上，用 T2 冻结的代码与配置跑完 dev-v1 基线、噪声底，并对 20 道难题做"只定位"探针，为 T24 的失败分类提供原始轨迹。

**Architecture:** 不改评测框架代码。冻结配置写成一份记录文件并用测试防漂移；噪声底用 dev-v1 的子集任务集加 `--repeats 2`；探针用一份只读工具的新配置和新提示词，agent 不改文件，因此记为 `empty_patch`、不进入判分，最后用一个打分脚本把 agent 的回答与 gold patch 对比。

**Tech Stack:** Python（`eval/forgepilot_eval`，pytest），SWE-bench Verified（版本 78f471b），百炼 qwen3.6-35b-a3b。

**Spec:** `docs/specs/tasks.md` T2 验收 6 及其说明（基线冻结、报价）；T28 说明（2026-11-29，噪声底直接作为 T28 基线数据）。作者 2026-11-29 同意：难题探针第 1 步、T2 基线、噪声底与基线同机、重租香港服务器（"1-4我都同意"）；"不换bench，先做第1步挑题"。

## Global Constraints

- 基线与噪声底只用冻结的代码与配置：`eval/configs/frozen-baseline-v1.yaml`（运行器与评测代码最后一次改动 9907ab6，配置 hash b20c5698…，dev-v1 sha256 e9c3137d…）。
- 不改 `eval/forgepilot_eval/` 下的代码（`git diff --stat eval/forgepilot_eval` 为空）。
- 开跑前报全部计划评测的累计预估及其占总预算（不到 100 美元，约 710 元，按 7.1 汇率）的百分比；运行后记录实际花费。
- 刹车：基线前 5 题跑完按实际花费推算全集，超过报价 2 倍先停；探针单题超过 2 元先停。账号级 401/403 由框架自动中止（design 3.11）。
- 服务器上长命令一律放 tmux；结果用 `rsync -a` 拉回，不用 `scp -r`。

## Review Focus

1. **探针被 20 次上限截断时没给出答案**：这类记为"未作答"，不能算作"定位错"（Task 2 Step 1 `test_unanswered_when_no_json`）。
2. **路径写法不一致**：agent 回答 `/testbed/astropy/x.py` 或 `./astropy/x.py`，gold 是 `astropy/x.py`，都要算命中（Task 2 Step 1 `test_paths_are_normalized`）。
3. **gold patch 改了多个文件**：分别报"命中任一"和"全部命中"（Task 2 Step 1 `test_hit_metrics`）。
4. **难题预检有题不过**：`build_taskset` 的 n 取 18，候选 20，最多容忍 2 题不过；超过就停下报告，不放宽（Task 3 Step 1）。
5. **噪声底子集被随机抽掉某个仓库**：已发生过一次（抽 10 题时 django 被抽掉），改为 11 题、每个仓库 1 题；测试核对子集来自 dev-v1 且镜像原样继承（Task 1）。

---

### Task 1：冻结配置与噪声底子集（已完成，待作者审）

**Files:**
- Create: `eval/configs/frozen-baseline-v1.yaml`（五项：pi 1.5.1、模型 qwen3.6-35b-a3b、temperature 1.0 / top_p 0.95、题目列表、工具调用上限 100；另记 config_hash 与代码提交）
- Create: `eval/tasksets/dev-noise11-v1.json`（dev-v1 子集，`stratified_sample(dev-v1 的 30 行, 11, 20261129)`，每个仓库 1 题；镜像与截断探针原样继承）
- Create: `eval/tests/test_frozen_baseline.py`
- Create: `eval/tasksets/hard-v1-candidates.json`、`scripts/select_hard_candidates.py`（难题候选及其生成脚本，Task 3 用）

- [x] 生成子集：11 题为 astropy-13579、django-16899、matplotlib-24637、seaborn-3069、flask-5014、xarray-6461、pylint-6528、pytest-7982、sklearn-14141、sphinx-9602、sympy-21930；难度 5/5/1，比 dev-v1 全集（10/19/1）偏易，已写进冻结文件的 note。
- [x] 运行 `PYTHONPATH=eval eval/.venv/bin/python -m pytest eval/tests/test_frozen_baseline.py -q` → `4 passed`；把 dev-v1 的 sha256 故意改错后 → `2 failed`，改回后 → `4 passed`。
- [x] 作者审过后提交：`feat(step02): 冻结对照组配置与噪声底子集`。

### Task 2：定位探针的配置、提示词与打分脚本

**Files:**
- Create: `eval/prompts/localize-v1.txt`、`eval/configs/qwen3.6-localize.yaml`、`scripts/score_localization.py`、`eval/tests/test_score_localization.py`

**Interfaces:**
- `qwen3.6-localize.yaml`：从 `qwen3.6.yaml` 复制，只改 `tools: [read, grep, find, ls]`（只读，没有 bash，因此不能运行代码）、`max_tool_calls: 20`、`prompt_file: ../prompts/localize-v1.txt`、`assumed_tokens_per_run: {input: 220000, output: 6000, source: smoke-2026-11-26 每次调用均值 × 20}`。它的 config_hash 与冻结配置不同，不影响基线。
  - **与计划的偏差**：

    | 偏差 | 提议人 | 理由 | 证据 | 确认人 |
    |---|---|---|---|---|
    | `assumed_tokens_per_run` 实为 `280000 / 4400`，来源 smoke-x86-2026-11-27（392538 输入 + 6169 输出 / 28 次 × 20），不是计划写的 `220000 / 6000` | AI（实现时） | x86 冒烟的调用次数更多（28 次 vs 18 次），每次调用的均值更稳 | 框架估算 0.55 元/题；Mac 冒烟实际 0.3685 元/题 | 作者 2026-11-29："两条偏差都确认，提交吧" |
    | 另改了 `danger_patterns: []` | 审查（ponytail-review）提议，AI 采纳 | 没有 bash 时这份清单用不到，复制一份将来还要和 T3 同步 | `policy.py` 只对 bash 检查危险命令 | 作者 2026-11-29："两条偏差都确认，提交吧" |
- `localize-v1.txt`（逐字）：
  ```
  You are investigating a bug report for the repository in the current working directory.
  Do NOT modify any files. You have at most 20 tool calls.

  <issue>
  {problem_statement}
  </issue>

  Find where the bug should be fixed. When you are done, reply with ONLY a JSON object on the last line:
  {"files": ["path/relative/to/repo.py"], "functions": ["function_or_Class.method"], "confidence": "high|medium|low"}
  ```
- `score_localization.py`：
  - `gold_files(patch: str) -> list[str]`：取 `diff --git a/<p> b/` 的路径
  - `gold_functions(patch: str) -> set[str]`：取 hunk 头 `@@ … @@ <上下文>` 中的 `def <名>` / `class <名>`（近似：hunk 头只给出外层定义，报告注明）
  - `parse_answer(text: str) -> dict | None`：取最后一个能解析成含 `files` 键的 JSON 对象的行；没有则 `None`
  - `normalize(path: str) -> str`：去掉开头的 `/testbed/`、`./`
  - `score(answer: dict | None, patch: str) -> dict`：`answered`、`file_any`、`file_all`、`func_any`
  - 命令行：`python scripts/score_localization.py --run <out 目录> --taskset <json>`：逐题读 `<out>/rep-1/<iid>/<最后一次尝试>/events.jsonl` 里最后一条 `message.completed` 的文本与 `record.json` 的工具调用次数、用量；gold patch 取自数据集 `patch` 字段；输出每题一行与汇总（作答率、文件命中任一 / 全部、函数命中、平均调用次数与花费）

- [x] **Step 1：写失败测试**：`test_gold_files_from_patch`（两个文件的 patch → 两个路径，顺序保留）；`test_gold_functions_from_hunk_headers`（`@@ -10,3 +10,4 @@ def foo(x):` → `{"foo"}`，`class Bar:` → `{"Bar"}`）；`test_parse_answer_last_json_line`（前面有说明文字、最后一行是 JSON）；`test_unanswered_when_no_json`（→ `answered: False`，其余全 False）；`test_paths_are_normalized`（`/testbed/a/b.py`、`./a/b.py` 都命中 gold `a/b.py`）；`test_hit_metrics`（gold 两个文件、回答只含一个 → `file_any True`、`file_all False`）。
- [x] **Step 2：运行确认失败**：`PYTHONPATH=eval eval/.venv/bin/python -m pytest eval/tests/test_score_localization.py -q` → 模块不存在。— 2026-11-29：collection error（FileNotFoundError: scripts/score_localization.py）。主工作区暂无 venv，用 step-02-eval 工作区的 venv（Python 3.13.1）。
- [x] **Step 3：实现** 上面的函数与命令行（只用标准库与 `datasets`）。
- [x] **Step 4：运行确认通过** → 全部 passed；全量 `pytest eval/tests` 通过；`git diff --stat eval/forgepilot_eval` 为空。— 2026-11-29：`6 passed`；全量 `254 passed in 398.60s`（244 原有 + 4 冻结 + 6 打分），1 条 PytestUnraisableExceptionWarning（T2 已记录的 swebench 后台线程警告，时有时无）；`git diff --stat eval/forgepilot_eval` 无输出。用已有的 smoke-x86-2026-11-27（完整修复运行）试命令行：作答 False，符合预期。
- [x] **Step 5：Mac 冒烟（作者同意后，约 0.5–1 元）**：用 smoke-v1（astropy-12907）跑一次探针配置，确认 agent 只读、最后一行有 JSON、打分脚本能读出结果。— 2026-11-29：`forgepilot_eval run --config eval/configs/qwen3.6-localize.yaml --taskset eval/tasksets/smoke-v1.json --out eval/runs/smoke-localize-2026-11-29 --env-file .env --yes`（运行包 VERSION 1bf508b-dirty，因工作区有未提交文件）：预计 0.55 元，**实际 0.3685 元**；`empty_patch`（patch.diff 0 字节，未进入判分）；16 次计入上限的调用（ls、find、read×7、grep×6 …），最后一行 `{"files": ["astropy/modeling/separable.py"], "functions": ["_cstack"], "confidence": "high"}`，打分：作答、文件全部命中、函数命中；check-secrets ok。**观察**：事件里第 17 个 `tool.started` 的工具名是 `files`——模型把答案 JSON 当成工具调用发了一次（不存在的工具，之后才正常作答）；这是关卡 G 失败分类的第一个候选类型（"工具调用格式混淆"），先记录，不改提示词。
- [x] **审查与返修 1/3**（2026-11-29；规格+质量审查 sonnet：Needs fixes；ponytail-review sonnet：2 Must / 5 Should）。已改：
  - 打分只在 `failure_type == empty_patch` 时解析答案，截断、超时等一律"未作答"；缺记录、文件缺失或损坏记 `no_record` 并计入分母（`score_run`，测试 `test_score_run_rules`，含 iid 前缀不误匹配）。
  - `parse_answer` 改为从后往前找最后一个含 `files` 列表的 JSON 对象，兼容多行、代码块、前缀文字（`test_parse_answer_multiline_and_prefixed`）。
  - 函数比较按点分名的每一段：`Class.method` 能对上 hunk 头只给出类名的 gold；`functions` 是字符串时按一个名字处理（`test_method_answer_matches_class_level_gold`）。
  - 汇总补平均调用次数与花费（冒烟上算出 0.3685 元，与框架记录一致）；每题另列 `tool.started` 次数（未知工具名的调用不计入上限）。
  - `select_hard_candidates.py` 直接写出提交的包装结构，重跑与 `eval/tasksets/hard-v1-candidates.json` 逐字节相同（`cmp` 通过）。
  - 探针配置 `danger_patterns: []`（无 bash 时用不到）；注明 20 次须与提示词一致。冻结文件注释更正：pi 版本只核对根 package.json、`code_commit` 与 `repeats` 仅记录不核对、改 `qwen3.6.yaml` 或 `swe-v1.txt` 让测试失败是有意的。
  - 结果：`test_score_localization.py` 9 passed（新增 3 条先失败后通过），`test_frozen_baseline.py` 4 passed。
  - **不采纳**：① 删除 `test_noise_subset_is_drawn_from_dev_v1`——若有人同时重生成两个任务集并改掉冻结文件里的两个哈希，只有它能发现子集不来自 dev-v1；② 测试里加 engine-runner 的 pi 版本——T24 会删掉这个依赖，加了会误报；③ 把冻结配置复制成 `frozen-*` 再算哈希——当前做法下改动会让测试失败，提醒另建 v2，复制一份反而多一处要同步的文件；④ 删 `confidence` 字段——留作事后分析"自信程度与命中率"。
- [x] **Step 6：提交** `feat(step02): 难题定位探针的配置、提示词与打分脚本`；在 tasks.md T2 说明追加一行"难题探针（作者 2026-11-29 同意）"及本计划链接。

### Task 3：服务器上的一次完整会话（作者开实例后执行）

- [ ] **Step 1：环境与难题任务集**：作者开香港 8C/16G 实例并输入 Docker Hub token；按 T2 实现说明 T2-15 一节重建环境；git bundle 传当前提交；重建 x64 运行包；机器验收 `pytest eval/tests` 与 `pnpm test`。在 tmux 中执行 `build_taskset("hard", 1, <20 道候选的数据集行>, 18, 20261129, bundle-linux-x64, eval/tasksets/hard-v1.json)`（不花模型费用；候选来自 `eval/tasksets/hard-v1-candidates.json`，由 `scripts/select_hard_candidates.py` 从 SWE-bench/experiments 提交 40f164d 的逐题结果生成，重跑结果相同，规则：Verified 中 1–4 小时与 4 小时以上的 45 题，去掉 13579，取 2025-08 后 62 个提交的解决率在 9%–75% 之间的题）。过不了预检的超过 2 题就停下报告。
- [ ] **Step 2：探针**（先跑，最便宜、最快出信息）：`forgepilot_eval run --config eval/configs/qwen3.6-localize.yaml --taskset eval/tasksets/hard-v1.json --out eval/runs/hard-v1-localize`；跑完在本机用打分脚本出结果。
- [ ] **Step 3：基线**：`--config eval/configs/qwen3.6.yaml --taskset eval/tasksets/dev-v1.json --out eval/runs/dev-v1-qwen-base`；前 5 题后按实际花费推算，超过报价 2 倍先停。
- [ ] **Step 4：噪声底**：`--config eval/configs/qwen3.6.yaml --taskset eval/tasksets/dev-noise11-v1.json --repeats 2 --out eval/runs/dev-noise11-qwen`。
- [ ] **Step 5：收尾**：`rsync -a` 拉回 `eval/runs/`；记录实际花费并更新累计；作者释放实例并删除 Docker Hub token。
- [ ] **Step 6（不在本次报价内）**：按探针结果挑 8 道跑完整修复，挑法与报价另报（单题按工具调用上限 100，约 10–16 元）。

## 报价（本次服务器会话）

单位：元，低 / 中 / 高。模型单价 1.8 / 10.8 元每百万 token（2026-11-29 核对百炼价目页）；服务器 1.92 元/小时。

| 项 | 依据 | 低 / 中 / 高 |
|---|---|---|
| 难题探针 20 题 × 1 | smoke-2026-11-26 每次工具调用约 0.04 元 × 至多 20 次，难题文件更长按 0.5–1 元/题 | 10 / 15 / 20 |
| dev-v1 基线 30 × 1 | T2 按难度分布的预测 | 11 / 50 / 141 |
| 噪声底 11 × 2 = 22 次 | 按基线单价 × 22/30 | 8 / 37 / 103 |
| 服务器 | 预检约 1 小时 + 探针约 1 小时 + 基线 5–10 小时 + 噪声底 4–8 小时 + 搭环境约 1 小时 | 23 / 30 / 40 |
| **合计** | | **52 / 132 / 304（占预算 7% / 19% / 43%）** |

全部计划评测的累计（上一版 120 / 371 / 930 加上探针，噪声底 22 次与上一版的 20 次差别很小）：约 **130 / 385 / 950 元，占预算 18% / 54% / 134%**。高估仍超预算，主要来自 T28、T31 的多组运行；基线跑完后按实测单价重报。
