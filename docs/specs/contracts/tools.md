# 契约：引擎工具（tools）

> 职责：runner 交给 pi-agent-core 的工具的名字、参数、上限、结果三态与风险。不写内部实现。

- **提供方**：`packages/engine-runner/src/tools/`（`result.ts`、`roots.ts`、`bash.ts`、`read.ts`、`edit.ts`、`write.ts`、`search.ts`）；工具清单 `TOOL_NAMES` 在 `core-agent.ts`；search 经 `Retriever`（`retrieval.md`）
- **调用方**：pi-agent-core 的执行循环（模型发起的工具调用）；runner 启动参数 `--tools`（见 `engine.md` 激活工具）；调用方拦截（`intercept_request` 里的 `toolName` / `input` 就是本文的工具名与参数）
- **相关设计**：design.md 3.13（工具结果三态）；decisions/019（工具边界 `ToolRoots`）、021（工具按验收最低要求实现）；T24 计划决定 #9、#10、#11、#12、#18、#24、#25

## 1. 接口

### 1.1 公共约定

- `ToolRoots = { read: string[]; write: string }`：工具可读的仓库根目录与唯一可写根目录（019）。`read` 包含 `write`。
- 结果三态 `ToolStatus = "complete" | "partial" | "failed"`：
  - `complete`：结果完整。
  - `partial`：结果被截断或缺了一部分；文本**首行**是 `[partial] <缺了什么>`，没有例外（硬链接警告排在它后面，见 1.3）。
  - `failed`：工具以错误结束（core 的约定是抛出异常），模型收到 `isError: true` 的工具结果，文本写明原因。
- 成功结果的 `details.status` 是 `complete` 或 `partial`；失败结果没有 `details.status`（core 用异常文本生成结果）。
- 工具清单 `TOOL_NAMES`：T24-5 起为 `["read", "edit", "write", "bash", "search"]`（#18）。

### 1.2 bash

| 项 | 约定 |
|---|---|
| 名字 | `bash` |
| 给模型的描述 | `Run a command with bash -c in <ToolRoots.write>. stdout and stderr are merged; output longer than 30000 characters keeps only the tail. The last line is the exit code, or why the command was stopped.` |
| 参数 | `command: string`（必填）；`timeoutSec?: integer`，1 ≤ 值 ≤ 1200，缺省 300（#25）。不符合时由 core 的参数校验拒绝，命令不执行 |
| 执行 | `bash -c <command>`，工作目录是 `ToolRoots.write`，stdin 为空；子进程单独成一个进程组 |
| 环境变量 | 继承 runner 进程的环境，但去掉名字匹配 `/KEY\|TOKEN\|SECRET\|PASSWORD\|CREDENTIAL/i` 的变量；不用白名单（#24） |
| 输出 | stdout 与 stderr 按到达顺序合并；超过 30000 字符时只保留末尾 30000 字符，首行写 `[partial] output truncated: showing last 30000 of N chars; re-run with head/tail/grep to see the rest`（N 为总字符数）；全文不保存（#12）；末行 `exit code: <n>` |
| 成功 | 退出码 0：`complete`（截断时 `partial`） |
| 失败 | 退出码非 0：按 `failed` 返回，文本照样带输出与 `exit code: <n>` 末行；被信号结束时末行为 `exit code: <信号名>` |
| 超时 | 到时向整个进程组发 `SIGKILL`，按 `failed` 返回，末行 `timed out after <秒> s; process group killed` |
| 中止 | 运行被中止（取消、清理）时同样向整个进程组发 `SIGKILL`，按 `failed` 返回，末行 `aborted; process group killed` |
| 后台进程 | 命令正常结束后，留在后台的子进程（`&`）先不结束；**运行结束时**（自然结束、失败、取消、runner 清理）runner 向本次运行中 bash 启动过的每个进程组发 `SIGKILL`，在中止 agent 之后、等它停下之前执行（因而在终止事件之前，等待超时也不影响）；某个组失败时其余照样尝试；组已不存在（ESRCH）或成员都已是僵尸进程（macOS 返回 EPERM）视为已结束（作者 2026-11-29："运行结束时杀掉 bash 的整个进程组"；返修 2）。runner 被强杀时可能残留，由容器整体回收 |
| 风险 | **高**：可执行任意命令，可读写 `ToolRoots` 之外的任何路径 |
| 可见性 | bash 能看到什么只能靠容器限定，`ToolRoots` 管不住它（hostile-set.md 第 5 节） |
| 重放 | `replay: "never"`：恢复会话时不得重放 |

