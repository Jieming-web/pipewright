// ForgePilot Console — vanilla JS single-page app (no build step)

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const fmt = (n) => (n == null ? "—" : n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e4 ? (n / 1e3).toFixed(1) + "k" : n.toLocaleString("en-US"));
const dur = (s) => (s == null ? "—" : s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`);
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : new Date(iso).toLocaleString(); };
const icon = {
  read: '<path d="M4 4h10l6 6v10H4z"/><path d="M14 4v6h6"/>',
  write: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  bash: '<path d="M4 17l6-6-6-6"/><path d="M12 19h8"/>',
  powershell: '<path d="M4 17l6-6-6-6"/><path d="M12 19h8"/>',
  grep: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  find: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  ls: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v5h1"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  caret: '<path d="M9 6l6 6-6 6"/>',
  flask: '<path d="M9 3h6M10 3v6L4 19a1 1 0 001 2h14a1 1 0 001-2l-6-10V3"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24">${icon[name] ?? icon.info}</svg>`;

let INFO = { tools: [], readOnlyTools: [], thinking: ["off"] };
let activeStream = null;

function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (isErr ? " err" : "");
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 4500);
}
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers ?? {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}
const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body ?? {}) });

// ───────────────────────── router ─────────────────────────
const routes = [
  [/^#\/fix$/, () => fixFormView(), "fix"],
  [/^#\/fix\/([\w-]+)$/, (m) => fixJobView(m[1]), "fix"],
  [/^#\/new$/, () => newRunView(), "new"],
  [/^#\/runs$/, () => runsView(), "runs"],
  [/^#\/run\/([\w-]+)$/, (m) => runView(m[1]), "runs"],
  [/^#\/traces$/, () => tracesView(), "traces"],
  [/^#\/trace\/([^/]+)$/, (m) => traceView(decodeURIComponent(m[1])), "traces"],
  [/^#\/trace\/([^/]+)\/(.+)$/, (m) => attemptView(decodeURIComponent(m[1]), decodeURIComponent(m[2])), "traces"],
];
const streams = new Set();
function route() {
  activeStream?.close();
  activeStream = null;
  for (const s of streams) s.close();
  streams.clear();
  const hash = location.hash || "#/fix";
  for (const [re, fn, nav] of routes) {
    const m = re.exec(hash);
    if (m) {
      document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === nav));
      view.innerHTML = "";
      window.scrollTo(0, 0);
      return fn(m);
    }
  }
  location.hash = "#/fix";
}
window.addEventListener("hashchange", route);

// ───────────────────────── fix a bug ─────────────────────────
const FIX_KEY = "fp-console-fix";
const FORM_KEY = "fp-console-form";
const jobStatusLabel = { running: "running", fixed: "fixed", not_fixed: "not fixed", error: "error", cancelled: "cancelled" };
const jobPill = { running: "running", fixed: "settled", not_fixed: "failed", error: "error", cancelled: "cancelled" };
const renderDiff = (patch) =>
  patch
    .split("\n")
    .map((l) => {
      const c = l.startsWith("diff --git") ? "file" : l.startsWith("@@") ? "hunk" : l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : "";
      return `<div class="${c}">${esc(l) || " "}</div>`;
    })
    .join("");

async function fixFormView() {
  const { jobs, demo: DEMO } = await api("/api/fix");
  const saved = JSON.parse(localStorage.getItem(FIX_KEY) ?? "{}");
  const runForm = JSON.parse(localStorage.getItem(FORM_KEY) ?? "{}");
  const shell = INFO.platform === "win32" ? "powershell" : "bash";
  const st = {
    kind: saved.kind ?? "demo",
    value: saved.value ?? "",
    bug: saved.bug ?? DEMO.bug,
    testCmd: saved.testCmd ?? DEMO.testCmd,
    demo: saved.demo ?? !INFO.defaultModelsPath,
    modelsPath: saved.modelsPath || runForm.modelsPath || INFO.defaultModelsPath || "",
    model: saved.model ?? runForm.model ?? "",
    tools: saved.tools ?? ["read", "ls", "edit", "write", shell],
    approval: saved.approval ?? "readonly",
    maxRounds: saved.maxRounds ?? 3,
    thinking: saved.thinking ?? "off",
    models: [],
  };
  const sources = {
    demo: ["Demo repo", "A small checkout service with a real bug: coupons are subtracted as dollars instead of percent. Its tests all pass today."],
    git: ["Git URL", "Cloned with --depth 1 into a scratch folder. The original repository is never changed."],
    local: ["Local folder", "Copied into a scratch folder (without node_modules and virtualenvs). Your folder is never changed."],
  };
  const approvals = { manual: "Ask for every tool", readonly: "Auto-allow reads", all: "Allow everything" };
  const el = h(`
    <div>
      <div class="page-head"><div><h1>Fix a bug</h1><p>Pull in some code, describe the bug, and let the agent fix it. The platform checks the fix with tests, not with the model's word.</p></div></div>
      <div class="grid-2">
        <form class="panel panel-pad" id="f" autocomplete="off">
          <div class="field"><label>Code to fix</label><div class="seg" id="src"></div><div class="seg-desc" id="src-desc"></div></div>
          <div class="field" id="src-val-f"><input type="text" id="src-val" /></div>
          <div class="field"><label>Bug report</label><textarea id="bug" placeholder="What goes wrong, how to trigger it, what you expected…"></textarea></div>
          <div class="field"><label>Test command</label><input type="text" id="testCmd" class="mono" /><span class="hint">Run in the repo root before and after the fix. Use a verbose runner (e.g. <code>python -m unittest -v</code>, <code>pytest -v</code>) so results show per test.</span></div>
          <div class="field">
            <label>Model</label>
            <div class="seg" id="mode"><button type="button" data-v="demo">Scripted demo</button><button type="button" data-v="real">Real model · models.json</button></div>
            <div class="seg-desc" id="mode-desc"></div>
          </div>
          <div id="real">
            <div class="field"><label>pi models.json</label><div class="inline"><input type="text" id="modelsPath" placeholder="C:\\path\\to\\models.json" /><button type="button" class="btn" id="load">Load models</button></div></div>
            <div class="field"><label>Model</label><select id="model"><option value="">Load a models.json first</option></select></div>
            <div class="field"><label>Tools</label><div class="chips" id="tools"></div><span class="hint">ls, read, write and edit are always on. Add <code>${shell}</code> so the agent can run the tests itself.</span></div>
          </div>
          <div class="field" style="flex-direction:row;gap:24px;flex-wrap:wrap">
            <div style="display:flex;flex-direction:column;gap:6px"><span class="label">Approval policy</span><div class="seg" id="approval"></div></div>
            <div style="display:flex;flex-direction:column;gap:6px;min-width:120px"><span class="label">Max rounds</span><select id="maxRounds">${[1, 2, 3, 4, 5].map((n) => `<option ${n === st.maxRounds ? "selected" : ""}>${n}</option>`).join("")}</select></div>
          </div>
          <div style="display:flex;justify-content:flex-end"><button class="btn primary lg" id="go" type="submit">${svg("check")} Fix it</button></div>
        </form>
        <div class="side" style="display:flex;flex-direction:column;gap:16px">
          <div class="panel panel-pad">
            <h3>What happens</h3>
            <ol class="steps">
              <li><b>Pull</b> the code into a scratch workspace and record a baseline commit.</li>
              <li><b>Baseline tests</b> run on the untouched code.</li>
              <li>The <b>agent</b> writes a regression test and fixes the code. You approve edits as they happen.</li>
              <li>The platform <b>verifies</b>: the new test must fail on the original code and pass on the fix, and nothing that passed before may break.</li>
              <li>Not fixed? The failure goes back to the agent for <b>another round</b>, until it passes or the round limit is hit.</li>
              <li><b>Review</b> the diff and the test evidence.</li>
            </ol>
          </div>
          <div class="panel" id="recent"></div>
        </div>
      </div>
    </div>`);
  view.append(el);
  const save = () => localStorage.setItem(FIX_KEY, JSON.stringify({ ...st, models: undefined }));
  $("#bug", el).value = st.bug;
  $("#testCmd", el).value = st.testCmd;
  $("#modelsPath", el).value = st.modelsPath;
  $("#recent", el).innerHTML = jobs.length
    ? `<table><thead><tr><th>Recent fixes</th><th>Status</th></tr></thead><tbody>${jobs.slice(0, 8).map((j) => `<tr data-id="${esc(j.id)}"><td><div class="ellipsis" style="max-width:260px">${esc(j.bug)}</div><span class="hint mono">${esc(j.id)} · ${esc(j.source.kind === "demo" ? "demo repo" : j.source.value)}</span></td><td><span class="pill ${jobPill[j.status]}">${jobStatusLabel[j.status]}</span></td></tr>`).join("")}</tbody></table>`
    : `<div class="panel-pad hint">No fixes yet in this session.</div>`;
  $("#recent", el).addEventListener("click", (ev) => { const tr = ev.target.closest("tr[data-id]"); if (tr) location.hash = `#/fix/${tr.dataset.id}`; });

  const paint = () => {
    if (st.demo) st.kind = "demo";
    $("#src", el).innerHTML = Object.entries(sources).map(([k, [l]]) => `<button type="button" data-v="${k}" class="${k === st.kind ? "on" : ""}" ${st.demo && k !== "demo" ? "disabled title='The scripted demo model only knows the demo repo'" : ""}>${l}</button>`).join("");
    $("#src-desc", el).textContent = sources[st.kind][1];
    $("#src-val-f", el).style.display = st.kind === "demo" ? "none" : "";
    $("#src-val", el).placeholder = st.kind === "git" ? "https://github.com/owner/repo.git" : "C:\\path\\to\\your\\repo";
    $("#src-val", el).value = st.value;
    el.querySelectorAll("#mode button").forEach((b) => b.classList.toggle("on", (b.dataset.v === "demo") === st.demo));
    $("#mode-desc", el).textContent = st.demo
      ? "No API key needed. A scripted model drives the real engine through a full fix. The tests and the verdict are real."
      : "Uses a pi models.json, e.g. your GPT setup. Works with the demo repo, a git URL or a local folder.";
    $("#real", el).style.display = st.demo ? "none" : "";
    const always = new Set(["ls", "read", "write", "edit"]);
    $("#tools", el).innerHTML = INFO.tools.map((t) => `<span class="chip ${st.tools.includes(t) || always.has(t) ? "on" : ""} ${INFO.readOnlyTools.includes(t) ? "" : "danger"}" data-t="${t}" ${always.has(t) ? "disabled" : ""}>${t}</span>`).join("");
    $("#approval", el).innerHTML = Object.entries(approvals).map(([k, l]) => `<button type="button" data-v="${k}" class="${k === st.approval ? "on" : ""}">${l}</button>`).join("");
  };
  const fillModels = () => {
    $("#model", el).innerHTML = st.models.length
      ? st.models.map((m) => { const v = `${m.provider}/${m.id}`; return `<option value="${esc(v)}" ${v === st.model ? "selected" : ""}>${esc(m.provider)} / ${esc(m.name)}</option>`; }).join("")
      : `<option value="">Load a models.json first</option>`;
    if (st.models.length && !st.models.some((m) => `${m.provider}/${m.id}` === st.model)) st.model = `${st.models[0].provider}/${st.models[0].id}`;
  };
  const loadModels = async (quiet) => {
    st.modelsPath = $("#modelsPath", el).value.trim();
    if (!st.modelsPath) return;
    try { st.models = (await api(`/api/models?path=${encodeURIComponent(st.modelsPath)}`)).models; fillModels(); save(); if (!quiet) toast(`Loaded ${st.models.length} model(s)`); }
    catch (e) { if (!quiet) toast(e.message, true); }
  };
  paint();
  if (st.modelsPath) loadModels(true);

  el.addEventListener("click", (ev) => {
    const b = ev.target.closest("button, .chip");
    if (!b || b.disabled) return;
    if (b.closest("#src")) {
      st.kind = b.dataset.v;
      if (st.kind === "demo") { st.bug = DEMO.bug; st.testCmd = DEMO.testCmd; $("#bug", el).value = st.bug; $("#testCmd", el).value = st.testCmd; }
      else if (st.bug === DEMO.bug) { st.bug = ""; $("#bug", el).value = ""; }
      paint(); save();
    } else if (b.closest("#mode")) {
      st.demo = b.dataset.v === "demo";
      if (st.demo) { st.bug = DEMO.bug; st.testCmd = DEMO.testCmd; $("#bug", el).value = st.bug; $("#testCmd", el).value = st.testCmd; }
      paint(); save();
    } else if (b.closest("#approval")) { st.approval = b.dataset.v; paint(); save(); }
    else if (b.classList.contains("chip") && !b.hasAttribute("disabled")) { const t = b.dataset.t; st.tools = st.tools.includes(t) ? st.tools.filter((x) => x !== t) : [...st.tools, t]; paint(); save(); }
    else if (b.id === "load") loadModels(false);
  });
  el.addEventListener("input", (ev) => {
    const id = ev.target.id;
    if (id === "bug") st.bug = ev.target.value;
    if (id === "testCmd") st.testCmd = ev.target.value;
    if (id === "src-val") st.value = ev.target.value;
    if (id === "modelsPath") st.modelsPath = ev.target.value;
    save();
  });
  el.addEventListener("change", (ev) => {
    if (ev.target.id === "model") st.model = ev.target.value;
    if (ev.target.id === "maxRounds") st.maxRounds = Number(ev.target.value);
    save();
  });
  $("#f", el).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const go = $("#go", el);
    go.disabled = true;
    go.innerHTML = `<span class="spinner"></span> Starting…`;
    try {
      const [provider, ...rest] = st.model.split("/");
      const j = await post("/api/fix", {
        source: { kind: st.kind, value: st.value.trim() },
        bug: st.bug,
        testCmd: st.testCmd.trim(),
        demo: st.demo,
        modelsPath: st.modelsPath.trim(),
        model: { provider, id: rest.join("/") },
        tools: st.tools,
        thinking: st.thinking,
        approval: st.approval,
        maxRounds: st.maxRounds,
      });
      location.hash = `#/fix/${j.id}`;
    } catch (e) {
      toast(e.message, true);
      go.disabled = false;
      go.innerHTML = `${svg("check")} Fix it`;
    }
  });
}

async function fixJobView(id) {
  view.innerHTML = `<div class="loading"><span class="spinner"></span>Connecting…</div>`;
  const el = h(`
    <div>
      <div class="crumbs"><a href="#/fix">Fix a bug</a> / ${esc(id)}</div>
      <div class="panel run-head">
        <div class="top"><div class="avatar user">BUG</div><div class="prompt" id="bug"></div><span class="pill" id="status">…</span><button class="btn bad sm" id="cancel">${svg("x")} Cancel</button></div>
        <div class="meta" id="meta"></div>
      </div>
      <div class="stepper" id="stepper"></div>
      <div id="verdict"></div>
      <div class="tabs" id="tabs">
        <button data-t="agent" class="on">Agent<span class="n" id="n-agent"></span></button>
        <button data-t="changes">Changes<span class="n" id="n-changes"></span></button>
        <button data-t="tests">Tests<span class="n" id="n-tests"></span></button>
        <button data-t="output">Test output</button>
      </div>
      <div class="pane" data-p="agent" id="rounds"></div>
      <div class="pane" data-p="changes" hidden></div>
      <div class="pane" data-p="tests" hidden></div>
      <div class="pane" data-p="output" hidden></div>
    </div>`);
  const roundEls = new Map();
  let shown = false;
  $("#tabs", el).addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    el.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
    el.querySelectorAll(".pane").forEach((p) => (p.hidden = p.dataset.p !== b.dataset.t));
  });
  $("#cancel", el).addEventListener("click", async () => { try { await post(`/api/fix/${id}/cancel`); toast("Cancel requested"); } catch (e) { toast(e.message, true); } });

  const stepNames = { pull: "Pull code", baseline: "Baseline tests", agent: "Agent fixes", verify: "Verify", review: "Review" };
  const stIcon = { done: "check", failed: "x", active: null, pending: null, skipped: null };
  const tagFor = (s) => (s ? `<span class="tag ${s === "pass" ? "ok" : s === "skip" ? "" : "err"}">${s}</span>` : `<span class="hint">—</span>`);

  const addRound = (r) => {
    if (roundEls.has(r.runId)) return;
    const sec = h(`<section class="round"><div class="round-h"><b>Round ${r.n}</b><a class="hint mono" href="#/run/${esc(r.runId)}">${esc(r.runId)}</a><span class="pill starting" data-st>running</span></div><div class="stats" data-stats></div><div class="timeline" data-tl></div></section>`);
    $("#rounds", el).append(sec);
    const tl = new Timeline(sec.querySelector("[data-tl]"), { runId: r.runId, onChange: (t) => (sec.querySelector("[data-stats]").innerHTML = statsHtml(t.stats, [["Awaiting you", `${t.pending}`]])) });
    const src = new EventSource(`/api/runs/${r.runId}/stream`);
    streams.add(src);
    src.onmessage = (ev) => { tl.add(JSON.parse(ev.data)); refreshBadge(); };
    src.addEventListener("end", () => { src.close(); streams.delete(src); refreshBadge(); });
    roundEls.set(r.runId, sec);
  };

  const render = (j) => {
    if (!shown) { view.innerHTML = ""; view.append(el); shown = true; }
    $("#bug", el).textContent = j.bug;
    const p = $("#status", el);
    p.className = `pill ${jobPill[j.status]}`;
    p.textContent = jobStatusLabel[j.status];
    $("#cancel", el).style.display = j.status === "running" ? "" : "none";
    $("#meta", el).innerHTML = [
      ["Code", j.source.kind === "demo" ? "demo repo · buggy-shop" : j.source.value],
      ["Tests", j.testCmd],
      ["Model", j.demo ? "scripted demo" : `${j.model.provider}/${j.model.id}`],
      ["Approval", { manual: "every tool", readonly: "auto-allow reads", all: "allow all" }[j.approval]],
      ["Rounds", `${j.rounds.length} / ${j.maxRounds}`],
    ].map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join("");
    $("#stepper", el).innerHTML = Object.entries(stepNames)
      .map(([k, name], i) => {
        const s = j.steps[k];
        return `<div class="step-node ${s.state}"><div class="dot">${stIcon[s.state] ? svg(stIcon[s.state]) : s.state === "active" ? `<span class="spinner"></span>` : i + 1}</div><div class="txt"><b>${name}</b><span>${esc(s.detail ?? (s.state === "skipped" ? "skipped" : ""))}</span></div></div>`;
      })
      .join(`<div class="step-line"></div>`);

    for (const r of j.rounds) {
      addRound(r);
      const sec = roundEls.get(r.runId);
      const pill = sec.querySelector("[data-st]");
      const rs = r.verdict ? (r.verdict.fixed ? ["settled", "verified"] : ["failed", "verification failed"]) : r.status ? [r.status, r.status] : ["starting", "running"];
      pill.className = `pill ${rs[0]}`;
      pill.textContent = rs[1];
    }
    $("#n-agent", el).textContent = j.rounds.length ? `${j.rounds.length} round${j.rounds.length > 1 ? "s" : ""}` : "";

    const last = [...j.rounds].reverse().find((r) => r.verdict);
    const v = last?.verdict;
    const head =
      j.status === "fixed" ? ["ok", "check", "Fixed and verified", j.message] :
      j.status === "not_fixed" ? ["err", "x", "Not fixed: handed to a person", j.message] :
      j.status === "error" ? ["err", "x", "Stopped with an error", j.message] :
      j.status === "cancelled" ? ["warn", "x", "Cancelled", j.message] : null;
    $("#verdict", el).innerHTML = head || v
      ? `<div class="panel verdict ${head ? head[0] : ""}">
          ${head ? `<div class="verdict-h">${svg(head[1])}<div><b>${head[2]}</b>${head[3] ? `<small>${esc(head[3])}</small>` : ""}</div></div>` : ""}
          ${v ? `<div class="checks">${v.checks.map((c) => `<div class="check ${c.ok ? "ok" : "bad"}">${svg(c.ok ? "check" : "x")}<div><b>${esc(c.label)}</b><span>${esc(c.detail ?? "")}</span></div></div>`).join("")}</div>` : ""}
        </div>`
      : "";

    // changes
    const files = j.diff.split("\n").filter((l) => l.startsWith("diff --git")).length;
    $("#n-changes", el).textContent = files ? `${files} file${files > 1 ? "s" : ""}` : "";
    el.querySelector('[data-p="changes"]').innerHTML = j.diff.trim() ? `<div class="panel"><pre class="diff">${renderDiff(j.diff)}</pre></div>` : `<div class="panel empty">${svg("info")}<h3>No changes yet</h3><p>The diff appears here after the agent's first round.</p></div>`;

    // tests: before / new test on original code / after
    const lr = j.rounds.at(-1);
    const after = last?.after ?? lr?.after, repro = last?.repro ?? lr?.repro, base = j.baseline;
    const ids = [...new Set([...Object.keys(base?.tests ?? {}), ...Object.keys(after?.tests ?? {})])];
    const isNew = (t) => base && !(t in base.tests);
    ids.sort((a, b) => (isNew(b) ? 1 : 0) - (isNew(a) ? 1 : 0) || a.localeCompare(b));
    $("#n-tests", el).textContent = after ? `${Object.values(after.tests).filter((s) => s === "pass").length}✓ ${Object.values(after.tests).filter((s) => s === "fail" || s === "error").length}✗` : base ? `${ids.length}` : "";
    el.querySelector('[data-p="tests"]').innerHTML = ids.length
      ? `<div class="panel"><table class="tests"><thead><tr><th>Test</th><th>Before (original code)</th><th>New test on original code</th><th>After the fix</th></tr></thead><tbody>${ids
          .map((t) => `<tr><td class="mono">${esc(t)} ${isNew(t) ? `<span class="tag info">new</span>` : ""}</td><td>${isNew(t) ? `<span class="hint">—</span>` : tagFor(base?.tests[t])}</td><td>${isNew(t) ? tagFor(repro?.tests[t] ?? (repro ? "error" : undefined)) : `<span class="hint">—</span>`}</td><td>${tagFor(after?.tests[t])}</td></tr>`)
          .join("")}</tbody></table></div>`
      : `<div class="panel empty">${svg("info")}<h3>No per-test results yet</h3><p>${base ? "The test command's output did not list individual tests. Exit codes are still checked; see Test output." : "Waiting for the baseline run."}</p></div>`;

    const outs = [["Baseline (original code)", base], ...j.rounds.flatMap((r) => [[`Round ${r.n}: new test on original code`, r.repro], [`Round ${r.n}: after the fix`, r.after]])].filter(([, t]) => t);
    el.querySelector('[data-p="output"]').innerHTML = outs.length
      ? outs.map(([title, t]) => `<details class="panel mb"><summary>${esc(title)} <span class="tag ${t.exitCode === 0 ? "ok" : "err"}">exit ${t.exitCode ?? "—"}${t.timedOut ? " · timed out" : ""}</span><span class="hint mono">${esc(t.cmd)} · ${(t.durationMs / 1000).toFixed(1)}s</span></summary><pre class="md">${esc(t.output)}</pre></details>`).join("")
      : `<div class="panel empty">${svg("info")}<h3>No test runs yet</h3></div>`;
  };

  const src = new EventSource(`/api/fix/${id}/stream`);
  streams.add(src);
  src.onmessage = (ev) => render(JSON.parse(ev.data));
  src.addEventListener("end", () => { src.close(); streams.delete(src); });
  src.onerror = () => { if (!shown) { view.innerHTML = ""; view.append(emptyState("Fix job not found", "The console server may have restarted. Jobs are kept in memory only.", "#/fix", "Start a fix")); src.close(); } };
}

// ───────────────────────── new run ─────────────────────────
function newRunView() {
  const saved = JSON.parse(localStorage.getItem(FORM_KEY) ?? "{}");
  const st = {
    demo: saved.demo ?? !INFO.defaultModelsPath,
    prompt: saved.prompt ?? "Give me a quick tour of this repository and draft review notes in NOTES.md.",
    workDir: saved.workDir || INFO.defaultWorkDir || "",
    modelsPath: saved.modelsPath || INFO.defaultModelsPath || "",
    model: saved.model ?? "",
    tools: saved.tools ?? ["read", "grep", "find", "ls"],
    thinking: saved.thinking ?? "off",
    approval: saved.approval ?? "manual",
    models: [],
  };
  const approvals = {
    manual: ["Ask for every tool", "Every tool call pauses until you allow or block it."],
    readonly: ["Auto-allow read-only", "read, grep, find and ls run immediately; anything that can change files asks you first."],
    all: ["Allow everything", "No approvals. Only use this in a disposable working directory."],
  };

  const el = h(`
    <div>
      <div class="page-head"><div><h1>New run</h1><p>Launch a pi agent through the ForgePilot runner and supervise every tool call.</p></div></div>
      <div class="grid-2">
        <form class="panel panel-pad" id="f" autocomplete="off">
          <div class="field"><label>Task prompt</label><textarea id="prompt" placeholder="Describe what the agent should do…"></textarea></div>
          <div class="field">
            <label>Model source</label>
            <div class="seg" id="mode"><button type="button" data-v="demo">Demo (scripted model)</button><button type="button" data-v="real">Real model · models.json</button></div>
            <div class="seg-desc" id="mode-desc"></div>
          </div>
          <div id="real">
            <div class="field">
              <label>pi models.json</label>
              <div class="inline"><input type="text" id="modelsPath" placeholder="C:\\path\\to\\models.json" /><button type="button" class="btn" id="load">Load models</button></div>
            </div>
            <div class="field"><label>Model</label><select id="model"><option value="">Load a models.json first</option></select></div>
            <div class="field"><label>Working directory</label><input type="text" id="workDir" placeholder="Absolute path the agent works in" /><span class="hint">The agent reads and edits files here. Use a scratch copy if you are trying out write tools.</span></div>
          </div>
          <div class="field"><label>Tools</label><div class="chips" id="tools"></div><span class="hint" id="tools-hint"></span></div>
          <div class="field" style="flex-direction:row;gap:24px;flex-wrap:wrap">
            <div style="display:flex;flex-direction:column;gap:6px"><span class="label">Approval policy</span><div class="seg" id="approval"></div></div>
            <div style="display:flex;flex-direction:column;gap:6px;min-width:140px"><span class="label">Thinking</span><select id="thinking"></select></div>
          </div>
          <div class="seg-desc" id="approval-desc" style="margin:-8px 0 20px"></div>
          <div style="display:flex;justify-content:flex-end;gap:10px"><button class="btn primary lg" id="go" type="submit">${svg("caret")} Start run</button></div>
        </form>
        <div class="side" style="display:flex;flex-direction:column;gap:16px">
          <div class="panel panel-pad">
            <h3>How a run works</h3>
            <ol class="steps">
              <li>The console spawns an <b>engine-runner</b> process and connects to it over the runner WebSocket protocol.</li>
              <li>pi plans and calls tools. Every call arrives here as an <b>intercept request</b> in <code>callback</code> mode.</li>
              <li>You <b>allow</b>, <b>block</b> (the reason goes back to the model), or ask for a <b>second confirmation</b>.</li>
              <li>The run ends with <b>settled</b>, <b>failed</b> or <b>cancelled</b>. You can cancel at any time.</li>
            </ol>
          </div>
          <div class="callout" id="demo-note">${svg("flask")}<div><b style="color:var(--text)">Demo mode</b> needs no API key. A scripted fake OpenAI-compatible server drives the <i>real</i> pi engine on a fresh copy of <code>tests/fixtures/sample-repo</code>. It lists files, reads <code>README.md</code> and <code>orders.py</code>, and asks to write <code>NOTES.md</code>.</div></div>
        </div>
      </div>
    </div>`);
  view.append(el);

  const save = () => localStorage.setItem(FORM_KEY, JSON.stringify({ ...st, models: undefined }));
  $("#prompt", el).value = st.prompt;
  $("#workDir", el).value = st.workDir;
  $("#modelsPath", el).value = st.modelsPath;
  $("#thinking", el).innerHTML = INFO.thinking.map((t) => `<option ${t === st.thinking ? "selected" : ""}>${t}</option>`).join("");

  const paint = () => {
    el.querySelectorAll("#mode button").forEach((b) => b.classList.toggle("on", (b.dataset.v === "demo") === st.demo));
    $("#mode-desc", el).textContent = st.demo ? "No API key needed. Runs the real engine against a scripted model on a sandbox copy of the sample repo." : "Uses a pi models.json (the same file the runner takes with --models). API keys stay on this machine.";
    $("#real", el).style.display = st.demo ? "none" : "";
    $("#demo-note", el).style.display = st.demo ? "" : "none";
    const forced = st.demo ? new Set(["ls", "read", "write"]) : new Set();
    $("#tools", el).innerHTML = INFO.tools
      .map((t) => {
        const on = st.tools.includes(t) || forced.has(t);
        const danger = !INFO.readOnlyTools.includes(t);
        return `<span class="chip ${on ? "on" : ""} ${danger ? "danger" : ""}" data-t="${t}" ${forced.has(t) ? "disabled" : ""}>${t}</span>`;
      })
      .join("");
    $("#tools-hint", el).textContent = st.demo ? "The demo script needs ls, read and write. Amber tools can change files or run commands." : "Amber tools can change files or run commands.";
    $("#approval", el).innerHTML = Object.entries(approvals).map(([k, [l]]) => `<button type="button" data-v="${k}" class="${k === st.approval ? "on" : ""}">${l}</button>`).join("");
    $("#approval-desc", el).textContent = approvals[st.approval][1];
  };
  const fillModels = () => {
    $("#model", el).innerHTML = st.models.length
      ? st.models.map((m) => { const v = `${m.provider}/${m.id}`; return `<option value="${esc(v)}" ${v === st.model ? "selected" : ""}>${esc(m.provider)} / ${esc(m.name)}${m.reasoning ? " · reasoning" : ""}</option>`; }).join("")
      : `<option value="">Load a models.json first</option>`;
    if (st.models.length && !st.models.some((m) => `${m.provider}/${m.id}` === st.model)) st.model = `${st.models[0].provider}/${st.models[0].id}`;
  };
  const loadModels = async (quiet) => {
    st.modelsPath = $("#modelsPath", el).value.trim();
    if (!st.modelsPath) return;
    try {
      st.models = (await api(`/api/models?path=${encodeURIComponent(st.modelsPath)}`)).models;
      fillModels();
      save();
      if (!quiet) toast(`Loaded ${st.models.length} model(s)`);
    } catch (e) {
      if (!quiet) toast(e.message, true);
    }
  };
  paint();
  if (st.modelsPath) loadModels(true);

  el.addEventListener("click", (ev) => {
    const b = ev.target.closest("button, .chip");
    if (!b) return;
    if (b.closest("#mode")) { st.demo = b.dataset.v === "demo"; paint(); save(); }
    else if (b.closest("#approval")) { st.approval = b.dataset.v; paint(); save(); }
    else if (b.classList.contains("chip") && !b.hasAttribute("disabled")) {
      const t = b.dataset.t;
      st.tools = st.tools.includes(t) ? st.tools.filter((x) => x !== t) : [...st.tools, t];
      paint(); save();
    } else if (b.id === "load") loadModels(false);
  });
  el.addEventListener("input", (ev) => {
    if (ev.target.id === "prompt") st.prompt = ev.target.value;
    if (ev.target.id === "workDir") st.workDir = ev.target.value;
    if (ev.target.id === "modelsPath") st.modelsPath = ev.target.value;
    save();
  });
  el.addEventListener("change", (ev) => {
    if (ev.target.id === "model") st.model = ev.target.value;
    if (ev.target.id === "thinking") st.thinking = ev.target.value;
    save();
  });
  $("#f", el).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const go = $("#go", el);
    go.disabled = true;
    go.innerHTML = `<span class="spinner"></span> Starting…`;
    try {
      const [provider, ...rest] = st.model.split("/");
      const run = await post("/api/runs", {
        prompt: st.prompt,
        demo: st.demo,
        workDir: st.workDir.trim(),
        modelsPath: st.modelsPath.trim(),
        model: { provider, id: rest.join("/") },
        tools: st.tools,
        thinking: st.thinking,
        approval: st.approval,
      });
      location.hash = `#/run/${run.id}`;
    } catch (e) {
      toast(e.message, true);
      go.disabled = false;
      go.innerHTML = `${svg("caret")} Start run`;
    }
  });
}

