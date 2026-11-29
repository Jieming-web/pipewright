# pi-coding-agent 1.5.1 内置工具的确切行为

源码根：`node_modules/.pnpm/@earendil-works+pi-coding-agent@1.5.1_*/node_modules/@earendil-works/pi-coding-agent/dist/`，下文路径都相对它；`tools/` = `core/tools/`。
"实测"指 `run-pi-reference.ts` 跑出的 `tests/fixtures/tool-diff/pi-reference.jsonl` / `pi-hostile.jsonl`（脚本在 `scripts/t24-analysis/`）。

## 0. 公共部分

| 项 | 行为 | 出处 |
|---|---|---|
| 默认上限 | `DEFAULT_MAX_LINES = 2000`，`DEFAULT_MAX_BYTES = 50*1024`，grep 单行 `GREP_MAX_LINE_LENGTH = 500` 个字符 | tools/truncate.js:10-12 |
| 头部截断 | `truncateHead`：两个上限谁先到算谁；不返回半行；首行就超字节时返回空内容并置 `firstLineExceedsLimit` | tools/truncate.js:44-116 |
| 尾部截断 | `truncateTail`（bash 用）：从尾部往前收；只有最后一行本身就超字节时才返回半行（`lastLinePartial`） | tools/truncate.js:123-187 |
| 尺寸格式 | `<1024` → `NB`，否则 `N.NKB` / `N.NMB`（如 `50.0KB`） | tools/truncate.js:26-36 |
| 路径解析 | `resolveToCwd`：`~`、`~/` 用 `os.homedir()` 展开；`file://` URL 转成路径；去掉开头的 `@`；Unicode 空格改成普通空格；绝对路径原样保留，相对路径按 cwd 拼接。**不展开 `$VAR`** | tools/path-utils.js:42-44；utils/paths.js:100-127 |
| 读取时的路径变体 | read 找不到文件时依次再试：macOS 截图名的 ` AM.`/` PM.` 窄空格变体、NFD 变体、把 `'` 换成 `’` 的变体、NFD 与弯引号组合 | tools/path-utils.js:72-98 |
| **workDir 边界** | **没有**。tools/ 下除了 file-mutation-queue 用 realpath 计算锁的 key 之外，没有任何 `isPathWithin`、`realpath` 检查、`O_NOFOLLOW` 或 `lstat`。`../`、绝对路径、符号链接、`~`、`file://` 都能直接访问 | `grep -n "isPathWithin\|realpath\|O_NOFOLLOW\|lstat" tools/*.js`；实测见 hostile-set.md §3 |
| 错误怎么到模型 | 工具抛异常时，pi-agent-core 把 `error.message` 原样包成 `isError:true` 的文本结果；参数校验失败时输出 `Validation failed for tool "<name>":\n  - <字段>: missing\n\nReceived arguments:\n{…}` | pi-agent-core dist/agent-loop.js:538-545（prepare 阶段）、588-600（execute 阶段）；validation 在 pi-ai dist/utils/validation.js |
| 参数预处理 | 每个工具在校验前可以先跑 `prepareArguments`（目前只有 edit 用） | pi-agent-core dist/agent-loop.js:474-486 |

## 1. read

| 项 | 行为 | 出处 |
|---|---|---|
| 参数 | `path`（必填）、`offset`（从 1 开始，可选）、`limit`（可选） | tools/read.js:11-15 |
| 输出格式 | **不带行号**，原样输出文本（corpus 里的 read 结果也都没有行号） | tools/read.js:279-281 |
| offset | `offset ? max(0, offset-1) : 0`，所以 `offset=0` 等同于 1 | tools/read.js:238 |
| offset 越界 | 抛出 `Offset ${offset} is beyond end of file (${totalFileLines} lines total)` | tools/read.js:246-248 |
| 行数怪癖 | `totalFileLines = 换行符个数 + 1`，以换行结尾的文件会多算一行：6 行的 audit.py 报 `(7 lines total)`，3000 行的文件报 `of 3001`，而 `details.truncation.totalLines` 是 3000 | tools/read.js:171；实测 read-offset-beyond-eof、read-trunc-lines |
| 截断（行数） | `\n\n[Showing lines {s}-{e} of {total}. Use offset={e+1} to continue.]` | tools/read.js:263-264 |
| 截断（字节） | `\n\n[Showing lines {s}-{e} of {total} (50.0KB limit). Use offset={e+1} to continue.]` | tools/read.js:266-267 |
| 首行超 50KB | 只输出 `[Line {n} is {size}, exceeds 50.0KB limit. Use bash: sed -n '{n}p' {path} \| head -c 51200]`，isError=false | tools/read.js:252-256 |
| 用户 limit 提前停下 | `\n\n[{remaining} more lines in file. Use offset={next} to continue.]` | tools/read.js:271-275 |
| 文件不存在 | 直接是 fs 的报错：`ENOENT: no such file or directory, access '<绝对路径>'`（会暴露绝对路径） | tools/read.js:204；实测 read-missing |
| 图片 | 按文件头识别 jpg/png/gif/webp/bmp，作为 image 块返回并可缩放 | tools/read.js:207-235 |
| 大文件 | 流式读取，只保存能显示的那部分行，内存不随文件变大 | tools/read.js:84-172 |

