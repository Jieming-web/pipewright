# 契约：引擎工具（tools）

> 职责：runner 交给 pi-agent-core 的工具的名字、参数、上限、结果三态与风险。不写内部实现。

- **提供方**：`packages/engine-runner/src/tools/`（`result.ts`、`roots.ts`、`bash.ts`）；工具清单 `TOOL_NAMES` 在 `core-agent.ts`
- **调用方**：pi-agent-core 的执行循环（模型发起的工具调用）；runner 启动参数 `--tools`（见 `engine.md` 激活工具）；调用方拦截（`intercept_request` 里的 `toolName` / `input` 就是本文的工具名与参数）
- **相关设计**：design.md 3.13（工具结果三态）；decisions/019（工具边界 `ToolRoots`）；T24 计划决定 #12、#24、#25

## 1. 接口

### 1.1 公共约定

- `ToolRoots = { read: string[]; write: string }`：工具可读的仓库根目录与唯一可写根目录（019）。`read` 包含 `write`。
- 结果三态 `ToolStatus = "complete" | "partial" | "failed"`：
  - `complete`：结果完整。
  - `partial`：结果被截断或缺了一部分；文本**首行**是 `[partial] <缺了什么>`。
  - `failed`：工具以错误结束（core 的约定是抛出异常），模型收到 `isError: true` 的工具结果，文本写明原因。
- 成功结果的 `details.status` 是 `complete` 或 `partial`；失败结果没有 `details.status`（core 用异常文本生成结果）。
- 工具清单 `TOOL_NAMES`：T24-2 只有 `["bash"]`，文件工具与搜索工具在 T24-4、T24-5 追加。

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