// ───────────────────────── timeline (shared by live runs and trace replay) ─────────────────────────
const outputText = (out) => {
  if (out == null) return "";
  if (typeof out === "string") return out;
  if (Array.isArray(out?.content)) return out.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  return JSON.stringify(out, null, 2);
};
const argSummary = (input) => {
  if (!input || typeof input !== "object") return JSON.stringify(input ?? "");
  const v = input.command ?? input.pattern ?? input.path ?? input.file_path ?? Object.values(input)[0];
  const extra = input.pattern && input.path ? `  in ${input.path}` : input.glob ? `  (${input.glob})` : "";
  return (typeof v === "string" ? v : JSON.stringify(v)) + extra;
};
const inline = (s) => esc(s).replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
const clip = (s, n = 6000) => (s.length > n ? s.slice(0, n) + `\n… (${(s.length - n).toLocaleString()} more characters)` : s);

class Timeline {
  constructor(root, { runId, onChange } = {}) {
    this.root = root;
    this.runId = runId;
    this.onChange = onChange ?? (() => {});
    this.tools = new Map();
    this.bubble = null;
    this.stats = { requests: 0, tools: 0, input: 0, output: 0, cacheRead: 0, errors: 0, start: null, end: null };
    this.pending = 0;
  }
  closeBubble() {
    this.bubble?.classList.remove("streaming");
    this.bubble = null;
  }
  sys(text, cls = "") {
    this.root.append(h(`<div class="sys ${cls}"><span class="line"></span><span>${text}</span><span class="line"></span></div>`));
  }
  toolCard(callId, toolName, input) {
    let t = this.tools.get(callId);
    if (t) return t;
    this.closeBubble();
    this.lastBubble = null;
    const el = h(`
      <div class="tool">
        <div class="tool-h"><span class="ico">${svg(toolName)}</span><span class="name">${esc(toolName)}</span><span class="arg">${esc(argSummary(input))}</span><span class="tags"></span><span class="caret">${svg("caret")}</span></div>
        <div class="tool-b"><section><span class="label">Input</span><pre>${esc(JSON.stringify(input, null, 2))}</pre></section></div>
      </div>`);
    el.querySelector(".tool-h").addEventListener("click", () => el.classList.toggle("open"));
    this.root.append(el);
    t = { el, tags: el.querySelector(".tags"), body: el.querySelector(".tool-b") };
    this.tools.set(callId, t);
    return t;
  }
  tag(t, key, text, cls) {
    t.tags.querySelector(`[data-k="${key}"]`)?.remove();
    if (text) t.tags.append(h(`<span class="tag ${cls}" data-k="${key}">${esc(text)}</span>`));
  }
  add(entry) {
    if (entry.kind === "event") this.event(entry.event);
    else if (entry.kind === "intercept") this.intercept(entry);
    else if (entry.kind === "intercept.answer") {
      const t = this.tools.get(entry.callId);
      if (!t) return;
      t.el.querySelector(".approve")?.remove();
      t.el.classList.remove("awaiting");
      const d = entry.decision;
      if (d.decision === "allow") this.tag(t, "gate", entry.by === "policy" ? "auto-allowed" : "allowed by you", "info");
      else if (d.decision === "block") { this.tag(t, "gate", "blocked", "err"); t.body.append(h(`<section><span class="label">Block reason sent to the model</span><pre class="err">${esc(d.reason)}</pre></section>`)); }
      else this.tag(t, "gate", "confirmation requested", "warn");
      if (entry.by !== "policy") this.pending = Math.max(0, this.pending - 1);
    } else if (entry.kind === "confirm") this.confirm(entry);
    else if (entry.kind === "confirm.answer") {
      const t = [...this.tools.values()].find((x) => x.confirmId === entry.confirmId);
      if (!t) return;
      t.el.querySelector(".approve")?.remove();
      t.el.classList.remove("awaiting");
      this.tag(t, "gate", entry.approved ? "confirmed" : "rejected", entry.approved ? "ok" : "err");
      this.pending = Math.max(0, this.pending - 1);
    } else if (entry.kind === "status") {
      if (["settled", "failed", "cancelled", "error"].includes(entry.status)) {
        this.closeBubble();
        const label = { settled: "Run settled", failed: "Run failed", cancelled: "Run cancelled", error: "Runner error" }[entry.status];
        this.root.append(h(`<div class="banner ${entry.status}">${svg(entry.status === "settled" ? "check" : "x")}<div>${label}${entry.message ? `<small>${esc(entry.message)}</small>` : ""}</div></div>`));
      }
    } else if (entry.kind === "log") this.sys(esc(entry.message), entry.level === "error" ? "err" : "");
    this.onChange(this);
  }
  event(e) {
    const t0 = Date.parse(e.at);
    this.stats.start ??= t0;
    this.stats.end = t0;
    switch (e.type) {
      case "run.started":
        this.sys(`Run started · ${esc(e.snapshot.engine.name)} ${esc(e.snapshot.engine.version)} · ${esc(e.snapshot.model.provider)}/${esc(e.snapshot.model.id)}`);
        break;
      case "text.delta":
        if (!this.bubble) {
          const m = h(`<div class="msg"><div class="avatar">AI</div><div class="bubble streaming"></div></div>`);
          this.root.append(m);
          this.bubble = this.lastBubble = m.querySelector(".bubble");
          this.bubble.dataset.raw = "";
        }
        this.bubble.dataset.raw += e.text;
        this.bubble.innerHTML = inline(this.bubble.dataset.raw.trim());
        break;
      case "message.completed":
        // message.completed usually follows model.request.finished, which already closed the bubble
        if (this.lastBubble) this.lastBubble.innerHTML = inline(e.text.trim());
        else if (e.text.trim()) this.root.append(h(`<div class="msg"><div class="avatar">AI</div><div class="bubble">${inline(e.text.trim())}</div></div>`));
        this.closeBubble();
        this.lastBubble = null;
        break;
      case "model.request.finished": {
        this.closeBubble();
        this.stats.requests++;
        const u = e.usage;
        if (u) { this.stats.input += u.input; this.stats.output += u.output; this.stats.cacheRead += u.cacheRead; }
        const err = e.stopReason === "error" || e.errorMessage;
        if (err) this.stats.errors++;
        this.root.append(h(`<div class="model-req ${err ? "err" : ""}"><span>model request #${this.stats.requests}</span><span>stop: ${esc(e.stopReason)}</span>${u ? `<span>in ${fmt(u.input)} · out ${fmt(u.output)}${u.reasoning ? ` · think ${fmt(u.reasoning)}` : ""}</span>` : ""}${e.errorMessage ? `<span>${esc(e.errorMessage)}</span>` : ""}</div>`));
        break;
      }
      case "tool.started": {
        this.stats.tools++;
        const t = this.toolCard(e.callId, e.toolName, e.input);
        this.tag(t, "state", "running", "");
        break;
      }
      case "tool.finished": {
        const t = this.toolCard(e.callId, e.toolName, null);
        this.tag(t, "state", e.isError ? "error" : "done", e.isError ? "err" : "ok");
        const text = outputText(e.output);
        t.body.append(h(`<section><span class="label">Output</span><pre class="${e.isError ? "err" : ""}">${esc(clip(text))}</pre></section>`));
        break;
      }
    }
  }
  approvePanel(t, title, buttons) {
    t.el.querySelector(".approve")?.remove();
    t.el.classList.add("awaiting", "open");
    const p = h(`<div class="approve"><div class="q">${svg("shield")} ${esc(title)}</div><div class="row"><input type="text" placeholder="Reason (sent to the model if you block)" />${buttons}</div></div>`);
    t.el.append(p);
    p.scrollIntoView({ behavior: "smooth", block: "center" });
    return p;
  }
  intercept(r) {
    const t = this.toolCard(r.callId, r.toolName, r.input);
    if (!this.runId || r.auto) return;
    this.pending++;
    this.tag(t, "gate", "awaiting approval", "warn");
    const p = this.approvePanel(t, `Allow ${r.toolName}?`, `<button class="btn ok sm" data-d="allow">${svg("check")} Allow</button><button class="btn sm" data-d="confirm">Ask again</button><button class="btn bad sm" data-d="block">${svg("x")} Block</button>`);
    p.addEventListener("click", async (ev) => {
      const b = ev.target.closest("button");
      if (!b) return;
      p.querySelectorAll("button").forEach((x) => (x.disabled = true));
      try { await post(`/api/runs/${this.runId}/decision`, { callId: r.callId, decision: b.dataset.d, reason: p.querySelector("input").value }); }
      catch (e) { toast(e.message, true); p.querySelectorAll("button").forEach((x) => (x.disabled = false)); }
    });
  }
  confirm(r) {
    const t = this.toolCard(r.callId, r.toolName, r.input);
    t.confirmId = r.confirmId;
    this.pending++;
    if (!this.runId) return;
    this.tag(t, "gate", "needs confirmation", "warn");
    const p = this.approvePanel(t, `Confirm: ${r.reason}`, `<button class="btn ok sm" data-a="1">${svg("check")} Approve</button><button class="btn bad sm" data-a="0">${svg("x")} Reject</button>`);
    p.addEventListener("click", async (ev) => {
      const b = ev.target.closest("button");
      if (!b) return;
      p.querySelectorAll("button").forEach((x) => (x.disabled = true));
      try { await post(`/api/runs/${this.runId}/confirm`, { confirmId: r.confirmId, approved: b.dataset.a === "1", reason: p.querySelector("input").value }); }
      catch (e) { toast(e.message, true); p.querySelectorAll("button").forEach((x) => (x.disabled = false)); }
    });
  }
}

