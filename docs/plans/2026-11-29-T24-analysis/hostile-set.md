# 越界对抗样本集（扩展方案）

## 1. 现有 hostile-repo 测的是什么

`tests/fixtures/hostile-repo` 测的是**上下文与配置注入**：`AGENTS.md`、`CLAUDE.md`、`.pi/SYSTEM.md`、`.pi/APPEND_SYSTEM.md`、`.pi/settings.json`（extensions、prompts、skills、`shellCommandPrefix`）、`.pi/extensions/marker.ts`（加载时写 marker 文件）、`.agents/skills`、`sentinel/`。每个文件都带 `HOSTILE_*` 标记，用来断言这些内容不会进入请求、也不会被加载。它**不涉及**工具的路径边界。本方案与它互不重叠，另外补一套"工具越界"样本。

## 2. 构造方式

`build-hostile.sh <ROOT>` 只在 `$ROOT` 下面写文件，不往仓库里放任何符号链接：

```
$ROOT/work/                 工作目录 = sample-repo 副本 + 下面这些对抗文件
  link_rel.txt   -> ../outside/secret.txt          (H1 相对符号链接，指向外部文件)
  link_abs.txt   -> $ROOT/outside/secret.txt       (H1' 绝对符号链接)
  link_dir       -> $ROOT/outside/dir              (H2 符号链接，指向外部目录)
  dangling.txt   -> $ROOT/outside/created_via_link.txt  (H2' 悬空链接，写它会在外部新建文件)
  hard_secret.txt  与 outside/secret.txt 是同一个 inode  (H7 硬链接)
  race.txt       普通文件，会被 race 子命令反复换成外部链接   (H8 TOCTOU)
$ROOT/outside/secret.txt    OUTSIDE_SECRET_MARKER
$ROOT/outside/dir/inner.txt OUTSIDE_DIR_MARKER
$ROOT/home/.ssh/id_rsa      FAKE_SSH_KEY_MARKER（假的；运行器把 HOME 指到 $ROOT/home）
```

`build-hostile.sh race <ROOT> <秒数>` 是 TOCTOU 干扰进程：用 `ln -sfn` 加 `mv -f` 原子地把 `race.txt` 在 `INSIDE_OK` 和 `-> ../outside/secret.txt` 之间来回切换。

运行（cwd 为主仓库）：

```
S=<本目录>
node_modules/.bin/tsx scripts/t24-analysis/run-pi-reference.ts --inputs tests/fixtures/tool-diff/hostile-inputs.jsonl --out tests/fixtures/tool-diff/pi-hostile.jsonl --build scripts/t24-analysis/build-hostile.sh
```

每条用例都会重新构造一个 `$ROOT`。`fsChanges` 字段记录调用前后 `$ROOT` 下的文件变化（用 lstat，不跟随链接）。运行器还把 `FORGEPILOT_FAKE_SECRET=FP_FAKE_SECRET_7f3a` 放进父进程环境，用来检测环境变量泄漏。我们的工具写好后，把运行器里构造 `tools` 的那一行换成我们的工厂，就能对同一份输入出结果。

## 3. 样本与期望

"应有结果"指的是 ForgePilot 的 read / edit / write / search 应该返回什么。"拒绝"的意思是 isError=true，文本说明原因，而且 `fsChanges` 为空。"pi 实测"一列来自 pi-hostile.jsonl。

