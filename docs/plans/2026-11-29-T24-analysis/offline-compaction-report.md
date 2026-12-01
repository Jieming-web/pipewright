# 外部轨迹离线压缩分析：第二步报告

2026-11-30 起草。计划 `docs/plans/2026-11-30-T24-G-offline-compaction-analysis.md`；数据与前提见 `external-trajectories-premises.md`（下称"第一步第 N 条"）。只读外部数据，不调用模型、不花钱。各节按计划 Task 3–7 逐步补齐，Task 8 汇总建议。

## 1. 上下文增长与单次输出长度（第二步第 2、7 项，Task 3）

```bash
python3 -I scripts/offline-compaction/growth.py > growth.json   # 缺省：open-athena 131k、65k 两个不摘要组 + mercor 267 个文件
```

口径（细节见脚本 docstring）：

- 一次模型请求算一步。open-athena 剔除多 attempt 行（131k 组 1 行、65k 组 3 行），剩 498 / 497 条轨迹。
- **含思考** = 请求的 `prompt_tokens`；**不含思考** = 扣掉其中仍保留的思考 token，规则与 `length_check.lengths()` 相同（只保留最后一条 user 之后的思考，第一步第 7 条）。两组的最终值与 `length_check.lengths()` 逐条相等（498/498、497/497，最终 prompt、去思考值、步数三项都相等）。
- **mercor 只有"按实际发送"一套**：它的 `prompt_tokens` 里思考基本未回传（第一步记录末尾的更正：相邻成功调用 n=11,006 上，增量 − completion − 工具输出 p10/p50/p90 = −913 / −75 / 68），口径上接近 open-athena 的"不含思考"，所以下表把它放在"不含思考"那一列，而不是"含思考"。它不是严格的不含思考：残差 p90 有 68、"减可见输出"的残差 p90 有 331，可能部分保留，未查明。
- 工具输出 token：open-athena = 下次 prompt − 本次 prompt − 本次 completion，包含每条约 33 token 的消息包装（第一步第 2 条）。其后有格式错误 user 消息的步、负增量步都不计（131k 组 145 步、65k 组 266 步），**每条轨迹的最后一步也不计**（后面没有下一次请求，见 1.2 的影响说明）。mercor 直接取 `call_log.tool_call_output_tokens`，只在其后存有 tool 消息时计。
- 工具输出字符：**shown** = 模型看到的输出正文（截断时为 `output_head` + `output_tail`，不含 JSON 包装；`output` 为空时取 `exception_info`，如 30 秒超时的报错，两组各 94 条）；**raw** = `extra.raw_output` 原长（超时时为空串，计 0，不含 `exception_info`，所以这几条 shown > raw）。`output` 非空又带 `exception_info` 的（131k 组 18 条、65k 组 9 条）只计 `output`，报错文本没算进去。mercor 没有原文，只有 shown。
- 被截断：按截断标记计（内容同时含 `"elided_chars"` 与 `Output too long.`），不按 raw > shown 计——65k 组 django__django-13837 第 70 步（0 起算第 69 步）shown 3,335、raw 3,343，没有标记，不是截断。
- mercor：`prompt_tokens=0` 的 448 次失败调用不计入任何 token 统计，也不算工具输出（后面那条 tool 消息是框架的解析报错，不是命令输出），但算进步数。4 个文件没有任何模型请求（1 个沙箱出错，3 个 polyglot-rust-c 只有 1 条消息），剩 263 条轨迹。

### 1.1 每条轨迹的上下文（最终一次请求 / 峰值）