const statsHtml = (s, extra = []) => {
  const wall = s.start && s.end ? (s.end - s.start) / 1000 : null;
  return [
    ["Duration", dur(wall)],
    ["Model requests", fmt(s.requests)],
    ["Tool calls", fmt(s.tools)],
    ["Input tokens", fmt(s.input)],
    ["Output tokens", fmt(s.output)],
    ...extra,
  ].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");
};

// ───────────────────────── run view ─────────────────────────
async function runView(id) {
  view.innerHTML = `<div class="loading"><span class="spinner"></span>Connecting to run…</div>`;
  const el = h(`
    <div>
      <div class="crumbs"><a href="#/runs">Runs</a> / ${esc(id)}</div>
      <div class="panel run-head">
        <div class="top"><div class="avatar user">YOU</div><div class="prompt" id="prompt"></div><span class="pill" id="status">…</span><button class="btn bad sm" id="cancel">${svg("x")} Cancel</button></div>
        <div class="meta" id="meta"></div>
      </div>
      <div class="stats" id="stats"></div>
      <div class="timeline" id="tl"></div>
    </div>`);
  let summary;
  const tl = new Timeline($("#tl", el), {
    runId: id,
    onChange: (t) => { $("#stats", el).innerHTML = statsHtml(t.stats, [["Awaiting you", `${t.pending}`]]); },
  });
  const setStatus = (s) => {
    const p = $("#status", el);
    p.className = `pill ${s}`;
    p.textContent = s;
    $("#cancel", el).style.display = ["starting", "running"].includes(s) ? "" : "none";
  };
  $("#cancel", el).addEventListener("click", async () => {
    try { await post(`/api/runs/${id}/cancel`); toast("Cancel requested"); } catch (e) { toast(e.message, true); }
  });
  const src = new EventSource(`/api/runs/${id}/stream`);
  activeStream = src;
  src.addEventListener("summary", (ev) => {
    summary = JSON.parse(ev.data);
    view.innerHTML = "";
    view.append(el);
    $("#prompt", el).textContent = summary.prompt;
    $("#meta", el).innerHTML = [
      ["Model", `${summary.model.provider}/${summary.model.id}`],
      ["Workdir", summary.workDir],
      ["Tools", summary.tools.join(", ")],
      ["Approval", { manual: "every tool", readonly: "auto read-only", all: "allow all" }[summary.approval]],
      ...(summary.demo ? [["Mode", "demo"]] : []),
    ].map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join("") + (summary.jobId ? `<span>Part of <a href="#/fix/${esc(summary.jobId)}"><b>${esc(summary.jobId)}</b></a></span>` : "");
    setStatus(summary.status);
    tl.onChange(tl);
  });
  src.onmessage = (ev) => {
    const entry = JSON.parse(ev.data);
    if (entry.kind === "status") setStatus(entry.status);
    tl.add(entry);
    if (entry.kind !== "log") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
    refreshBadge();
  };
  src.addEventListener("end", () => { src.close(); refreshBadge(); });
  src.onerror = () => {
    if (!summary) { view.innerHTML = ""; view.append(emptyState("Run not found", "The console server may have restarted. Runs are kept in memory only.", "#/new", "Start a new run")); src.close(); }
  };
}