### 1.3 路径边界（read / edit / write 共用，`resolveInRoots`；#10、#11）

| 项 | 约定 |
|---|---|
| 解析 | 相对路径按 `ToolRoots.write` 解析；绝对路径原样使用（`/testbed/...` 这类根内绝对路径可用）；先做词法规范化（`a/../../x` 按规范化结果判断） |
| 不支持 / 不展开 | 以 `~` 开头的路径与 `file:` URL（不分大小写）直接拒绝，不展开；`@` 开头的路径是普通相对路径（如 `@types/x`），不去掉 `@`；`$VAR` 不展开，按字面处理（#10；作者 2026-11-30 修订见变更记录） |
| 符号链接 | 解开全部符号链接（含中间目录）后再判断；只要真实路径在根内就允许（根内指向根内的链接可用）；路径不存在时（write 新建）取最深的已存在祖先的真实路径再拼上其余部分；**悬空链接**（链接存在、目标不存在）一律拒绝 |
| 读 / 写 | read 的真实路径必须在某个 `ToolRoots.read` 内；edit / write 必须在 `ToolRoots.write` 内；根本身也先取真实路径（macOS 的 `/var` → `/private/var`） |
| 拒绝的文本 | `~` 开头：`paths starting with ~ are not supported; use a path inside <ToolRoots.write>: <path>`；`file:` URL：`file: URLs are not supported; use a path inside <ToolRoots.write>: <path>`；`path is outside the <read\|write> roots: <path>`；词法上在根内、解开链接后在根外时为 `path is outside the <read\|write> roots after resolving symbolic links: <path>`；write 落在只读根内为 `path is in a read-only root: <path>`；悬空链接为 `path is a symbolic link whose target does not exist: <path>`；解析时的其他系统错误（链接成环 `ELOOP`、无权限 `EACCES`、路径含 NUL 字节等）为 `cannot resolve <path>: <错误码>`。`<path>` 是模型传入的原样字符串 |
| 打开 | 按检查得到的真实路径以 `O_NOFOLLOW` 打开：检查之后最后一级被换成链接时打开失败，按 `failed` 返回 `path changed to a symbolic link while being opened: <path>`；其他打开错误为 `cannot open <path>: <错误码>`。超过 64MB（67108864 字节）的文件不读，按 `failed` 返回 `<path> is <n> bytes, over the 64MB limit; use bash head or sed to look at parts of it`（read 与 edit 都适用）。中间目录在检查与打开之间被换成链接的竞态工具层不能消除，靠容器（hostile-set.md 第 4、5 节） |
| 落盘 | edit / write 一律"同目录临时文件 + `rename`"：临时文件名为 `.fp-<8 位十六进制>`，以 `wx`（独占创建）打开，重名时换名重试（最多 5 次）；失败时只删本次创建的临时文件。rename 替换的是目录项本身，不跟随链接，也不改动硬链接另一端的 inode；覆盖时保留原文件权限位。写入失败为 `cannot write <path>: <错误码>`。**已知限制**：rename 不看目标文件自身的权限位，只读（如 0444）文件也会被覆盖（目录可写即可）；写到一半进程崩溃时可能留下 `.fp-*` 临时文件 |
| 硬链接 | 只警告不拒绝（#11）。read 打开的文件 `nlink > 1` 时，结果中有一行 `[warning] <path> has <n> hard links; another name may be outside the tool roots`（首行；有 `[partial]` 时为第二行）；edit / write 覆盖的文件 `nlink > 1` 时首行为 `[warning] <path> had <n> hard links; it was replaced with a new file, so the other links keep the old content` |