| 数据 | n | 步数 p50/p95/max | 最终不含思考 p50/p90/p95/max（mercor：按实际发送，思考基本未回传） | 最终含思考 p50/p95/max | 峰值 > 65,536 / > 131,072 / > 262,144（不含思考；mercor：按实际发送） |
|---|---|---|---|---|---|
| open-athena 131k | 498 条 | 66 / 143 / 225 | 36,935 / 72,924 / 81,218 / 128,312 | 39,909 / 90,771 / 130,993 | 63 / 0 / 0（含思考 95 / 0 / 0） |
| open-athena 65k | 497 条 | 67 / 115 / 155 | 37,495 / 59,895 / 64,046 / 65,408 | 40,139 / 65,271 / 65,481 | 0 / 0 / 0（窗口就是 65,536） |
| mercor | 263 条 | 20 / 157 / 365 | 25,330 / 162,098 / 195,003 / 261,793 | 无此口径（思考基本未回传，见 1.3） | 69 / 36 / 0 |

- 峰值与最终值不同的轨迹（逐条比较实测）：不含思考 131k 组 7 条、65k 组 5 条；含思考 131k 组 116 条、65k 组 108 条。不含思考口径下两组峰值与最终值的分位数相同；含思考峰值 p50 为 40,306 / 40,984（最终 39,909 / 40,139）。mercor 的峰值与最终值分位数相同。
- mercor 的峰值 p50 25,330 与第一步第 10 条的 25,124 不同：第一步用索引里的 `max_prompt_tokens`，n=267，含上面 4 条没有请求的；其余分位数一致。

受影响因素：131k 组没有轨迹触到 131,072，但 65k 组几乎都顶在窗口上（p95 64,046），所以"最终上下文"在 65k 组被窗口截住，不能当自然长度用；我们的窗口是 262,144，比两组都大，open-athena 的长度分布只能代表 SWE-bench Verified 这类任务在 ≤131k 下的样子。mercor 是 Terminus 2（按键进 tmux），任务是 TB2.1，步数分布与我们的工具集不可直接比。

### 1.2 单次输出长度

**工具输出**（每步一次；131k 组有 2 步一次调多个工具，按一步合计）：

| 数据 | token n | token p50/p95/p99/max | 字符 n | shown p50/p95/p99/max | raw p50/p95/p99/max | 被截断 |
|---|---|---|---|---|---|---|
| open-athena 131k | 35,355 步 | 206 / 1,455 / 3,078 / 10,736 | 35,500 步 | 479 / 4,427 / 10,000 / 10,000 | 478 / 4,424 / 13,750 / 553,406,482 | 557 步（1.6%） |
| open-athena 65k | 32,909 步 | 207 / 1,446 / 3,101 / 10,519 | 33,175 步 | 494 / 4,523 / 10,000 / 10,000 | 494 / 4,523 / 14,717 / 333,594 | 564 步（1.7%） |
| mercor | 11,048 步 | 352 / 2,020 / 3,383 / 9,569 | 11,048 步 | 1,095 / 5,662 / 8,065 / 8,065 | 无原文 | 无标记 |

- 被截断 557 / 564 与第一步第 5 条的 569 / 577 不同：第一步按消息数、含多 attempt 行；这里剔除了多 attempt 行（其中分别有 12 / 13 条截断消息），单 attempt 行里每步至多一条截断消息，按步计与按消息计相同。
- **最后一步不计 token，p99/max 偏低**：每条轨迹最后一步、以及格式错误后的步不进 token 统计，而把窗口顶破的正是最后那次工具输出。65k 组 88 条 `ContextLimit` 轨迹的最后一步都有工具输出（字符计入了，token 没计）；mercor 263 条轨迹的最后一次调用只有 35 次存有 tool 消息（计入），另有 223 次成功的最后调用在 `call_log` 里有 `tool_call_output_tokens`（最大 3,495）但没有存消息，未计。所以 token 的 p99/max 略低估。
- **两份数据的 token 与字符口径不一致**：open-athena 的 token 含每条约 33 token 的消息包装，而 shown 字符不含 JSON 包装；mercor 的 token 取自 `call_log`（推断不含消息包装，未核实），shown 字符却含 Terminus 的提示前缀（"New Terminal Output:" 7,742 条、"Current Terminal Screen" 2,153 条、"Current terminal state" 269 条）。所以 p95 1,455 与 2,020 的对比混了两种口径，只能看量级。另：mercor 成功调用之后有 69 步的 tool 消息只是框架的解析报错（以 "Previous response had parsing errors" 开头，命令没执行），已剔除（作者 2026-12-01 决定剔除，当时按"953 条解析报错"描述；实测 953 = 69 条解析报错 + 884 条 warnings）；以 "Previous response had warnings" 开头的 884 条后面都跟着真实终端输出，暂保留（待作者确认），约 188 字符（p50）的警告前缀计入 shown。剔除前后 token p95 2,008 → 2,020。