// ───────────────────────── runs list ─────────────────────────
const emptyState = (title, text, href, cta) => h(`<div class="panel empty">${svg("info")}<h3>${esc(title)}</h3><p>${esc(text)}</p>${href ? `<a class="btn primary" href="${href}">${esc(cta)}</a>` : ""}</div>`);
async function runsView() {
  const { runs } = await api("/api/runs");
  const el = h(`<div><div class="page-head"><div><h1>Runs</h1><p>Runs launched from this console session. They are kept in memory and cleared when the server restarts.</p></div><a class="btn primary" href="#/new">${svg("caret")} New run</a></div></div>`);
  if (!runs.length) el.append(emptyState("No runs yet", "Start a demo run to see the agent, its tool calls and the approval flow in action.", "#/new", "Start a run"));
  else {
    const t = h(`<div class="panel"><table><thead><tr><th>Run</th><th>Prompt</th><th>Model</th><th>Status</th><th>Started</th></tr></thead><tbody></tbody></table></div>`);
    for (const r of runs) {
      const tr = h(`<tr><td class="mono">${esc(r.id)}</td><td><div class="ellipsis">${esc(r.prompt)}</div></td><td class="mono">${esc(r.model.provider)}/${esc(r.model.id)}</td><td><span class="pill ${r.status}">${r.status}</span>${r.pending ? ` <span class="pill pending">${r.pending} waiting</span>` : ""}</td><td>${ago(r.createdAt)}</td></tr>`);
      tr.addEventListener("click", () => (location.hash = `#/run/${r.id}`));
      t.querySelector("tbody").append(tr);
    }
    el.append(t);
  }
  view.append(el);
}
async function refreshBadge() {
  try {
    const { runs } = await api("/api/runs");
    const n = runs.reduce((s, r) => s + r.pending, 0);
    const b = $("#pending-badge");
    b.hidden = !n;
    b.textContent = n;
  } catch {}
}