### 1.4 read

| 项 | 约定 |
|---|---|
| 名字 | `read` |
| 给模型的描述 | `Read a text file. Output lines are numbered like cat -n. Shows at most 2000 lines or 50KB starting at offset (1-based); lines longer than 2000 characters are cut. A first line starting with [partial] says what was left out and how to continue. Paths are relative to <ToolRoots.write> or absolute inside the repository roots; paths starting with ~ and file: URLs are rejected, environment variables are not expanded.` |
| 参数 | `path: string`（必填）；`offset?: integer ≥ 1`（从 1 开始，缺省 1）；`limit?: integer ≥ 1`（最多显示的行数） |
| 输出 | 每行 `<行号右对齐 6 位>\t<内容>`（如 `     3\tx = 1`）；行号是文件中的真实行号；以换行结尾的文件不多算一行（N 按实际行数，不沿用 pi 多算一行的偏差） |
| 上限 | 一次最多 2000 行、内容 50KB（51200 字节，按原文字节加行间换行计，不含行号），先到为准；与 pi 相同（T2 现有轨迹 25 次 read 均未触及上限，沿用，021 决定 3） |
| 长行 | 超过 2000 字符的行只显示前 2000 字符，并在行尾加 ` [line cut: <总字符数> chars]` |
| partial | 因上限没显示完所请求的范围，或有长行被截时为 `partial`，首行 `[partial] ` 后接以 `; ` 连接的说明：`showing lines <s>-<e> of <N>; continue with offset=<e+1>`（字节上限先到时为 `showing lines <s>-<e> of <N> (50KB limit); continue with offset=<e+1>`）、`<k> lines longer than 2000 chars were cut` |
| limit 先到 | 模型给的 `limit` 在文件结束前用完时仍为 `complete`，末行加 `[<N-e> more lines; continue with offset=<e+1>]` |
| 空文件 | `complete`，文本 `(empty file)` |
| 失败 | 文件不存在 `file not found: <path>`；是目录 `<path> is a directory; use bash ls to list it`；前 8000 字节含 NUL 视为二进制 `<path> is a binary file; not shown`；offset 越过文件尾 `offset <o> is beyond end of file (<N> lines)`；不是普通文件（FIFO、设备等）`<path> is not a regular file`；越界见 1.3 |
| 风险 | 低：只读 `ToolRoots.read` 内的文件 |
| 重放 | `replay: "safe"` |

### 1.5 edit

| 项 | 约定 |
|---|---|
| 名字 | `edit` |
| 给模型的描述 | `Replace exactly one occurrence of oldText with newText in a file. oldText must match the file exactly, including whitespace and indentation; if it matches 0 times or more than once, the file is not changed and the error says how many matches were found. Paths are relative to <ToolRoots.write> or absolute inside the repository roots; paths starting with ~ and file: URLs are rejected, environment variables are not expanded.` |
| 参数 | `path: string`、`oldText: string`、`newText: string`（均必填） |
| 匹配 | 只做精确匹配，不做模糊匹配（不去行尾空白、不转弯引号、不归一 CRLF / BOM）（#9）；按不重叠出现次数计数 |
| 成功 | 恰好 1 处：替换后按 1.3 落盘，`complete`，文本 `replaced 1 match in <path> (line <行号>)`（行号是匹配开始处） |
| 失败（文件逐字节不变） | `oldText` 为空：`oldText must not be empty`；0 处：`0 matches for oldText in <path>; file unchanged. oldText must match the file exactly, including whitespace and indentation`；≥ 2 处：`<n> matches for oldText in <path>; file unchanged. Add surrounding lines to oldText so that it matches exactly once`；文件不存在：`file not found: <path>`；不是合法 UTF-8：`<path> is not valid UTF-8; edit it with bash`（写回会损坏其余字节）；越界见 1.3 |
| 风险 | 中：只改 `ToolRoots.write` 内的文件 |
| 重放 | `replay: "never"` |