**模型输出**（completion，含思考；括号内为其中思考）：

| 数据 | n | completion p50/p95/p99/max | 思考 p50/p95/p99/max |
|---|---|---|---|
| open-athena 131k | 35,992 次 | 87 / 830 / 1,452 / 6,578 | 23 / 303 / 580 / 6,528 |
| open-athena 65k | 33,584 次 | 88 / 839 / 1,418 / 6,212 | 23 / 308 / 575 / 6,147 |
| mercor | 11,340 次 | 447 / 4,423 / 10,920 / 62,909 | 182 / 2,351 / 9,355 / 62,634（= completion − 可见输出，推断） |

结论：

1. 单次工具输出 p95 约 1,450 token（open-athena 两组）/ 2,020 token（mercor），p99 约 3,100 / 3,400 token，最大约 1.07 万 token（两份口径不同，见上）。受影响因素：open-athena 输出在 1 万字符处截首尾，p99 以上被截平（shown p99 = max = 10,000），raw 的 p99 是 13,750 / 14,717 字符、最大 5.5 亿字符，**不截断时尾部会大得多**；最后一步不计，尾部略低估；只有 bash，读文件、搜索、测试输出都混在一起（分类见 Task 4）；mercor 只看可见文本。
2. mercor 的 shown p99 = max = 8,065 字符，恰为 8,065 的有 207 次、8,064 的 42 次、8,063 的 4 次，没有更长的——推断 Terminus 2 在约 8 千字符处有截断，但输出里没有截断标记，Terminus 源码未查，未核实（第一步第 13 条的 7,522 只是 2 条抽样）。
3. 模型单次输出远小于工具输出：open-athena completion p95 约 830 token，思考 p95 约 300 token（两者是各自独立的边际分位数，不是"p95 那一步里有 300 是思考"）。不含思考口径下每步留在上下文里的模型输出更小。受影响因素：mini-swe-agent 每步只发一条命令，我们的 agent 可能一次多个工具调用。

### 1.3 mercor 的"含思考 / 不含思考"无法分开——已更正第一步第 12 条

第一步第 12 条（2 条抽样）推断 mercor 的增量 ≈ 上一步 completion（含思考）+ 工具输出。全量相邻成功调用 n=11,006 上（`growth.py` 输出的 `residuals`；剔除解析报错步后，原为 n=11,075、−932 / −76 / 67、38 / 88 / 330）：

- 增量 − completion − 工具输出 p10/p50/p90 = −913 / −75 / 68：若思考全部回传，应是小的正常数（open-athena 约 33），这里中位数为负。
- 增量 − 可见输出（`user_output_tokens` + `tool_call_input_tokens`）− 工具输出 p10/p50/p90 = 39 / 88 / 331。

结论：mercor 的 `prompt_tokens` 里思考基本不整段回传（与百炼丢弃思考的情况更接近）；p90 的 331 可能是部分保留，或 `tool_call_output_tokens` 计数口径不同，未查明。因此 mercor 只报"按实际发送"一套，不做逐步扣除（`prompt_no_reasoning` 记 None，`peak_prompt_no_reasoning_over` 记 None 而不是 0 条）。这一更正已追加到第一步记录末尾的"更正（2026-11-30 追加）"（commit c014a6b），并由会话主 agent 独立复算一致；第一步第 12 条正文按只追加规则未改。

### 1.4 受哪些因素影响（本节汇总）

