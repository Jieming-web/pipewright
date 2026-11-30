# 契约：代码检索（retrieval）

> 职责：可替换的检索接口 `Retriever` 的输入输出、结果三态与 grep 实现的行为。不写内部实现。

- **提供方**：`packages/engine-runner/src/retriever.ts`（接口与唯一实现 `createGrepRetriever`）
- **调用方**：search 工具（`tools.md` 1.7）；以后接公司已有的大规模代码搜索时作为 `Retriever` 的另一个实现，工具与调用方不变
- **相关设计**：design.md 3.13（代码检索、证据三态）；decisions/018 决定 9（grep 是 MVP 唯一实现，不引入框架）、019（`ToolRoots`）、021（工具按验收最低要求实现）；T24 计划决定 #10、#11、#18

## 1. 接口

```ts
interface Hit { path: string; line: number; text: string }
interface SearchQuery { pattern: string; path?: string; ignoreCase?: boolean; maxHits?: number }
interface SearchResult { status: ToolStatus; hits: Hit[]; missing?: string; warning?: string }
interface Retriever { search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult> }
```

| 字段 | 约定 |
|---|---|
| `pattern` | 正则表达式；grep 实现按 POSIX 扩展正则（`grep -E`）解释 |
| `path` | 搜索的目录或文件；缺省为 `ToolRoots.write`；按 `tools.md` 1.3 的 `resolveInRoots(…, "read")` 检查（`~`、`file:` 拒绝，解开全部符号链接后必须在某个 read 根内） |
| `ignoreCase` | 不区分大小写，缺省 `false` |
| `maxHits` | 最多返回的命中数，缺省 100（与 pi 相同） |
| `Hit.path` | 命中文件的真实路径：在 `ToolRoots.write` 内时为相对它的路径（如 `sub/b.py`），否则为绝对路径 |
| `Hit.line` | 从 1 开始的行号 |
| `Hit.text` | 命中行的内容；超过 500 字符时只留前 500 字符并接 ` [line cut: <总字符数> chars]` |
| `status` | `complete`：全部命中都在 `hits` 里（含 0 条）；`partial`：缺了一部分，`missing` 写明缺了什么；`failed`：搜索没有完成，`hits` 为空，`missing` 写明原因 |
| `missing` | `partial` 时为以 `; ` 连接的说明（见 2.3）；`failed` 时为失败原因 |
| `warning` | 有命中文件 `nlink > 1` 时为一行 `[warning] <k> hit files have multiple hard links; another name may be outside the tool roots: <路径>, …`（`<k>` 为 1 时写 `1 hit file has`）（最多列 5 个路径，更多时以 `, …` 结尾）；没有时省略 |

`Retriever.search` 不抛出：预期内的失败都以 `status: "failed"` 返回。

## 2. 行为约定（grep 实现 `createGrepRetriever(roots)`）

### 2.1 命令与外部程序

- 执行 `grep -r -n -H -I -E -D skip --null --exclude-dir=<名字>… [-i] -- <pattern> <真实路径>`，不经 shell。只用 BSD grep（macOS）与 GNU grep（Linux 容器）都支持的选项：`-H` 保证搜单个文件时也输出文件名（GNU 默认不输出），`--null` 让文件名以 NUL 结尾（文件名含 `:` 也能正确拆分），`-D skip` 跳过设备与 FIFO（BSD grep 遍历时会打开 FIFO 并一直等下去）。
- 要求 PATH 上有 BSD grep 或 GNU grep ≥ 2.12。不支持 BusyBox grep。
- 二进制文件（`-I`）、设备与 FIFO 不搜；隐藏文件照常搜；不看 `.gitignore`。
- **默认排除的目录**（按目录名，任意深度）：`.git`、`node_modules`、`.venv`、`venv`、`__pycache__`、`.tox`、`dist`、`build`、`.mypy_cache`（作者 2026-11-30）。`path` 明确指向被排除的目录或其中的路径时照常搜索：`path` 的真实路径相对所在 read 根的各级目录名（含 `path` 自身的名字，`path` 是根本身时为根目录名）中出现的名字，本次不排除。原因：两种 grep 的 `--exclude-dir` 都会跳过名字匹配的**命令行**目录（2026-11-30 在 BSD 2.6.0-FreeBSD 与 GNU 3.8 上实测：`--exclude-dir=build` 时搜 `<根>/build` 没有结果）。
- 正则方言是 POSIX 扩展正则：`\s`、`\w`、`\b` 两种 grep 都支持；`\d` 在 BSD grep 中是数字，在 GNU grep 中只匹配字母 `d`，应写 `[0-9]`。

### 2.2 不越界