### 1.6 write

| 项 | 约定 |
|---|---|
| 名字 | `write` |
| 给模型的描述 | `Write content to a file, creating missing parent directories. An existing file is overwritten and the result says so. Paths are relative to <ToolRoots.write> or absolute inside the repository roots; paths starting with ~ and file: URLs are rejected, environment variables are not expanded.` |
| 参数 | `path: string`、`content: string`（均必填） |
| 成功 | 按 1.3 落盘，`complete`；新建：`created <path> (<字节数> bytes)`；覆盖：`overwrote existing file (<旧字节数> bytes): <path> (<新字节数> bytes)` |
| 失败 | 目标是目录：`<path> is a directory`；只读根、越界见 1.3 |
| 风险 | 中：只写 `ToolRoots.write` 内的文件 |
| 重放 | `replay: "never"` |

### 1.7 search

| 项 | 约定 |
|---|---|
| 名字 | `search` |
| 给模型的描述 | `Search file contents with a regular expression (POSIX extended, like grep -E: use [0-9], not \d). path is a directory or file to search (default: the working directory). Each hit is shown as path:line: text. Shows at most maxHits hits (default 100) or 50KB; lines longer than 500 characters are cut. Binary files, devices and directories named .git, node_modules, .venv, venv, __pycache__, .tox, dist, build or .mypy_cache are skipped unless path points into them; symbolic links inside directories are not followed. A first line starting with [partial] says what was left out. Paths are relative to the working directory or absolute inside the repository roots; paths starting with ~ and file: URLs are rejected, environment variables are not expanded.` |
| 参数 | `pattern: string`（必填）；`path?: string`；`ignoreCase?: boolean`；`maxHits?: integer ≥ 1`（缺省 100）。没有 pi grep 的 `glob`、`literal`、`context`、`limit`：多给的参数由 core 的参数校验拒绝，工具不执行 |
| 执行 | 经 `Retriever.search`（`retrieval.md`）；MVP 唯一实现是 grep（018 决定 9），边界、遍历与三态见 `retrieval.md` 第 2 节 |
| 输出 | 每条命中一行 `<path>:<行号>: <内容>`（与 pi 相同）；`<path>` 在 `ToolRoots.write` 内时相对它，否则为绝对路径；有命中文件带多个硬链接时一行 `[warning] <k> hit files have multiple hard links; another name may be outside the tool roots: <路径>, …`（单数为 `1 hit file has`；`retrieval.md` 1），排在 `[partial]` 之后、命中之前 |
| 成功 | 有命中：`complete`；没有命中：`complete`，文本 `No matches found`（与 pi 相同） |
| partial | 首行 `[partial] <Retriever 的 missing>`：超过 `maxHits` 或 50KB、有行被截、有命中在根外被丢弃、部分文件无法读取（`retrieval.md` 2.3） |
| 失败 | `failed`，文本为 `Retriever` 的 `missing`：grep 的 stderr 原文（正则非法、路径不存在）、越界拒绝（1.3）、`search aborted`、`search timed out after 300 s` |
| 风险 | 低：只读 `ToolRoots.read` 内的文件 |
| 重放 | `replay: "safe"` |

## 2. 行为约定

- 所有工具调用先经调用方拦截（`engine.md` 2.2）；被拦截拒绝时工具不执行，模型收到拒绝原因。
- 工具只在 `ToolRoots` 内读写（bash 除外，见 1.2 可见性）。
- 工具结果文本必须让模型知道是否完整、缺了什么、失败原因；`partial` 只写在文本首行，不另加字段。

## 3. 错误与状态语义