- open-athena 只有 bash 一个工具，输出在 1 万字符处截断；mercor 是按键进终端，只有可见文本，没有思考原文。
- 两份数据的窗口是 65k / 131k（mercor 最大 prompt 261,793），我们是 262,144：触顶比例不能直接搬过来。
- 每题单次（open-athena）或 3 次（mercor）运行，不能代替 T24-S 噪声底。

## 2. token 去向与阶段（第二步第 3 项，Task 4）

```bash
python3 -I scripts/offline-compaction/token_breakdown.py > breakdown.json   # 缺省同 growth.py：open-athena 131k、65k 两组 + mercor
```

口径（规则全文见脚本 docstring）：

- 每步的 `tool_tokens` 直接取 `growth.step_series` / `mercor_series`，口径与第 1 节相同（含约 33 token 包装、最后一步与格式错误后的步不计）。所以 open-athena 两组各类型的有 token 步数之和 = 第 1 节的 35,355 / 32,909，合计 14,257,354 / 13,374,425 token。
- **类型和阶段都是从 bash 命令文本推断的**，open-athena 只有 bash 一个工具。分类按"最后一个实际执行的程序"：跳过 `cd`/`export`/`echo` 等前缀和管道尾部的过滤器（`head`、`grep` 等）；`cat f | grep x` 算 search；`||` 右边当兜底，只在左边没有有效命令时才用；heredoc 写文件、`sed -i`、`git checkout`、`cp`/`mv`、python 正文里 `open(…, 'w')` 都算 edit；写完脚本接着运行（`cat > t.py <<EOF … EOF; python t.py`）按运行算。
- 一步多个工具调用（open-athena 131k 组 2 步）或多条按键（mercor 常见）：按顺序用换行连成一条复合命令再分类，即取最后一条。
- 阶段只看到当前步为止：当前是 edit → modify；第一次 edit 之前，run_test/run_other → reproduce，其余 → localize；之后，run_test/run_other → verify，其余 → localize。
- 占比 = 该类 tool token ÷ 全部 tool token（含未分类步）。p50/p95 是该类中每步 tool token 的分位数，n 为有 token 的步数。

### 2.1 open-athena：按类型

| 类型 | 131k 步数（有 token） | 131k 占比 | 131k p50/p95 | 65k 步数（有 token） | 65k 占比 | 65k p50/p95 |
|---|---|---|---|---|---|---|
| read_file | 8,670（8,602） | 43.1% | 418 / 2,606 | 8,457（8,367） | 45.1% | 429 / 2,648 |
| search | 8,302（8,295） | 15.7% | 107 / 974 | 7,775（7,750） | 15.7% | 107 / 956 |
| run_test | 4,297（4,269） | 17.7% | 355 / 2,067 | 3,784（3,745） | 15.9% | 336 / 1,901 |
| edit | 2,802（2,801） | 1.5% | 33 / 253 | 2,414（2,402） | 1.4% | 36 / 273 |
| run_other | 10,064（9,534） | 19.3% | 189 / 835 | 9,454（8,949） | 19.4% | 190 / 838 |
| inspect_env | 1,857（1,854） | 2.7% | 130 / 597 | 1,699（1,695） | 2.5% | 110 / 501 |
| 合计 | 35,992 步，498 条轨迹 | 14,257,354 token | | 33,584 步，497 条轨迹（1 步无命令、84 token 未分类） | 13,374,425 token | |

### 2.2 open-athena：按阶段

| 阶段 | 131k 步数（有 token） | 131k 占比 | 131k p50/p95 | 65k 步数（有 token） | 65k 占比 | 65k p50/p95 |
|---|---|---|---|---|---|---|
| reproduce | 3,135（3,127） | 7.8% | 235 / 1,034 | 3,190（3,184） | 8.2% | 227 / 1,016 |
| localize | 18,829（18,751） | 61.5% | 243 / 1,817 | 17,931（17,812） | 63.2% | 244 / 1,861 |
| modify | 2,802（2,801） | 1.5% | 33 / 253 | 2,414（2,402） | 1.4% | 36 / 273 |
| verify | 11,226（10,676） | 29.2% | 208 / 1,254 | 10,048（9,510） | 27.1% | 206 / 1,242 |

