#!/usr/bin/env python3
"""token 去向与阶段（第二步第 3 项）。只读，输出 JSON 到 stdout。

  python3 -I scripts/offline-compaction/token_breakdown.py [<arm.jsonl 或 mercor 目录> ...]   # 缺省同 growth.py

类型与阶段都是从 bash 命令文本推断的，不是工具调用本身的类型。

classify(command) —— 按"最后一个实际执行的程序"分类：
1. 切分：引号内、$( ) 内、反斜杠转义（如 find -exec ... \\;）不切；在 &&、||、;、&、换行、| 处切。
   heredoc（<<EOF ... EOF）的正文不当命令，只留给第 4 条判断 python 是否写文件。
2. 一条管道（a | b | c）：第一段是源；后面各段若是纯过滤器（head tail wc sort uniq grep cut awk sed tr cat tee less …）就跳过，
   否则（如 | xargs grep、| python）它成为这条管道的程序。源是读文件、过滤器里有 grep 时算 search
   （cat f | grep x 等价于 grep x f）；python -m pytest ... | grep FAIL 仍是 run_test。
3. 一串命令（&&、;、换行）取最后一条有意义的管道。跳过：cd pushd popd export source . set unset pwd
   以及 echo/printf（不重定向到文件时）、rm mkdir touch sleep true false clear exit wait、for/done/fi 等语法词。
   || 右边视为兜底（通常没执行），只在左边全被跳过时才用。全被跳过时：cd/export 类 → inspect_env，其余 → run_other。
4. 程序 → 类型（命令前的 VAR=x、sudo、time、nohup、env、timeout N、xargs 选项先剥掉；bash/sh -c '...' 递归分类）：
   - edit：sed -i、perl -i、find -exec 里是 edit 的（如 find … -exec sed -i … \\;）、patch、cp、mv、git checkout/restore/stash/apply/am/reset/revert/cherry-pick、
     cat/echo/printf 重定向写文件（含 cat > f <<EOF）、tee（作为管道源）；python 的 -c 字符串或本命令里任一 heredoc 正文
     含 open(…, 'w'/'a') 或 write_text( 时也算 edit（cat > /tmp/fix.py <<EOF … EOF; python /tmp/fix.py 这类）。
   - run_test：pytest、py.test、tox、nosetests、python -m pytest/unittest/nose、runtests.py / run_tests / run-tests 脚本、
     manage.py test、make test/check、cargo/go/npm/yarn test。按脚本名判断，所以 runtests.py --help 这类也算 run_test（已知小误差）。写到文件里再运行的 test_*.py 不算（算 run_other，是临时复现脚本）。
   - read_file：cat head tail less more nl wc diff cmp awk stat file xxd od strings、sed（无 -i）、git diff/show。
   - search：grep egrep fgrep rg ag ack find ls tree locate fd、git log/blame/grep/ls-files。
   - inspect_env：pip conda apt apt-get which whereis type uname env printenv whoami df free ps nproc、git status/branch/rev-parse/remote/config、
     python -V/--version、python -m pip、单行 python -c 且含 __file__/__version__/sys.version。
   - run_other：其余（python 脚本、python -c、Rscript、node、gcc、make 等）。
   空命令（本步没有工具调用）返回 None。

phase(step_index, commands_so_far) —— commands_so_far[step_index] 这一步的阶段，只看到当前步为止：
   当前命令是 edit → modify；在此之前没有 edit：run_test/run_other → reproduce，其余 → localize；
   之前有过 edit：run_test/run_other → verify，read_file/search/inspect_env → localize。当前命令为空 → None。

breakdown(series, commands) —— series 是 growth.step_series / mercor_series 的输出（单条轨迹），或多条轨迹的列表；
   commands 与之逐步对齐，每步是命令列表（一步多个工具调用 / 多条按键）。一步多条命令时按顺序用换行接成一条复合命令再分类，
   即按规则 3 取最后一条。按类型、按阶段汇总：步数、有 tool_tokens 的步数、tool_tokens 合计、占全部 tool_tokens 的比例、p50/p95。

数据：open-athena 命令取 assistant.tool_calls[*].function.arguments 的 command；多 attempt 行剔除（growth.load_oa）。
mercor 的 assistant 消息里只有 Analysis/Plan，没有按键；命令取 tool 消息"New Terminal Output:"之后带 shell 提示符的行
（加上紧随其后以 "> " 开头的续行，即 heredoc/多行引号）；终端宽 160 列，带提示符的行或续行正好 160 字符时，
下一行是自动换行折下来的，直接接在后面（可连续多行）。"Current Terminal Screen" 重画整屏、会重复旧命令，不取；
命令还在运行时输入的按键不带提示符，也取不到。取不到命令的步记为未分类，单独计数。
"""
import functools
import glob
import json
import re
import shlex
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import growth  # noqa: E402