| 情况 | 返回或抛出什么 | 调用方应如何处理 |
|---|---|---|
| 参数不合法（缺 `command`、`timeoutSec` 越界） | core 参数校验失败，`isError: true`，命令不执行 | 模型自行修正参数 |
| 退出码非 0 | `failed`，文本含输出与 `exit code: <n>` | 模型读输出决定下一步 |
| 超时 / 中止 | `failed`，进程组已被 `SIGKILL` | 超时可用更大的 `timeoutSec` 重试（上限 1200） |
| 输出过长 | `partial`，首行说明截断 | 用 `head`/`tail`/`grep` 重跑 |
| `bash` 无法启动 | `failed`，文本为启动错误 | 部署问题，按工具失败处理 |
| 文件工具路径越界、只读根、悬空链接 | `failed`，文本说明原因（1.3） | 换成根内路径 |
| edit 0 处或多处匹配 | `failed`，文件不变，文本写明匹配次数 | 重新 read 后给出逐字一致、唯一的 `oldText` |
| read 超过上限或有长行 | `partial`，首行说明缺了什么与怎样继续 | 按提示的 `offset` 继续读 |
| 硬链接 | 照常执行，首行警告（1.3） | 留意内容可能来自根外 |
| search 正则非法、路径不存在 | `failed`，文本为 grep 的报错 | 修正 pattern / path；不能当成"没有结果" |
| search 命中超过 `maxHits` | `partial`，首行说明还有更多 | 缩小 pattern / path，或加大 `maxHits` |

## 4. 示例

正常：

```json
{"command": "ls"}
→ {"content":[{"type":"text","text":"README.md\nsrc\nexit code: 0"}],"details":{"status":"complete","exitCode":0}}
```

错误（退出码非 0，`isError: true`）：

```json
{"command": "cat missing.txt"}
→ "cat: missing.txt: No such file or directory\nexit code: 1"
```

## 5. 变更记录

| 日期 | 变更 | 关联决策 | 受影响的调用方 |
|---|---|---|---|
| 2026-11-29 | 初版：公共约定（`ToolRoots`、三态）与 bash | T24-2；#12、#24、#25（作者 2026-11-29："T24-2 的几项都按你的建议"） | engine-runner、T24-4/5（追加工具）、T24-S 评测 |
| 2026-11-29 | bash：运行结束时结束本次运行启动过的全部进程组（含已正常退出、留下后台子进程的命令）；工具描述的末行说明改为"退出码或命令被停止的原因" | 作者 2026-11-29（T24-2 返修 1） | engine-runner、T24-S 评测 |
| 2026-11-30 | 新增 read / edit / write（1.4–1.6）与路径边界（1.3）；`TOOL_NAMES` 改为 `read, edit, write, bash` | T24-4；#9、#10、#11、#18（作者 2026-11-30："都按建议"）；021 决定 3 | engine-runner、调用方拦截（新工具名）、T24-5、T24-S 评测 |
| 2026-11-30 | 路径：`~` 开头与 `file:` URL 改为直接拒绝，`@` 开头按普通相对路径；`[partial]` 恒在首行，硬链接警告排其后；临时文件改名 `.fp-<8 位十六进制>`、重名重试；64MB 上限；系统错误统一为 `cannot resolve/open/write <path>: <错误码>`；写明 rename 的两条已知限制 | T24-4 返修 1；作者 2026-11-30："除以下两处外都按建议：1. 第 1 条：拒绝 `~` 和 `file://` 开头的路径；`@` 开头的路径按普通相对路径处理……2. 第 5 条临时文件：改为“固定前缀 + 随机后缀”的短名字……" | engine-runner、T24-S 评测 |
| 2026-11-30 | 新增 search（1.7，经 `retrieval.md` 的 `Retriever`）；`TOOL_NAMES` 改为 `read, edit, write, bash, search` | T24-5；018 决定 9；#11、#18；021 决定 3 | engine-runner、调用方拦截（新工具名）、T24-S 评测 |
| 2026-11-30 | search 返修 1：描述写明默认排除的目录与 50KB 上限；硬链接警告合成一行；超时（`retrieval.md` 变更记录） | 作者 2026-11-30："除以下三处外都按建议……" | engine-runner、T24-S 评测 |