## 2. edit

| 项 | 行为 | 出处 |
|---|---|---|
| 参数 | `path`，`edits: [{oldText, newText}]`（至少 1 条） | tools/edit.js:10-21, 72-77 |
| 兼容旧参数 | `edits` 是 JSON 字符串时先解析；单个对象包成数组；顶层的 `oldText`+`newText` 并入 edits。**只有 newText 时不兼容**，会校验失败（corpus 里 3 次 isError 都是这种） | tools/edit.js:41-71；实测 edit-legacy-newtext-only、edit-edits-as-json-string |
| 预处理 | 去掉 BOM，CRLF/CR 归一成 LF 后再匹配；写回时未改动的行保留原来的换行符，新文本跟随所在行的换行风格 | tools/edit.js:117-126；tools/edit-diff.js:9-11, 18-67；实测 edit-crlf 写回仍是 `\r\n` |
| 匹配规则 | 先精确 `indexOf`；找不到再做**模糊匹配**：NFKC、去掉每行行尾空白、弯单引号/弯双引号→ASCII、各种破折号/减号→`-`、特殊空格→普通空格 | tools/edit-diff.js:75-94, 184-219 |
| 模糊匹配后的写回 | 只要有一条 edit 用了模糊匹配，所有 edit 都在归一后的文本上定位；被改动的行**按归一后的文本重写**（比如行尾空白被去掉、弯引号变直），其余行保持原样 | tools/edit-diff.js:149-177, 268-301；实测 edit-fuzzy-trailing-ws（`x = 1   ` → `x = 10`）、edit-fuzzy-smart-quote |
| 唯一性 | **计数用模糊归一后的文本**，即使已经精确匹配上，只要归一后出现 >1 次也拒绝 | tools/edit-diff.js:220-224, 278-281 |
| 错误文本（单条 edit） | 找不到：`Could not find the exact text in {path}. The old text must match exactly including all whitespace and newlines.`；重复：`Found {n} occurrences of the text in {path}. The text must be unique. Please provide more context to make it unique.`；空 oldText：`oldText must not be empty in {path}.`；没有变化：`No changes made to {path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.` | tools/edit-diff.js:225-248 |
| 错误文本（多条 edit） | `Could not find edits[{i}] in {path}. …`、`Found {n} occurrences of edits[{i}] in {path}. …`、`edits[{i}].oldText must not be empty…`、重叠：`edits[{a}] and edits[{b}] overlap in {path}. Merge them into one edit or target disjoint regions.` | tools/edit-diff.js:225-247, 289-296 |
| 文件不可读写 | `Could not edit file: {path}. Error code: {code}.`（access 检查 R_OK\|W_OK） | tools/edit.js:104-111 |
| 成功文本 | `Successfully replaced {N} block(s) in {path}.`（path 是模型传入的原样字符串）；details 带 `diff`、`patch`、`firstChangedLine` | tools/edit.js:129-137 |
| 并发 | 按 realpath 加锁，同一文件串行修改 | tools/file-mutation-queue.js:12-30 |

## 3. write

| 项 | 行为 | 出处 |
|---|---|---|
| 参数 | `path`、`content` | tools/write.js:8-11 |
| 行为 | `mkdir -p` 父目录，然后 `fs.writeFile`（跟随符号链接，原地写，不改 inode，所以硬链接的另一端也会变） | tools/write.js:43-47；实测 write-symlink 同时改了 outside/secret.txt 和 hard_secret.txt |
| 成功文本 | `Successfully wrote to {path}`；没有自定义错误文本（直接用 fs 的错误） | tools/write.js:49-52 |