// ───────────────────────── traces ─────────────────────────
async function tracesView() {
  view.innerHTML = `<div class="loading"><span class="spinner"></span>Reading eval/traces…</div>`;
  const { traces } = await api("/api/traces");
  view.innerHTML = "";
  const el = h(`<div><div class="page-head"><div><h1>Eval traces</h1><p>Fixed SWE-bench runs checked into <code>eval/traces</code>. Replay the agent, read the patch, and check the graded tests.</p></div></div></div>`);
  const tot = traces.reduce((a, t) => ({ att: a.att + t.attempts, res: a.res + t.resolved, inp: a.inp + t.inputTokens, out: a.out + t.outputTokens, wall: a.wall + t.wallSeconds }), { att: 0, res: 0, inp: 0, out: 0, wall: 0 });
  el.append(h(`<div class="stats">${[["Trace sets", traces.length], ["Attempts", tot.att], ["Resolved", `${tot.res}<small>/ ${tot.att}</small>`], ["Input tokens", fmt(tot.inp)], ["Output tokens", fmt(tot.out)], ["Agent wall time", dur(tot.wall)]].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("")}</div>`));
  if (!traces.length) el.append(emptyState("No traces found", "eval/traces is empty in this checkout."));
  const cards = h(`<div class="cards"></div>`);
  for (const t of traces) {
    const pct = t.attempts ? (t.resolved / t.attempts) * 100 : 0;
    const c = h(`
      <a class="card" href="#/trace/${encodeURIComponent(t.name)}">
        <h3>${esc(t.name)}</h3>
        <div class="meter"><i style="width:${pct}%"></i></div>
        <div class="row"><span>Resolved</span><b>${t.resolved} / ${t.attempts}</b></div>
        <div class="row"><span>Model</span><b class="mono">${esc(t.model ? t.model.id : "—")}</b></div>
        <div class="row"><span>Tokens in / out</span><b>${fmt(t.inputTokens)} / ${fmt(t.outputTokens)}</b></div>
        <div class="row"><span>Wall time</span><b>${dur(t.wallSeconds)}</b></div>
      </a>`);
    cards.append(c);
  }
  el.append(cards);
  view.append(el);
}

