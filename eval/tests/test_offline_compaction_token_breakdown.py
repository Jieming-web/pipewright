"""token 去向与阶段（docs/plans/2026-11-30-T24-G-offline-compaction-analysis.md Task 4）。

命令样例摘自 open-athena qwen36 131k 不摘要组与 mercor Qwen3p6 轨迹，直接写成字面量；
heredoc 正文过长的用 "..." 删去了中间行，保留决定分类的那几行。不读真实数据。
"""

import importlib.util
import json
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]


def _load(name):
    spec = importlib.util.spec_from_file_location(name, REPO / "scripts" / "offline-compaction" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


tb = _load("token_breakdown")

CASES = [
    # 单条命令
    ('ls /testbed/astropy/nddata/', "search"),
    ("sed -n '720,850p' /testbed/tests/admin_inlines/tests.py", "read_file"),
    ("head -100 /testbed/astropy/io/ascii/qdp.py", "read_file"),
    ("cd /testbed && git checkout astropy/table/table.py", "edit"),
    ("cp /testbed/astropy/timeseries/core.py /opt/miniconda3/lib/python3.11/site-packages/astropy/timeseries/core.py", "edit"),
    ('python -c "import astropy; print(astropy.__file__)"', "inspect_env"),
    ("echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT", "run_other"),
    # &&
    ("cd /testbed && sed -i 's/cright\\[-right.shape\\[0\\]:, -right.shape\\[1\\]:\\] = 1/cright[-right.shape[0]:, -right.shape[1]:] = right/' astropy/modeling/separable.py", "edit"),
    ('touch /testbed/astropy/utils/_compiler.py && echo "" > /testbed/astropy/utils/_compiler.py', "edit"),
    ("cd /testbed && git diff astropy/modeling/separable.py", "read_file"),
    ("cd /testbed && git log --oneline -10", "search"),
    ("cd /testbed && git stash && cat astropy/io/ascii/html.py | sed -n '342,370p'", "read_file"),
    ("apt-get update -qq && apt-get install -y -qq r-base r-base-dev > /dev/null 2>&1 && echo 'R installed successfully'", "inspect_env"),
    ("cd /testbed/tests && timeout 120 bash -c 'PYTHONPATH=/testbed python runtests.py admin_inlines.tests.TestInlineProtectedOnDelete' 2>&1", "run_test"),
    # |：管道尾部的过滤器不算；cat 源 + grep 过滤 = 搜索
    ('grep -n "def get_transform" /testbed/astropy/coordinates/transformations.py | head -5', "search"),
    ("cat /testbed/django/db/models/sql/query.py | head -200", "read_file"),
    ('cat /testbed/astropy/timeseries/core.py | grep -A80 "def _check_required_columns"', "search"),
    ('find /root -type f -name "*.py" | xargs grep -l "separability_matrix" 2>/dev/null | head -20', "search"),
    ("cd /testbed && python -m pytest astropy/wcs/wcsapi/wrappers/tests/test_sliced_wcs.py -v --timeout=60 2>&1 | head -100", "run_test"),
    ('cd /testbed && python tests/runtests.py queries.test_qs_combinators -v2 2>&1 | grep -E "^(OK|Ran|FAIL|ERROR|test_)"', "run_test"),
    ("cd /testbed && pip install -e . 2>&1 | tail -20", "inspect_env"),
    # 抽查（种子 20261201）发现后补的
    ("cd /testbed && DJANGO_SETTINGS_MODULE=tests.test_settings python -m django test tests.sitemaps_tests.test_http --verbosity=2 2>&1 | head -100", "run_test"),
    ("apt-cache search ^opam$ 2>/dev/null; apt-cache search ^ocaml$ 2>/dev/null; apt-cache search ^coq$ 2>/dev/null", "inspect_env"),
    ("python3 -c \"import zipfile; z=zipfile.ZipFile('/root/.cache/pip/wheels/*/pystan-3.10.0-py3-none-any.whl'); print(z.namelist())\" 2>/dev/null ||\ncd /tmp/pystan_dl && unzip -l *.whl | head -30", "run_other"),
    ("Rscript -e 'source(\"/app/ars.R\")' 2>&1 | head -30", "run_other"),
    # ;（引号内与 \; 不切分）
    ('find /home/user -type f -name "*.py" 2>/dev/null | head -5; find . -type f -name "*.py" -path "*fits*" | head -20', "search"),
    ("rm /testbed/astropy/utils/_compiler.py /testbed/astropy/io/fits/_utils.py 2>/dev/null; git status", "inspect_env"),
    ('rm /testbed/test_reproducer.py /testbed/test_fix.py /testbed/test_edge_cases.py /testbed/test_final.py 2>/dev/null; echo "Cleanup complete"', "run_other"),
    ('find /testbed -type f -name "*.py" -exec grep -l "postgresql.*client\\|DatabaseClient" {} \\; 2>/dev/null | head -20', "search"),
    ('cd /tmp && python -c "from astropy.modeling import models as m; from astropy.modeling.separable import separability_matrix; cm = m.Linear1D(10) \\& m.Linear1D(5); print(separability_matrix(cm))"', "run_other"),
    # ||：右边是兜底，优先左边
    ('cat /testbed/astropy/_version.py 2>/dev/null || grep "version" /testbed/pyproject.toml | head -10', "read_file"),
    ('ls /testbed/astropy/table/*.rst 2>/dev/null || echo "No .rst files in table dir"', "search"),
    ("which R || echo 'R not found'", "inspect_env"),
    # heredoc：写文件算 edit；写完接着运行按运行算；python 正文里写文件算 edit
    ("cat > /testbed/django/db/models/deletion.py << 'EOF'\nfrom collections import Counter\n...\nEOF", "edit"),
    ("cat > /testbed/test_coupled_dimensions.py << 'EOF'\nimport numpy as np\n...\nEOF\npython /testbed/test_coupled_dimensions.py", "run_other"),
    ("cat > /tmp/fix_autodetector.py << 'EOF'\nwith open('/testbed/django/db/migrations/autodetector.py') as f:\n    content = f.read()\n...\nwith open('/testbed/django/db/migrations/autodetector.py', 'w') as f:\n    f.write(content)\nEOF\npython /tmp/fix_autodetector.py", "edit"),
    ("python << 'PYEOF'\n# Read the file\nwith open('/testbed/django/contrib/auth/validators.py', 'r') as f:\n    content = f.read()\n...\nwith open('/testbed/django/contrib/auth/validators.py', 'w') as f:\n    f.write(content)\n\nprint(\"File updated successfully\")\nPYEOF", "edit"),
    ("python3 << 'PYEOF'\n# Read the file\nwith open('/testbed/django/db/backends/sqlite3/operations.py', 'r') as f:\n    content = f.read()\n...\nif match:\n    print(repr(match.group(1)))\nPYEOF", "run_other"),
    ("cd /testbed && cat >> tests/queries/test_qs_combinators.py << 'EOF'\n    def test_union_with_values(self):\n...\nEOF\nPYTHONPATH=/testbed python tests/runtests.py queries.test_qs_combinators --verbosity=2 2>&1 | grep -E \"test_|ok|ERROR|FAIL\"", "run_test"),
]


@pytest.mark.parametrize("cmd,want", CASES)
def test_classify_real_commands(cmd, want):
    assert tb.classify(cmd) == want


def test_classify_cases_cover_compound_operators():
    assert len(CASES) >= 20
    for op in ("&&", "|", ";", "||", "<<"):
        assert any(op in c for c, _ in CASES), op


READ, REPRO, EDIT, TEST = "sed -n '1,20p' /testbed/a.py", "python /testbed/repro.py", "sed -i 's/a/b/' /testbed/a.py", "python -m pytest tests/a.py"
ENV, GREP = "pip install -e .", 'grep -n "x" /testbed/a.py'


def test_phase_default_rules():
    cmds = [READ, REPRO, TEST, ENV, EDIT, TEST, REPRO, READ, GREP, ENV, EDIT]
    assert [tb.phase(i, cmds) for i in range(len(cmds))] == [
        "localize", "reproduce", "reproduce", "localize", "modify",
        "verify", "verify", "localize", "localize", "localize", "modify"]


def test_phase_does_not_look_ahead():
    cmds = [READ, REPRO, EDIT, TEST]
    for i in range(len(cmds)):
        assert tb.phase(i, cmds) == tb.phase(i, cmds[:i + 1])
    assert tb.phase(1, [READ, REPRO]) == "reproduce"


def test_phase_empty_command_is_none():
    assert tb.phase(0, [""]) is None


def _step(tt):
    return {"tool_tokens": tt}


def test_breakdown_by_type_and_phase():
    series = [_step(100), _step(300), _step(None), _step(50), _step(550), _step(None)]
    commands = [[READ], [REPRO], [], ["cd /testbed", EDIT], [TEST], [GREP]]
    r = tb.breakdown(series, commands)
    assert r["steps"] == 6 and r["unclassified_steps"] == 1 and r["tool_tokens_total"] == 1000
    t = r["by_type"]
    assert t["read_file"] == {"steps": 1, "token_steps": 1, "tool_tokens": 100, "share": 0.1, "p50": 100, "p95": 100}
    assert t["edit"]["tool_tokens"] == 50 and t["run_test"]["share"] == 0.55
    assert t["search"] == {"steps": 1, "token_steps": 0, "tool_tokens": 0, "share": 0.0, "p50": None, "p95": None}
    p = r["by_phase"]
    assert p["localize"]["steps"] == 2 and p["localize"]["tool_tokens"] == 100
    assert p["reproduce"]["tool_tokens"] == 300 and p["modify"]["tool_tokens"] == 50 and p["verify"]["share"] == 0.55


def test_breakdown_merges_multiple_calls_by_last_program():
    r = tb.breakdown([_step(10)], [[EDIT, TEST]])
    assert r["by_type"]["run_test"]["steps"] == 1 and r["by_type"]["edit"]["steps"] == 0


def test_breakdown_pools_trajectories_with_phase_per_trajectory():
    r = tb.breakdown([[_step(10)], [_step(20)]], [[[EDIT]], [[TEST]]])
    assert r["by_phase"]["modify"]["steps"] == 1 and r["by_phase"]["reproduce"]["steps"] == 1


def test_oa_commands_aligned_with_step_series():
    call = lambda c: {"function": {"name": "bash", "arguments": json.dumps({"command": c})}}
    asst = lambda calls: {"role": "assistant", "content": None, "tool_calls": calls}
    msgs = [{"role": "system"}, {"role": "user"}, asst([call("ls")]), {"role": "tool"},
            asst(None), {"role": "user"}, asst([call("cat a"), call("cat b"), {"function": {"arguments": "{bad"}}]), {"role": "tool"}]
    assert tb.oa_commands(msgs) == [["ls"], [], ["cat a", "cat b"]]


def test_mercor_commands_from_new_terminal_output():
    t = {"trajectory": {"trajectory_messages": [
        {"role": "assistant", "content": "a1"},
        {"role": "tool", "content": "New Terminal Output:\n\nroot@modal:/app# cat > /app/f.py << 'EOF'\n> with open('x', 'w') as f:\n>     f.write('1')\n> EOF\nroot@modal:/app# python3 /app/f.py\nroot@modal:/app#\n\n"},
        {"role": "assistant", "content": "a2"},
        {"role": "tool", "content": "Current Terminal Screen:\nroot@modal:/app# ls\nf.py\nroot@modal:/app#"},
        {"role": "assistant", "content": "a3"},
        {"role": "tool", "content": "Previous response had parsing errors:\nERROR: bad json"},
        {"role": "assistant", "content": "a4"},
        {"role": "tool", "content": "Previous response had warnings:\nWARNINGS: - Extra text\n\nNew Terminal Output:\n\n(venv) root@modal:/app/src# grep -n foo a.py\n3:foo\nroot@modal:/app/src#"},
    ]}}
    assert tb.mercor_commands(t) == [
        ["cat > /app/f.py << 'EOF'\nwith open('x', 'w') as f:\n    f.write('1')\nEOF", "python3 /app/f.py"],
        [], [], ["grep -n foo a.py"]]
    assert tb.classify("\n".join(tb.mercor_commands(t)[0])) == "edit"


def test_newline_after_operator_keeps_operator():
    assert tb.classify("cat /testbed/a.py 2>/dev/null ||\nfind / -name a.py") == "read_file"


def test_find_exec_sed_in_place_is_edit():
    assert tb.classify(r"find /testbed -name '*.py' -exec sed -i 's/foo/bar/g' {} \;") == "edit"
    assert tb.classify(r"find /testbed -name '*.py' -exec grep -l foo {} \;") == "search"


def test_escaped_semicolon_does_not_split():
    # 不处理反斜杠转义时，\; 会把 " -print" 切成单独一段（程序 "-print" → run_other）
    assert tb.classify(r"find . -name x -exec grep y {} \; -print") == "search"


def test_mercor_joins_lines_wrapped_at_160_columns():
    prompt = "root@modal:/app# "
    cmd = "for url in " + " ".join(f"https://example.com/file{i:03d}.tar.gz" for i in range(12)) + "; do wget -q $url; done"
    first, second, third = cmd[:160 - len(prompt)], cmd[160 - len(prompt):160 - len(prompt) + 160], cmd[160 - len(prompt) + 160:]
    assert len(prompt + first) == 160 and len(second) == 160 and 0 < len(third) < 160
    heredoc = "> " + "x" * 158
    t = {"trajectory": {"trajectory_messages": [
        {"role": "assistant", "content": "a1"},
        {"role": "tool", "content": "New Terminal Output:\n\n" + "\n".join([prompt + first, second, third, "done", prompt + "ls"])},
        {"role": "assistant", "content": "a2"},
        {"role": "tool", "content": "New Terminal Output:\n\n" + "\n".join([prompt + "cat > /app/a.py << 'EOF'", heredoc, "yy", "> EOF", "plain output"])},
    ]}}
    assert tb.mercor_commands(t) == [[cmd, "ls"], ["cat > /app/a.py << 'EOF'\n" + "x" * 158 + "yy\nEOF"]]
    assert tb.classify(tb.mercor_commands(t)[0][0]) == "run_other"
