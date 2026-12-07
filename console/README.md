# ForgePilot Console

A local web UI for the ForgePilot engine runner and the checked-in eval traces.

```bash
pnpm install
pnpm build            # optional but recommended: the runner starts in ~1s from dist instead of ~13s via tsx
pnpm console          # → http://127.0.0.1:5178   (or: node --import tsx console/server.ts --port 5178)
```

## What it does

| Page | Purpose |
|---|---|
| **Fix a bug** | The demo flow. Pull in code (the built-in `fixtures/buggy-shop`, a git URL, or a local folder), describe the bug, and give the test command. The platform copies the code into a scratch workspace, runs the baseline tests, lets the agent write a regression test and fix the code, then **verifies by rule** (see below). If verification fails, the failure output goes back to the agent for another round. The job page shows the steps, the verdict, the diff, a before/after test table and the raw test output. |
| **New run** | Start a pi agent run through `spawnRunner` / `EngineClient` (the same path `scripts/t1-real-run.ts` uses). Choose the tools, thinking level and approval policy. |
| **Run view** | A live timeline of `SequencedEvent`s: streaming assistant text, model requests with token usage, and tool calls with their input and output. Every tool call arrives as an `intercept_request` (callback mode). You can **Allow**, **Block** (with a reason sent back to the model) or **Ask again** (sends `confirm`, which triggers a `confirm_request`). You can cancel the run at any time. |
| **Runs** | The runs started in this server session, in memory only. The sidebar badge counts tool calls waiting for you. |
| **Eval traces** | Browse `eval/traces/*`. For each attempt you can replay the agent timeline from `events.jsonl`, view `patch.diff` with diff colouring, check FAIL_TO_PASS / PASS_TO_PASS results, and inspect `record.json`. |

### How a fix is verified

The agent's word does not count. After each round the console runs the test command twice:

1. On the fixed workspace: the full suite must pass (exit code 0), and the agent's new tests must pass.
2. On a copy of the **original** code with only the agent's new or changed test files added: those tests must fail there. This proves they reproduce the bug.

Every test that passed in the baseline must still pass, and some non-test code must have changed. Per-test results are parsed from `unittest -v` and `pytest -v` output. With other runners only exit codes are checked. The job stops when all checks pass, when the round limit is reached, or when a round leaves the code unchanged (no progress). In those last two cases it is handed to a person.

- **Scripted demo**: needs no API key. A scripted model drives the real engine on `buggy-shop`: it reads the code, writes `tests/test_coupon_bug.py`, and edits `pricing.py`. The tests and the verdict are real.
- **Real model**: any pi `models.json`, e.g. GPT. Add `powershell` (Windows) or `bash` so the agent can run the tests itself.
- The original repo or folder is never modified. Clones and copies go to a temp folder (`fp-fix-*`), with `node_modules` and virtualenvs skipped.

### Model sources

- **Demo (scripted model)**: needs no API key. `tests/helpers/fake-openai-server.ts` serves a fixed script (`ls`, `read`, `read`, `write`, then a summary) to the *real* pi engine. The run works on a fresh temp copy of `tests/fixtures/sample-repo`.
- **Real model**: point at a pi `models.json` (the file the runner takes with `--models`). The console lists its providers and models but never sends API keys to the browser.

### Approval policies

- **Ask for every tool**: every intercept waits for you. The runner is started with `--intercept-timeout-ms 900000`, so you have 15 minutes to answer.
- **Auto-allow read-only**: `read`, `grep`, `find` and `ls` are allowed automatically; everything else asks you.
- **Allow everything**: no prompts. Use this only on a disposable working directory.

## Notes

- The server binds to `127.0.0.1` only. Non-GET requests must be same-origin JSON.
- `grep` and `find` need `rg` / `fd` on `PATH`. The runner sets `PI_OFFLINE=1`, so pi will not download them.
- The console is a standalone add-on. It does not change any package under `packages/`.