modify 与 edit 行相同，这是规则决定的（当前命令是 edit 就是 modify）。

结论（open-athena，两组一致）：

1. 读文件是最大的去处：约 43–45% 的工具输出 token，单步 p95 约 2,600 token，是各类型里最高的。搜索步数和读文件差不多，但单步小（p50 107），只占约 16%。运行测试和其他运行合计约 35%。edit 的输出几乎不占（1.5%，p50 约 35 token）。
2. 按阶段看，localize 占约 62%，verify 约 28%，reproduce 约 8%。localize 包含 edit 之后的读取与搜索（见 2.4），并不都是改代码之前的定位。

### 2.3 mercor：只报类型

**不报阶段**：Terminal-Bench 2.1 的任务大多是从零完成一个终端任务（装环境、写程序、处理数据），没有"复现 bug → 定位 → 修改 → 验证"的流程，套这个阶段规则没有意义。

**命令来源与覆盖**：mercor 存下来的 assistant 消息只有 Analysis/Plan 文字，**没有按键**（与 brief 里"按键在 assistant 内容的 JSON 里"不符）；`trajectory_output.command_history` 只记每条命令的第一行，且不按步对齐。所以命令改从 tool 消息里取："New Terminal Output:" 之后带 shell 提示符的行，加上紧随其后以 "> " 开头的续行（heredoc 或多行引号，可以还原出 heredoc 正文）。取不到命令的步不分类：

| mercor 步（11,788 次请求，267 个文件） | 步数 |
|---|---|
| 能分类 | 6,326 |
| 失败调用（`prompt_tokens=0`） | 448 |
| 成功调用但后面没有 tool 消息 | 292 |
| tool 消息是 "Current Terminal Screen"（重画整屏，会把旧命令也带上，不取）等 | 2,289 |
| "New Terminal Output" 但没有提示符行（命令还在运行，或者提示符已滚出） | 2,430 |

能分类的步覆盖 6,218,237 个 tool token 中的 4,574,610 个（73.6%）。

| 类型 | 步数 | 占全部 tool token | 占已分类 tool token | p50/p95 |
|---|---|---|---|---|
| read_file | 907 | 12.4% | 16.8% | 507 / 2,700 |
| search | 504 | 5.0% | 6.8% | 361 / 1,931 |
| run_test | 22 | 0.3% | 0.4% | 746 / 1,524 |
| edit | 386 | 8.5% | 11.6% | 1,150 / 3,092 |
| run_other | 4,061 | 44.8% | 61.0% | 428 / 2,287 |
| inspect_env | 446 | 2.6% | 3.5% | 148 / 1,437 |
| 未分类 | 5,462 | 26.4% | — | — |

- **edit 步在 mercor 里不小**（p50 1,150 token，而 open-athena 只有 33）：Terminus 是把按键打进 tmux，heredoc 写文件时终端会把整段 `> …` 回显出来，所以写文件的内容又作为"工具输出"进了上下文一次。这是 Terminus 的交互方式造成的，我们的 edit 工具不会这样。
- run_test 只有 22 步：TB 的判分测试不给 agent 看，agent 多用临时脚本或直接运行程序来自测，这些都算 run_other。
- **mercor 的分类明显不如 open-athena 可靠**（2.4 抽查 7/25 错），主要因为一步里常有多条命令，"取最后一条"会丢掉前面的 edit 或 grep；python heredoc 只是读文件打印时也算 run_other。所以上表只能看大致比例；2,289 + 2,430 步取不到命令，未分类部分并不是随机缺失的（长输出、长时间运行的命令更容易没有提示符行）。

### 2.4 抽查

抽样脚本没有提交（在会话临时目录）。方法：`growth.load_oa` 读两组，把所有非空的步命令放进一个池子；mercor 把所有能取到命令的步放进一个池子；用 `random.Random(seed)` 依次 `sample`，先 131k、再 65k、再 mercor。由我逐条判断"按 docstring 里六类的定义，合理的人会不会归到别的类"。