TYPES = ("read_file", "search", "run_test", "edit", "run_other", "inspect_env")
PHASES = ("reproduce", "localize", "modify", "verify")
HEREDOC = re.compile(r"(?<!<)<<(?!<)-?\s*(['\"]?)([A-Za-z_][\w.-]*)\1")
REDIR = re.compile(r"^(\d*|&)>")
QUOTED = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*\"")
WRITE_TO = re.compile(r"(?<![<\w])\d*>>?\s*([^\s&|;<>]+)")
WRITES = re.compile(r"""open\([^)]*,\s*['"][wa]b?\+?['"]|write_text\(""")
SKIP_ENV = {"cd", "pushd", "popd", "export", "source", ".", "set", "unset", "pwd"}
SKIP = SKIP_ENV | {"echo", "printf", "rm", "mkdir", "touch", "sleep", "true", "false", "clear", "exit", "wait", ":"}
SYNTAX_END = {"done", "fi", "esac", "}", ")", "for", "case", "function"}
SYNTAX_PREFIX = {"do", "then", "else", "elif", "if", "while", "until", "!", "{", "("}
FILTERS = {"head", "tail", "wc", "sort", "uniq", "grep", "egrep", "fgrep", "cut", "awk", "sed", "tr", "less", "more",
           "cat", "tee", "column", "nl", "fold", "rev", "jq"}