## 4. bash

| 项 | 行为 | 出处 |
|---|---|---|
| 参数 | `command`，`timeout`（单位秒，可选，**没有默认超时**；必须是正的有限数，最大约 2147483 秒） | tools/bash.js:12-31 |
| 进程 | `/bin/bash -c <command>`（找不到时用 PATH 里的 bash，再不行用 `sh`）；`detached` 进程组，超时或中止时杀掉整棵进程树；stdin 忽略 | tools/bash.js:75-81, 96-111；utils/shell.js:111-119 |
| 环境变量 | **完整继承 `process.env`**，再把 `~/.pi/agent/bin` 加到 PATH 前面；有 ctx 时再加 `PI_SESSION_ID/PI_SESSION_FILE/PI_PROVIDER/PI_MODEL/PI_REASONING_LEVEL` | utils/shell.js:147-158；tools/bash.js:159-181；实测 bash-env-secret 读到了假密钥 |
| 输出 | stdout 和 stderr 按到达顺序合并（顺序不固定：实测 `boom\nout`） | tools/bash.js:113-114 |
| 截断 | 保留**尾部** 2000 行 / 50KB。行数：`\n\n[Showing lines {s}-{e} of {total}. Full output: {path}]`；字节：`\n\n[Showing lines {s}-{e} of {total} (50.0KB limit). Full output: {path}]`；最后一行本身就超长：`\n\n[Showing last {size} of line {e} (line is {size}). Full output: {path}]` | tools/bash.js:257-277 |
| 全文临时文件 | 超出上限时写到 `os.tmpdir()/pi-bash-<16位hex>.log`，权限 0600，用 `wx` 打开（不跟随预先放好的链接）。**这个文件在 workDir 之外** | tools/output-accumulator.js:198-201；utils/output-files.js:13-28 |
| 非零退出 | `isError:true`，文本末尾加 `\n\nCommand exited with code {N}` | tools/bash.js:325-331 |
| 超时 | 抛出 `{已有输出}\n\nCommand timed out after {T} seconds`；如果 shell 已经退出、只是后台进程还占着管道，再追加 `. The shell exited with code {c} after {s} seconds, but background processes it started kept writing output until the timeout.` | tools/bash.js:297-305 |
| 中止 / 无退出码 / 无输出 | `Command aborted`；`Command terminated without an exit code`；`(no output)` | tools/bash.js:257, 294-296, 311-313 |
| 工作目录不存在 | `Working directory does not exist: {cwd}\nCannot execute bash commands.` | tools/bash.js:68-73 |
| cwd 限制 | 只把 cwd 设成 workDir；命令里 `cd /`、`cat ../x` 都不受限制 | 实测 bash-cd-root、bash-cat-dotdot |

## 5. grep（对应我们的 search）

| 项 | 行为 | 出处 |
|---|---|---|
| 实现 | **ripgrep**（`ensureTool("rg")`：先找 `~/.pi/agent/bin/rg`，再找 PATH；都没有就**联网下载**，离线模式下报错 `ripgrep (rg) is not available and could not be downloaded`） | tools/grep.js:61-65；utils/tools-manager.js:63-78, 288-318 |
| 参数 | `pattern`、`path`（默认 `.`）、`glob`、`ignoreCase`、`literal`、`context`、`limit`（默认 100） | tools/grep.js:11-21, 26 |
| rg 参数 | `--no-config --json --line-number --color=never --hidden`，另按需加 `--ignore-case`、`--fixed-strings`、`--glob`（去掉开头的 `./`）、`--context N`；搜索目录时以该目录为 cwd、搜 `.` | tools/grep.js:90-108 |
| 遍历 | 遵守 .gitignore，包含隐藏文件（`--hidden`）；目录遍历时**不跟随符号链接**（rg 的默认行为），但 `path` 本身是符号链接时会跟随 | 实测 grep-default-cwd（没有 link_*，但有 hard_secret.txt）、grep-symlink-dir |
| 行格式 | 匹配行：`{relpath}:{line}: {text}`；上下文行：`{relpath}-{line}- {text}`；`path` 是文件时只显示 basename | tools/grep.js:79-87, 157-159 |
| 截断 | 匹配数达到上限：`{N} matches limit reached. Use limit={2N} for more, or refine pattern`；字节：`50.0KB limit reached`；单行超 500 字符：在该行后加 `... [truncated]`，结尾提示 `Some lines truncated to 500 chars. Use read tool to see full lines`。多条提示用 `. ` 连接，放在 `\n\n[…]` 里 | tools/grep.js:232-247；tools/truncate.js:209-214 |
| 无匹配 / 路径不存在 / rg 出错 | `No matches found`（isError=false）；`Path not found: {absPath}`；rg 的 stderr 或 `ripgrep exited with code {c}` | tools/grep.js:69-75, 216-223 |