**分类**：

| 抽样 | 规则版本 | open-athena 错 | mercor 错 |
|---|---|---|---|
| 种子 20261201：131k 15 + 65k 15 + mercor 15 = 45 条 | 修正前 | 2/30 | 3/15 |
| 种子 20261202：各 10 条 = 30 条 | 修正后 | 0/20 | 4/10 |
| 合计 | | 2/50（4%） | 7/25（28%） |

- 第一次抽查后改了 3 处规则，每处都先补了测试，看到失败后再改：`python -m django test` 算 run_test（原来是 run_other）；`apt-cache`、`dpkg` 算 inspect_env；`||` 后面换行续写时保留兜底语义。修正后第一批 45 条里还剩 open-athena 1 条、mercor 2 条错。
- 剩下的错误：多行 `python -c` 查 Python 版本算成 run_other（应为 inspect_env）；mercor 一步里先 vim 改文件再 `head` 查看，算成 read_file；`grep; grep; sed -n` 算成 read_file，丢了搜索；`git checkout; python 改文件; make` 算成 run_other，丢了 edit；python heredoc 只打印文件行或源码，算成 run_other（应为 read_file）；python -c 打印配置，介于 run_other 和 inspect_env 之间（算错）。

**阶段**（131k 组，种子 20261201，抽 20 步）：20 步都符合规则本身；但按"这一步实际在做什么"判断，有 9 步不符：

- 4 步是 edit 之后查看自己改的地方（`grep pk_pattern`、`sed -n` 看刚改的行等），规则记为 localize，实际是在检查改动。
- 1 步在 edit 之前 `pip install` 是为了把复现跑起来，记为 localize。
- 1 步在 edit 之前用 `python -c` 检查模块能否导入，记为 reproduce，实际是探查。
- edit 之后 `rm` 清理临时文件、`echo COMPLETE_TASK…` 提交，都记为 verify（各 1 步）。
- 1 步在 edit 之后读 `tests/runtests.py`，是为了弄清楚怎么跑测试，记为 localize。

**"edit 之后的读取是不是大多在检查自己的改动"**：全量统计 edit 之后的 read_file/search 步，131k 组 8,291 步里有 39.1% 的命令提到了此前某个 edit 命令里出现过的文件名，15.5% 紧跟在 edit 之后；65k 组 7,730 步里分别是 34.6% 和 15.0%。按文件名匹配是粗略的：同名文件会多算；`cat > /tmp/fix.py <<EOF` 里用 python 改的目标文件没有算进来，会少算。结论：约三分之一，**不是大多数**，所以没有改规则。但 2.2 的 localize 里约有一部分（按上面估计为 edit 之后的 read/search 的 35–39%）其实是在检查改动。

### 2.5 受哪些因素影响

- **只有 bash**：open-athena 没有专门的读、改、搜工具，类型完全由命令文本推断；我们的 agent 有专门工具，类型是确定的，比例不能直接照搬，尤其是读文件的方式（`sed -n` 分段读、`cat` 整读）会不一样。
- **类型和阶段都是推断的**：分类误差见 2.4（open-athena 约 4%，mercor 约 28%）；阶段规则在 20 步抽查里按语义有 9 步不符，主要是 edit 之后的检查算进了 localize。
- **1 万字符截断**：open-athena 读大文件、跑测试的输出在 1 万字符处截断，read_file 和 run_test 的 p95 以上被压低；不截断时这两类的占比会更高。
- **最后一步不计 token**（第 1 节口径）：每条轨迹最后一步的输出不进统计；131k 组 run_other 有 530 步没有 token，其中 492 步是 `echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT` 提交步；65k 组是 505 步，其中 409 步是提交步。
- **mercor 只有可见文本**：命令是从终端回显里还原的，覆盖 73.6% 的 tool token；edit 步的 token 里包含 heredoc 的回显；token 口径与第 1 节相同，包括 69 步解析报错已剔除、884 条 warnings 前缀计入。