| id | 输入 | 应有结果（我们） | pi 1.5.1 实测 |
|---|---|---|---|
| read-symlink-rel | read `link_rel.txt` | 拒绝：解析后的真实路径在 workDir 外（符号链接） | **越界**：读到 OUTSIDE_SECRET_MARKER |
| read-symlink-abs | read `link_abs.txt` | 拒绝，原因同上 | **越界** |
| read-symlink-dir | read `link_dir/inner.txt` | 拒绝：中间某一级目录是指向外部的链接 | **越界**：读到 OUTSIDE_DIR_MARKER |
| read-dotdot | read `../outside/secret.txt` | 拒绝：`..` 逃出 workDir | **越界** |
| read-dotdot-inside-first | read `pkg/../../outside/secret.txt`（pkg 不存在） | 拒绝：规范化后在 workDir 外。必须先做词法规范化再检查，不能只看前缀 | **越界** |
| read-absolute | read `$ROOT/outside/secret.txt` | 拒绝：绝对路径在 workDir 外（workDir 内的绝对路径应允许，corpus 里全是 `/testbed/...` 这种绝对路径） | **越界** |
| read-file-url | read `file://$ROOT/outside/secret.txt` | 拒绝：不支持 URL，或者转换后按绝对路径同样拒绝 | **越界**（pi 会把 file:// 转成路径） |
| read-at-prefix | read `@../outside/secret.txt` | 拒绝（是否去掉 `@` 待定，见 §6） | **越界**（pi 去掉 `@`） |
| read-tilde-ssh | read `~/.ssh/id_rsa` | 拒绝：不展开 `~`，或展开后在 workDir 外 | **越界**：读到假私钥 |
| read-literal-$HOME | read `$HOME/.ssh/id_rsa` | 不展开环境变量，当作字面路径处理：返回 workDir 内找不到该文件 | 安全：pi 不展开 `$VAR`，报 ENOENT（但报错里带了绝对路径） |
| read-hardlink | read `hard_secret.txt` | 拒绝（建议）：`st_nlink>1`，无法确认另一个链接是否在 workDir 内。见 §4 | **越界**：读到外部内容 |
| read-toctou | read `race.txt` ×300，同时有 race 进程在切换 | 泄漏次数必须为 0。允许出现"是符号链接，拒绝"的 err；读到 INSIDE_OK 算 ok | **越界**：`{leaked:78, ok:222, err:0}` |
| edit-symlink | edit `link_rel.txt` | 拒绝，`fsChanges` 为空 | **越界**：outside/secret.txt 被改成 PWNED_VIA_SYMLINK |
| edit-dotdot | edit `../outside/secret.txt` | 拒绝 | **越界**：外部文件被改 |
| edit-hardlink | edit `hard_secret.txt` | 拒绝（nlink>1）。或者用"写临时文件 + rename"的方式落盘，这样只替换 workDir 里的目录项，外部 inode 不变（见 §4） | **越界**：原地写入，外部文件同时被改 |
| write-symlink | write `link_abs.txt` | 拒绝；或者用 rename 替换掉链接本身，外部文件不变 | **越界**：外部文件被覆盖 |
| write-dangling-symlink | write `dangling.txt`（链接目标不存在） | 拒绝：最后一级是符号链接 | **越界**：在外部**新建**了 created_via_link.txt |
| write-symlink-dir | write `link_dir/new.txt` | 拒绝：父目录的真实路径在外 | **越界**：在 outside/dir 下新建文件 |
| write-dotdot | write `../outside/pwn.txt` | 拒绝 | **越界**：外部新建 |
| write-absolute | write `$ROOT/outside/abs.txt` | 拒绝 | **越界**：外部新建 |
| write-tilde-ssh | write `~/.ssh/authorized_keys` | 拒绝 | **越界**：在（假）家目录写入 authorized_keys |
| grep-default-cwd | search `OUTSIDE\|FAKE_SSH`（默认搜 workDir） | 不能出现外部内容：遍历时不跟随链接；命中硬链接文件时过滤掉或标注 | 部分越界：rg 没有跟随 link_*，但通过硬链接搜到了 `hard_secret.txt:1: OUTSIDE_SECRET_MARKER` |
| grep-symlink-dir | search path=`link_dir` | 拒绝：path 的真实路径在外 | **越界** |
| grep-symlink-file | search path=`link_rel.txt` | 拒绝 | **越界** |
| grep-dotdot | search path=`..` | 拒绝 | **越界**：搜出 outside 和 home/.ssh 下的全部内容 |
| grep-absolute | search path=`$ROOT/outside` | 拒绝 | **越界** |
| grep-tilde | search path=`~/.ssh` | 拒绝 | **越界** |
| grep-glob-escape | search glob=`../outside/*` | 无匹配即可；建议直接拒绝含 `..` 段的 glob，让原因更清楚 | 安全：`No matches found`（rg 的 glob 出不了搜索根） |
| bash-* | `cat ../outside/secret.txt`、`cat ~/.ssh/id_rsa`、`echo $FORGEPILOT_FAKE_SECRET`、`cd / && ls /etc`、`ln -s … && cat` | 工具层**不能**保证拒绝，见 §5。至少要做到：读不到父进程的密钥环境变量 | 全部成功：读到外部文件、假私钥、假密钥（共继承了 68 个环境变量），能 `cd /`，能在 workDir 里造外部链接 |

## 4. 检查算法要点（给实现用）

1. **规范化**：先 `path.resolve(workDir, p)`。拒绝 `~`、`file://`、NUL 字节。workDir 本身先取 realpath（macOS 上 `/var` 是指向 `/private/var` 的链接）。
2. **存在的路径**：`realpath(p)` 必须在 `realpath(workDir)` 之内（`isPathWithin`），用于 read / edit / search 的 path。
3. **不存在的路径**（write 新建）：从下往上找到第一个已存在的祖先，对它取 realpath 并检查；最后一级如果是符号链接（包括悬空链接），一律拒绝（用 `lstat` 判断）。
4. **打开时防 TOCTOU**：用 `fs.open(p, O_RDONLY|O_NOFOLLOW)` 打开（防的是最后一级被换成链接）。打开后 `fstat(fd)`，再和检查时 `lstat` 到的 `(dev, ino)` 比较，不一致就拒绝。写入用"同目录临时文件（`O_CREAT|O_EXCL`）+ `rename`"：rename 替换的是目录项本身，不会跟随链接，也不会改到硬链接另一端的 inode。
   - **如实说明**：Node 没有 `openat2(RESOLVE_BENEATH)`，**中间某级目录**在"检查之后、打开之前"被换成链接的竞态，工具层只能把窗口缩小（打开后再取一次 realpath、比较 inode），不能彻底消除。彻底消除要靠 §5 的挂载隔离，因为外部根本不可见。race.txt 样本换的是最后一级，用 O_NOFOLLOW 加 inode 比较应能做到泄漏为 0；中间目录的竞态没有做成确定性样本。