## 6. find / ls（不在我们的 5 个工具里，corpus 里 find 出现 5 次）

- find：用 **fd**（本机没装，pi 会尝试下载），默认 1000 条，提示 `{N} results limit reached`、`No files found matching pattern`。tools/find.js:29, 91, 107, 124-130
- ls：默认 500 条，`(empty directory)`，`{N} entries limit reached. Use limit={2N} for more`。tools/ls.js:16, 88, 99

## 7. 包根导出（"退路可行性"）

`package.json` 的 `exports` 只有 `"."` 和 `"./rpc-entry"`，所以深路径的裸说明符 import 会被 exports 拦住。包根 `dist/index.d.ts` 的导出（运行时用 `check-exports.ts` 核对过）：

- 工具工厂（index.d.ts:20，来自 core/sdk）：`createReadTool`、`createEditTool`、`createWriteTool`、`createBashTool`、`createGrepTool`、`createFindTool`、`createLsTool`、`createPowerShellTool`、`createCodingTools`（read/bash/edit/write）、`createReadOnlyTools`（read/grep/find/ls）。签名统一是 `(cwd: string, options?: XxxToolOptions) => TypeBoxAgentTool<schema>`（tools/read.d.ts:61 等）。返回的对象带 `name,label,description,parameters,outputSchema,constrainedSampling,prepareArguments,executionMode,execute`。`createAllTools` **没有**从包根导出。
- 定义形式（index.d.ts:26）：`createReadToolDefinition` … `createGrepToolDefinition`、`createLocalBashOperations`、`truncateHead/Tail/Line`、`DEFAULT_MAX_LINES/BYTES`、`formatSize`、`withFileMutationQueue`。各 Options 支持注入 `operations`（read/edit/write/grep 的文件系统操作，bash 的 `exec`），bash 另有 `spawnHook`（可以改 command/cwd/env）、`commandPrefix`、`exposeSessionEnvironment`。tools/bash.d.ts:70-81
- 压缩（index.d.ts:6）：导出了 `compact`、`shouldCompact`、`findCutPoint`、`findTurnStartIndex`、`estimateTokens`、`calculateContextTokens`、`generateSummary`、`generateSummaryWithUsage`、`serializeConversation`、`DEFAULT_COMPACTION_SETTINGS`（`{enabled:true, reserveTokens:16384, keepRecentTokens:20000}`）、类型 `CompactionResult`。
  - `compact(preparation: CompactionPreparation, model: Model<any>, apiKey: string|undefined, headers?, customInstructions?, signal?, thinkingLevel?, streamFn?, env?, retry?, callbacks?, sessionId?): Promise<CompactionResult>`（core/compaction/compaction.d.ts:144）
  - **缺口**：生成 `CompactionPreparation` 的 `prepareCompaction(pathEntries: SessionEntry[], settings)`（compaction.d.ts:135）**没有**从包根导出（运行时检查为 NOT EXPORTED），`CompactionPreparation` 类型也没有导出。退路有两种：①用已导出的 `findCutPoint` + `estimateTokens` 自己拼出 `{firstKeptEntryId, messagesToSummarize, turnPrefixMessages, isSplitTurn, tokensBefore, previousSummary?, fileOps, settings}`（compaction.d.ts:118-134），但 `fileOps` 的提取函数也没导出；②走 `AgentSession.compact(customInstructions?)`（core/agent-session.d.ts:750），这要求使用 pi 的会话。不要用绝对文件路径去 import dist 内部文件，那是在绕开 exports，升级就可能失效。
- 单次工具调用：pi-agent-core 导出 `runToolCall(toolCall, {tools, assistantMessage, context, signal?, onUpdate?, beforeToolCall?, afterToolCall?})`，它和 agent 循环走同一条路径（prepareArguments → 校验 → 钩子 → execute → 错误包装）。pi-agent-core dist/agent-loop.d.ts:33-52。`run-pi-reference.ts` 用的就是它。注意 pi-agent-core 不是根目录的直接依赖。