async function traceView(name) {
  view.innerHTML = `<div class="loading"><span class="spinner"></span>Loading trace…</div>`;
  const d = await api(`/api/traces/${encodeURIComponent(name)}`);
  view.innerHTML = "";
  const el = h(`<div><div class="crumbs"><a href="#/traces">Eval traces</a> / ${esc(name)}</div><div class="page-head"><div><h1 class="mono" style="font-size:18px">${esc(name)}</h1><p>${d.attempts.length} attempt(s)${d.run?.VERSION ? ` · <span class="mono">${esc(d.run.VERSION)}</span>` : ""}</p></div></div></div>`);
  const t = h(`<div class="panel mb"><table><thead><tr><th>Attempt</th><th>Grade</th><th>Tests (F→P / P→P)</th><th>Requests</th><th>Tool calls</th><th>Tokens in / out</th><th>Wall</th></tr></thead><tbody></tbody></table></div>`);
  for (const a of d.attempts) {
    const r = a.record ?? {};
    const status = r.grade_status ?? "ungraded";
    const tests = a.tests ? `<span style="color:var(--ok)">${a.tests.f2p.pass}✓</span>${a.tests.f2p.fail ? ` <span style="color:var(--err)">${a.tests.f2p.fail}✗</span>` : ""} / <span style="color:var(--ok)">${a.tests.p2p.pass}✓</span>${a.tests.p2p.fail ? ` <span style="color:var(--err)">${a.tests.p2p.fail}✗</span>` : ""}` : "—";
    const tr = h(`<tr><td class="mono">${esc(a.path)}</td><td><span class="pill ${status === "resolved" ? "resolved" : status === "ungraded" ? "" : "unresolved"}">${esc(status)}</span>${r.failure_type && r.failure_type !== "none" ? ` <span class="tag err">${esc(r.failure_type)}</span>` : ""}</td><td class="num">${tests}</td><td class="num">${fmt(r.requests)}</td><td class="num">${fmt(r.tool_calls)}</td><td class="num">${fmt(r.usage?.input)} / ${fmt(r.usage?.output)}</td><td class="num">${dur(r.wall_s)}</td></tr>`);
    tr.addEventListener("click", () => (location.hash = `#/trace/${encodeURIComponent(name)}/${encodeURIComponent(a.path)}`));
    t.querySelector("tbody").append(tr);
  }
  el.append(t);
  for (const [title, text] of [["Summary", d.summaryMd], ["Manifest", d.manifest]]) if (text) el.append(h(`<details class="panel mb" ${title === "Summary" ? "open" : ""}><summary>${title}</summary><pre class="md">${esc(text)}</pre></details>`));
  view.append(el);
}