- 显式的 `path` 先按 `resolveInRoots(…, "read")` 检查，传给 grep 的是检查得到的真实路径（不是符号链接）。
- **遍历时不跟随符号链接**：BSD grep `-r` 的缺省（`-p`：不跟随任何符号链接）与 GNU grep ≥ 2.12 的 `-r`（只跟随命令行上的符号链接）都如此；命令行上只有真实路径，所以目录里指向根外的链接（文件或目录）都不会被搜到。不用 `-R`、`-S`、`-O`。2026-11-30 在 macOS（`grep (BSD grep, GNU compatible) 2.6.0-FreeBSD`）与 SWE-bench 容器（`grep (GNU grep) 3.7`）上实测：对抗样本的 `link_rel.txt`、`link_abs.txt`、`link_dir` 均未被搜到。
- **命中后再检查一次**：对每个命中文件取真实路径，不在任何 read 根内的命中丢弃并计数，结果为 `partial`（见 2.3）。这一步只保证根外的内容不返回给模型，**不能防竞态**：检查之后、grep 打开之前 `path` 或中间目录被换成链接时，grep 已经读过根外的文件。竞态与跟随链接的 grep 实现靠容器只挂载仓库（hostile-set.md 第 4、5 节）。
- **硬链接**：命中文件 `nlink > 1` 时照常返回，并在 `warning` 中合成一行警告（#11 只警告不拒绝；hostile-set.md 的"过滤或标注"取标注）。

### 2.3 三态

| 情况 | 状态 | `missing` |
|---|---|---|
| grep 退出码 0，命中不超过 `maxHits` | `complete` | — |
| grep 退出码 1（无命中） | `complete`，`hits` 为空 | — |
| 命中超过 `maxHits`（读到第 `maxHits + 1` 条即结束 grep） | `partial`，只留前 `maxHits` 条 | `showing the first <n> matches; more exist. Narrow the pattern or path, or raise maxHits`（`<n>` 为返回的命中数） |
| 输出到 50KB（51200 字节，与 read 相同；每条按 `<grep 给的真实路径>:<行号>: <截断后的内容>` 加换行计，只算命中行，不含 ` [line cut: …]` 后缀与 `[partial]` / `[warning]` 行）时还有命中 | `partial`，只留放得下的命中，结束 grep | `showing the first <n> matches (50KB limit); more exist. Narrow the pattern or path` |
| 有行超过 500 字符 | `partial` | `<k> lines longer than 500 chars were cut; use read to see them in full` |
| 有命中文件的真实路径在 read 根外 | `partial`，这些命中丢弃 | `<k> hits outside the tool roots were left out`（`<k>` 为丢弃的命中条数；作者 2026-11-30 要求计数说明，工具文本统一用英文） |
| 退出码 ≥ 2 且已有命中（部分文件无法读取等） | `partial`，保留已有命中 | `some files could not be searched: <grep 的 stderr>` |
| 退出码 ≥ 2 且没有命中（正则非法、路径不存在等） | `failed` | grep 的 stderr 原文（如 `grep: parentheses not balanced`、`grep: <真实路径>: No such file or directory`） |
| 超时：300 秒（与 bash 的缺省超时相同）未结束 | `failed`，grep 被 `SIGKILL` | `search timed out after 300 s` |
| `path` 越界、`~`、`file:`、悬空链接 | `failed` | `tools.md` 1.3 的拒绝文本 |
| `signal` 中止 | `failed`，grep 被 `SIGKILL` | `search aborted` |
| grep 无法启动 | `failed` | `failed to start grep: <错误>` |
| grep 被其他信号结束 | `failed` | `grep was killed by <信号名>` |

- 多条 `partial` 说明按上表顺序以 `; ` 连接。grep 的 stderr 换行换成 `; `，超过 1000 字符时只留前 1000 字符并接 `…`。
- 命中顺序是 grep 的目录遍历顺序，不排序（不同文件系统顺序可能不同）。
- 超长的命中行在读取时就截断：只留前 500 字符与总字符数，其余不进内存。

## 3. 错误与状态语义

| 情况 | 返回 | 调用方应如何处理 |
|---|---|---|
| 正则非法、路径不存在 | `failed`，`missing` 为 grep 原文 | 修正 pattern 或 path；不能当成"没有结果" |
| 越界 | `failed`，`missing` 为拒绝原因 | 换成根内路径 |
| 命中太多 | `partial` | 缩小 pattern / path，或加大 `maxHits` |
| 0 条命中 | `complete`，`hits` 为空 | 可以确定在搜索范围内没有匹配（被忽略的只有二进制文件、设备与 FIFO、默认排除的目录与符号链接） |
| 超时 | `failed` | 缩小 path 后重试 |

## 4. 示例

```ts
await retriever.search({ pattern: "def ", path: "sub" })
// → { status: "complete", hits: [{ path: "sub/b.py", line: 1, text: "def bar():" }] }
await retriever.search({ pattern: "(" })
// → { status: "failed", hits: [], missing: "grep: parentheses not balanced" }
```

## 5. 变更记录

| 日期 | 变更 | 关联决策 | 受影响的调用方 |
|---|---|---|---|
| 2026-11-30 | 初版：`Retriever` 接口与 grep 实现 | T24-5；018 决定 9；#10、#11、#18；021 决定 3 | search 工具（`tools.md` 1.7）、T24-S 评测 |
| 2026-11-30 | 返修 1：默认排除 `node_modules` 等 8 个目录名（`path` 指向它们时照常搜索）；`-D skip`；50KB 输出上限；300 秒超时；stderr 截到 1000 字符；根外丢弃按命中条数说明；硬链接警告合成一行（`warning`）；2.2 写明命中后检查不防竞态 | 作者 2026-11-30："除以下三处外都按建议……" | search 工具、T24-S 评测 |
| 2026-11-30 | 返修 2：硬链接警告单数写 `1 hit file has`；写明 50KB 只算命中行 | T24-5 返修 2（复审小问题） | search 工具 |