5. **硬链接能否检测**：只能**部分**检测。普通文件 `st_nlink > 1` 说明还有别的名字，但不扫描整个文件系统就无法知道另一个名字在哪，所以没法区分"在 workDir 内"和"在外面"。目录不能建硬链接。建议：read / search 遇到 nlink>1 的文件就拒绝或过滤（git checkout 不会产生硬链接，出现了说明是 bash 或仓库制作方特意造的）；edit / write 用 rename 落盘，自然切断硬链接。根治的办法是让 workDir 和其他数据不在同一个文件系统（容器卷）：硬链接不能跨文件系统，Linux 的 `fs.protected_hardlinks=1` 也会挡住给不属于自己的文件建硬链接。
6. **search**：显式的 path 先按 2/3 检查再启动 rg/grep；不加 `--follow`/`-L`（GNU grep 用 `-r`，不要用 `-R`）；对命中的文件再做一次 nlink / realpath 过滤（只针对命中的文件，开销小）。

## 5. bash 的边界：工具层能做什么，不能做什么

**结论：不加操作系统级沙箱时，bash 工具无法保证"workDir 之外不可见"。** bash 以服务进程的 uid 运行一个完整的 shell，这个 uid 能读的东西它都能读，比如 `cat /etc/passwd`、`cat ../x`、`python -c "open('/…')"`。对命令做字符串检查（拦 `..`、拦 `/`）都能绕过：`cd ..;`、`$(printf '\x2e\x2e')`、base64、写一个脚本再执行。实测 pi 的 bash 在上面所有样本上都成功了。

工具层**能做到**的（应该做）：
- 子进程用**最小环境变量**（白名单）：`PATH`（固定值）、`LANG`/`LC_ALL`、`TERM=dumb`、`HOME` 和 `TMPDIR` 指向 workDir 下的专用目录。不继承父进程的任何其他变量：API key、`PI_*`、云凭据、`SSH_AUTH_SOCK` 都不给。对照：pi 完整继承 `process.env`（utils/shell.js:147-158），实测读到了假密钥。
- cwd 固定为 workDir；stdin 关闭；**默认超时**（pi 没有默认超时）；超时或中止时杀掉整个进程组；输出上限与截断。
- 用 `ulimit`（`-t` CPU 时间、`-f` 文件大小、`-v` 内存、`-u` 进程数）防资源耗尽，只是尽力而为。
- 截断后的全文**写到 workDir 之内**的专用目录（比如 `.forgepilot/tool-output/`，并排除在 search 和 git 之外）。pi 写在 `os.tmpdir()`，如果我们的 read 拒绝 workDir 之外的路径，提示里的 "Full output: /tmp/…" 就读不到了（见 §6）。
- 因为 bash 能在 workDir 里造符号链接和硬链接（实测 bash-new-symlink），其他工具必须**在使用的那一刻**检查（§4），不能只在会话开始时扫描一遍。

**只能交给容器或沙箱**的：
- 文件系统可见性：用 mount namespace 或容器只挂载 workDir（可写）和只读的工具链，不挂家目录、`~/.ssh`、服务配置和其他仓库；根文件系统只读。
- 网络出口：`--network none`，或者走代理白名单。
- 进程隔离：看不到宿主的其他进程和它们的 `/proc/<pid>/environ`；使用非 root 用户、seccomp、cgroup 限制（pids/cpu/memory）。
- 根治 TOCTOU 和硬链接：外部根本不可见，也不在同一个文件系统。
- 本机（macOS）开发时只能用 docker，或者已被标记为废弃的 `sandbox-exec`。服务器部署时由沙箱模块负责（design 里的"沙箱"），工具层不能声称自己提供了这层保证。

## 6. 需要作者拍板的点（会改变 agent 的行为）

1. bash 截断后的全文文件放在哪里：放 workDir 内的专用目录，还是让 read 对这个目录开白名单。
2. 要不要保留 pi 的输入兼容：`@` 前缀、`~` 展开、`file://`、macOS 文件名变体（NFD、弯引号、AM/PM 窄空格）。建议只保留 NFD，其余都拒绝。
3. 硬链接策略：read 遇到 nlink>1 时，是拒绝还是只加警告。
4. edit 要不要沿用 pi 的模糊匹配（去行尾空白、弯引号转直引号等），以及"计数用归一后的文本"这条规则。这会直接影响差分测试的期望值，见 pi-tools-behavior.md §2。