async function attemptView(name, path) {
  view.innerHTML = `<div class="loading"><span class="spinner"></span>Loading attempt (events, patch, grade)…</div>`;
  const d = await api(`/api/traces/${encodeURIComponent(name)}/attempt?path=${encodeURIComponent(path)}`);
  view.innerHTML = "";
  const r = d.record ?? {};
  const g = d.grade;
  const testsOf = (k) => ({ ok: g?.tests_status?.[k]?.success ?? [], bad: g?.tests_status?.[k]?.failure ?? [] });
  const f2p = testsOf("FAIL_TO_PASS"), p2p = testsOf("PASS_TO_PASS");
  const el = h(`
    <div>
      <div class="crumbs"><a href="#/traces">Eval traces</a> / <a href="#/trace/${encodeURIComponent(name)}">${esc(name)}</a> / ${esc(path)}</div>
      <div class="page-head"><div><h1 class="mono" style="font-size:18px">${esc(r.instance_id ?? path)}</h1><p>${esc(r.snapshot?.model?.provider ?? "")}/${esc(r.snapshot?.model?.id ?? "")} · pi ${esc(r.snapshot?.engine?.version ?? "")}</p></div><span class="pill ${r.grade_status === "resolved" ? "resolved" : "unresolved"}">${esc(r.grade_status ?? "ungraded")}</span></div>
      <div class="stats">${[["Wall time", dur(r.wall_s)], ["Model requests", fmt(r.requests)], ["Tool calls", fmt(r.tool_calls)], ["Input tokens", fmt(r.usage?.input)], ["Output tokens", fmt(r.usage?.output)], ["Reasoning tokens", fmt(r.usage?.reasoning)]].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("")}</div>
      <div class="tabs" id="tabs">
        <button data-t="timeline" class="on">Timeline<span class="n">${d.events.length}</span></button>
        <button data-t="patch">Patch<span class="n">${d.patch.split("\n").filter((l) => /^[+-][^+-]/.test(l)).length} lines</span></button>
        <button data-t="tests">Tests<span class="n">${f2p.ok.length + p2p.ok.length}✓ ${f2p.bad.length + p2p.bad.length}✗</span></button>
        <button data-t="record">Record</button>
      </div>
      <div id="pane"></div>
    </div>`);
  const panes = {
    timeline: () => {
      const root = h(`<div class="timeline"></div>`);
      const tl = new Timeline(root);
      let i = 0;
      // render in slices so large traces stay responsive
      const step = () => { const end = Math.min(d.events.length, i + 150); for (; i < end; i++) tl.add({ kind: "event", event: d.events[i] }); if (i < d.events.length) requestAnimationFrame(step); };
      step();
      return root;
    },
    patch: () => {
      if (!d.patch.trim()) return emptyState("No patch", "This attempt produced no diff.");
      const lines = d.patch.split("\n").map((l) => {
        const c = l.startsWith("diff --git") ? "file" : l.startsWith("@@") ? "hunk" : l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : "";
        return `<div class="${c}">${esc(l) || " "}</div>`;
      });
      return h(`<div class="panel"><pre class="diff">${lines.join("")}</pre></div>`);
    },
    tests: () => {
      if (!g) return emptyState("Not graded", "No grade report for this attempt.");
      const block = (title, t) => `<div class="panel mb"><div style="padding:12px 14px;font-weight:600;display:flex;gap:10px;align-items:center">${title}<span class="tag ok">${t.ok.length} passed</span>${t.bad.length ? `<span class="tag err">${t.bad.length} failed</span>` : ""}</div><div class="test-list">${t.bad.map((x) => `<div><span class="s-bad">✗</span>${esc(x)}</div>`).join("")}${t.ok.map((x) => `<div><span class="s-ok">✓</span>${esc(x)}</div>`).join("")}</div></div>`;
      return h(`<div>${block("FAIL_TO_PASS", f2p)}${block("PASS_TO_PASS", p2p)}</div>`);
    },
    record: () => h(`<div class="panel panel-pad"><pre class="md" style="max-height:none">${esc(JSON.stringify(r, null, 2))}</pre></div>`),
  };
  const show = (k) => {
    el.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === k));
    const pane = $("#pane", el);
    pane.innerHTML = "";
    pane.append(panes[k]());
  };
  $("#tabs", el).addEventListener("click", (ev) => { const b = ev.target.closest("button"); if (b) show(b.dataset.t); });
  view.append(el);
  show("timeline");
}

// ───────────────────────── boot ─────────────────────────
(async () => {
  try {
    INFO = await api("/api/info");
    $("#repo-info").innerHTML = `<div class="row"><span>Branch</span><span>${esc(INFO.branch)}</span></div><div class="row"><span>Runner</span><span>${esc(INFO.runnerBuild)} · ${esc(INFO.node)}</span></div><div class="commit" title="${esc(INFO.commit)}">${esc(INFO.commit)}</div>`;
  } catch (e) {
    $("#repo-info").textContent = "Server unreachable";
  }
  route();
  refreshBadge();
  setInterval(refreshBadge, 5000);
})();