GREPS = {"grep", "egrep", "fgrep", "rg"}
READ = {"cat", "head", "tail", "less", "more", "nl", "wc", "diff", "cmp", "awk", "stat", "file", "xxd", "od", "strings"}
SEARCH = {"grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "ls", "tree", "locate", "fd"}
ENV = {"pip", "pip3", "conda", "apt", "apt-get", "apt-cache", "dpkg", "which", "whereis", "type", "uname", "env", "printenv", "whoami",
       "df", "free", "ps", "nproc"}
TEST_RUNNERS = {"pytest", "py.test", "tox", "nosetests"}
TEST_SCRIPT = re.compile(r"(^|/)(runtests\.py|run_tests[\w.]*|run-tests[\w.]*)$")
GIT = {**dict.fromkeys(("checkout", "restore", "stash", "apply", "am", "reset", "revert", "cherry-pick"), "edit"),
       **dict.fromkeys(("diff", "show"), "read_file"),
       **dict.fromkeys(("log", "blame", "grep", "ls-files"), "search"),
       **dict.fromkeys(("status", "branch", "rev-parse", "remote", "config"), "inspect_env")}
ARG_OPTS = {"timeout": {"-s", "-k", "--signal", "--kill-after"}, "xargs": {"-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a"}}


def _split(cmd):
    """→ ([(op, 段文本)], [heredoc 正文])；op 是本段前面的连接符（None/&&/||/;/|）。"""
    segs, bodies, buf, op = [], [], [], None
    q, depth, pending, i, n = None, 0, [], 0, len(cmd)

    def flush(nop):
        nonlocal buf, op
        if nop == ";" and not "".join(buf).strip():
            return  # 空段（如 || 后接换行续行）不切，保留前面的连接符
        segs.append((op, "".join(buf)))
        buf, op = [], nop

    while i < n:
        c = cmd[i]
        if q:
            buf.append(c)
            if c == "\\" and q == '"' and i + 1 < n:
                buf.append(cmd[i + 1]); i += 1
            elif c == q:
                q = None
            i += 1
            continue
        if c == "\\" and i + 1 < n:
            buf.append(cmd[i:i + 2]); i += 2
            continue
        if c in "'\"":
            q = c
        elif cmd.startswith("$(", i):
            depth += 1; buf.append("$("); i += 2
            continue
        elif c == ")" and depth:
            depth -= 1
        elif depth:
            pass
        elif (m := HEREDOC.match(cmd, i)):
            pending.append(m.group(2)); buf.append(m.group(0)); i = m.end()
            continue
        elif c == "\n":
            flush(";"); i += 1
            for tag in pending:  # 正文从下一行起，到单独一行的结束标记为止
                lines = []
                while i < n:
                    e = cmd.find("\n", i)
                    e = n if e < 0 else e
                    line, i = cmd[i:e], e + 1
                    if line.strip() == tag:
                        break
                    lines.append(line)
                bodies.append("\n".join(lines))
            pending = []
            continue
        elif cmd.startswith(("&&", "||"), i):
            flush(cmd[i:i + 2]); i += 2
            continue
        elif c == ";":
            flush(";"); i += 1
            continue
        elif c == "|":
            flush("|"); i += 2 if cmd.startswith("|&", i) else 1
            continue
        elif c == "&" and not (buf and buf[-1] in "<>") and not cmd.startswith("&>", i):
            flush(";"); i += 1
            continue
        buf.append(c); i += 1
    flush(None)
    return segs, bodies


def _words(text):
    """→ (去掉重定向记号的词, 是否重定向写到文件（/dev/null、2>&1 不算；引号里的 > 不算）)。"""
    try:
        ws = shlex.split(text, comments=True)
    except ValueError:
        ws = text.split()
    writes = any(t != "/dev/null" for t in WRITE_TO.findall(QUOTED.sub("''", text)))
    return [w for w in ws if not REDIR.match(w) and not w.startswith("<")], writes


def _strip(ws):
    """剥掉 VAR=x、语法词、sudo/time/env/timeout/xargs 等包装。"""
    while ws:
        w = ws[0]
        if re.match(r"^[A-Za-z_]\w*=", w) or w in SYNTAX_PREFIX or w in ("sudo", "time", "nohup", "nice", "stdbuf"):
            ws = ws[1:]
        elif w in ("env", "timeout", "xargs"):
            ws, takes = ws[1:], ARG_OPTS.get(w, set())
            while ws and (ws[0].startswith("-") or re.match(r"^[A-Za-z_]\w*=", ws[0])):
                ws = ws[2:] if ws[0] in takes else ws[1:]
            if w == "timeout" and ws:
                ws = ws[1:]  # 时长
        else:
            break
    return ws


def _python(args, bodies):
    code = args[args.index("-c") + 1] if "-c" in args[:-1] else None
    if "-m" in args[:-1]:
        mod = args[args.index("-m") + 1]
        if mod in ("pytest", "unittest", "nose") or mod == "django" and "test" in args:
            return "run_test"
        return "inspect_env" if mod == "pip" else "run_other"
    if "-V" in args or "--version" in args:
        return "inspect_env"
    script = next((a for a in args if not a.startswith("-")), None) if code is None else None
    if script and (TEST_SCRIPT.search(script) or (script.endswith("manage.py") and "test" in args)):
        return "run_test"
    if any(WRITES.search(b) for b in bodies + ([code] if code else [])):
        return "edit"
    if code and "\n" not in code.strip() and re.search(r"__file__|__version__|sys\.version", code):
        return "inspect_env"
    return "run_other"


def _program(text, bodies, source=True):
    """一个管道段 → 类型；被跳过时返回 ("skip", 兜底类型)；作为过滤器时返回 ("filter", 是否 grep)。"""
    ws, writes = _words(text)
    raw = [w for w in ws if not re.match(r"^[A-Za-z_]\w*=", w)]
    if not source and raw and raw[0] in FILTERS:
        return ("filter", raw[0] in GREPS)
    ws = _strip(ws)
    if not ws or ws[0] in SYNTAX_END:
        return None
    prog, args = ws[0].rsplit("/", 1)[-1], ws[1:]
    if prog in ("bash", "sh") and "-c" in args[:-1]:
        return classify(args[args.index("-c") + 1])
    if prog in ("echo", "printf", "cat") and writes or prog == "tee" and source:
        return "edit"
    if prog in SKIP:
        return ("skip", "inspect_env" if prog in SKIP_ENV else "run_other")
    if re.match(r"^python[\d.]*$", prog):
        return _python(args, bodies)
    if prog == "find" and "-exec" in args:
        inner = args[args.index("-exec") + 1:]
        if _program(shlex.join(inner[:inner.index(";")] if ";" in inner else inner), bodies) == "edit":
            return "edit"
    if prog in TEST_RUNNERS or TEST_SCRIPT.search(ws[0]):
        return "run_test"
    if prog in ("bash", "sh") and args and TEST_SCRIPT.search(args[0]):
        return "run_test"
    if prog in ("make", "cargo", "go", "npm", "yarn", "pnpm"):
        if set(args) & {"test", "tests", "check"}:
            return "run_test"
        return "inspect_env" if prog in ("npm", "yarn", "pnpm") and args[:1] in (["install"], ["i"], ["ci"], ["list"]) else "run_other"
    if prog == "git":
        sub = next((a for a in args if not a.startswith("-")), "")
        return GIT.get(sub, "run_other")
    if prog == "sed":
        return "edit" if any(a.startswith("--in-place") or re.match(r"^-[a-zA-Z]*i", a) for a in args) else "read_file"
    if prog == "perl":
        return "edit" if any(re.match(r"^-[a-zA-Z]*i", a) for a in args) else "run_other"
    if prog in ("patch", "cp", "mv"):
        return "edit"
    for kind, names in (("read_file", READ), ("search", SEARCH), ("inspect_env", ENV)):
        if prog in names:
            return kind
    return "run_other"


@functools.lru_cache(maxsize=None)
def classify(command: str) -> str:
    segs, bodies = _split(command or "")
    pipes = []  # [是否在 || 之后, [段]]
    for op, text in segs:
        if op == "|" and pipes:
            pipes[-1][1].append(text)
        else:
            pipes.append([op == "||", [text]])
    best, fallback, last_skip = None, None, None
    for after_or, stages in pipes:
        kind, grep = None, False
        for k, text in enumerate(stages):
            r = _program(text, bodies, source=k == 0)
            if isinstance(r, tuple):
                if r[0] == "filter":
                    grep |= r[1]
                elif kind is None:
                    last_skip = r[1]
            elif r:
                kind = r
        if kind == "read_file" and grep:
            kind = "search"
        if kind and after_or:
            fallback = kind
        elif kind:
            best = kind
    return best or fallback or last_skip


def phase(step_index: int, commands_so_far: list) -> str:
    cur = classify(commands_so_far[step_index])
    if cur is None:
        return None
    if cur == "edit":
        return "modify"
    edited = any(classify(c) == "edit" for c in commands_so_far[:step_index])
    if cur in ("run_test", "run_other"):
        return "verify" if edited else "reproduce"
    return "localize"


def breakdown(series, commands) -> dict:
    pairs = list(zip(series, commands)) if series and isinstance(series[0], list) else [(series, commands)]
    rows = []
    for s, cs in pairs:
        merged = ["\n".join(c) for c in cs]
        if len(merged) != len(s):
            raise ValueError(f"commands {len(merged)} != steps {len(s)}")
        rows += [(classify(merged[i]), phase(i, merged), x["tool_tokens"]) for i, x in enumerate(s)]
    total = sum(r[2] for r in rows if r[2] is not None)

    def group(idx, keys):
        out = {}
        for key in keys:
            xs = [r[2] for r in rows if r[idx] == key and r[2] is not None]
            out[key] = {"steps": sum(r[idx] == key for r in rows), "token_steps": len(xs), "tool_tokens": sum(xs),
                        "share": round(sum(xs) / total, 4) if total else None,
                        "p50": growth._q(xs, .5) if xs else None, "p95": growth._q(xs, .95) if xs else None}
        return out

    return {"steps": len(rows), "unclassified_steps": sum(r[0] is None for r in rows), "tool_tokens_total": total,
            "unclassified_tool_tokens": sum(r[2] for r in rows if r[0] is None and r[2] is not None),
            "by_type": group(0, TYPES), "by_phase": group(1, PHASES)}


def oa_commands(msgs) -> list:
    """与 step_series 逐步对齐：每个 assistant 一项，内容为其 tool_calls 的 command（JSON 解析失败的调用略过）。"""
    out = []
    for m in msgs:
        if m.get("role") != "assistant":
            continue
        cs = []
        for tc in m.get("tool_calls") or []:
            try:
                c = json.loads(tc["function"]["arguments"]).get("command")
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
            if isinstance(c, str):
                cs.append(c)
        out.append(cs)
    return out


WRAP = 160  # Terminus 的 tmux 宽度：带提示符的命令行或续行正好这么长时，下一行是被自动换行折下来的
PROMPT = re.compile(r"^(?:\([^)\n]*\) )?[\w.-]+@[\w.-]+:[^\n#$]*[#$] (.+)$")


def mercor_commands(traj) -> list:
    """与 mercor_series 逐步对齐：每个 assistant 一项，内容为其后 tool 消息里回显的命令（见模块说明）。"""
    tm = traj["trajectory"].get("trajectory_messages") or []
    ai = [i for i, m in enumerate(tm) if m.get("role") == "assistant"]
    out = []
    for k, i in enumerate(ai):
        cs = []
        for m in tm[i + 1:ai[k + 1] if k + 1 < len(ai) else len(tm)]:
            s = m.get("content") or ""
            if m.get("role") != "tool" or s.startswith(growth.PARSE_ERROR) or "New Terminal Output:" not in s:
                continue
            cur, wrapped = None, False
            for line in s.split("New Terminal Output:", 1)[1].split("\n"):
                p = PROMPT.match(line)
                if cur is not None and wrapped:
                    cur[-1] += line  # 上一行正好 160 字符：终端自动换行，本行接在后面
                elif p:
                    cur = [p.group(1)]
                    cs.append(cur)
                elif cur is not None and (line == ">" or line.startswith("> ")):
                    cur.append(line[2:])
                else:
                    cur = None
                wrapped = cur is not None and len(line) == WRAP
        out.append(["\n".join(c) for c in cs])
    return out


def main():
    res = {}
    for src in [Path(a) for a in sys.argv[1:]] or growth.DEFAULTS:
        if src.is_dir():
            files = sorted(glob.glob(str(src / "tasks/*/traj_*.json")))
            pairs = [(growth.mercor_series(t), mercor_commands(t)) for t in (json.load(open(f)) for f in files)]
            r = breakdown([p[0] for p in pairs], [p[1] for p in pairs])
            del r["by_phase"]  # Terminal-Bench 不是"复现-定位-修改-验证"的修 bug 流程，阶段不报
            res[src.name] = {"files": len(files), **r}
        else:
            pairs, skipped = growth.load_oa(src, lambda m: (growth.step_series(m), oa_commands(m)))
            res[src.stem] = {"skipped_multi_attempt": skipped, **breakdown([p[0] for p in pairs], [p[1] for p in pairs])}
    json.dump(res, sys.stdout, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
