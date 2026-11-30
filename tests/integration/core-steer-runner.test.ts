import { describe, expect, it, vi } from "vitest";
import type { SequencedEvent } from "../../packages/engine-protocol/src/index.js";
import { barrier, launchRunner, messages, task, userTexts } from "../helpers/runner-harness.js";

// T24-3：插话经协议（steer 消息）进入真实 runner 子进程；三分类见 engine.md「插话」与 steer-state-machine.md 3.3（2026-11-29 修订）
const T = 60_000;
const TERMINAL = new Set(["run.settled", "run.failed", "run.cancelled"]);
const allow = async () => ({ decision: "allow" as const });
const undelivered = (events: SequencedEvent[]) => events.filter((e) => e.type === "steer.undelivered") as Extract<SequencedEvent, { type: "steer.undelivered" }>[];
/** 未送达报告都在唯一终止事件之前 */
function beforeTerminal(events: SequencedEvent[]) {
  const end = events.findIndex((e) => TERMINAL.has(e.type));
  expect(end).toBe(events.length - 1);
  for (const e of undelivered(events)) expect(events.indexOf(e)).toBeLessThan(end);
}
const tool = { kind: "toolCall" as const, name: "bash", args: { command: "true" }, id: "c1" };
const inAny = (reqs: unknown[], t: string) => reqs.some((r) => userTexts(r).includes(t));
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => (open = r)); return { p, open }; };

describe.sequential("插话经协议进入 runner", () => {
  it("工具执行中连发 3 条：下一个请求里是 3 条独立用户消息，紧跟工具结果，顺序与发送顺序一致、不拼接；已送达不报告", async () => {
    const { s, client, events, errors } = await launchRunner([tool, { kind: "text", chunks: ["done"] }]);
    client.onIntercept(async () => {
      for (const t of ["S1", "S2", "S3"]) client.steer(t); // 拦截等待属于工具执行阶段；决定在插话之后才发出
      return allow();
    });
    await client.start(task());
    expect(await client.waitForEnd()).toMatchObject({ type: "run.settled" });
    expect(s.requests).toHaveLength(2);
    expect(userTexts(s.requests[0])).toEqual(["go"]);
    expect(userTexts(s.requests[1])).toEqual(["go", "S1", "S2", "S3"]);
    const m = messages(s.requests[1]);
    const toolAt = m.findIndex((x) => x.role === "tool" && x.tool_call_id === "c1");
    expect(m.slice(toolAt + 1).map((x) => x.role)).toEqual(["user", "user", "user"]);
    expect(undelivered(events)).toEqual([]);
    expect(errors).toEqual([]);
  }, T);

  it("运行前（idle）插话：not_running，不进入之后任务的任何请求", async () => {
    const { s, client, errors } = await launchRunner([{ kind: "text", chunks: ["ok"] }]);
    client.steer("EARLY");
    await vi.waitFor(() => expect(errors).toMatchObject([{ code: "not_running", requestId: expect.any(String) }]), { timeout: 8000, interval: 10 });
    await client.start(task());
    expect(await client.waitForEnd()).toMatchObject({ type: "run.settled" });
    expect(inAny(s.requests, "EARLY")).toBe(false);
  }, T);

  it("A1：第 2 轮请求进行中插话，随后该请求得到不可重试的 400 → run.failed 之前收到 steer.undelivered{queued}，插话不在任何请求中", async () => {
    const g = gate();
    const { s, client, events, errors } = await launchRunner([tool, { kind: "error", status: 400, gate: g.p }]);
    client.onIntercept(allow);
    await client.start(task());
    await vi.waitFor(() => expect(s.requests).toHaveLength(2), { timeout: 8000, interval: 10 });
    client.steer("LATE");
    await barrier(client, errors); // runner 已把 LATE 交给 core，第 2 个请求还挂着
    g.open(); // 400 让 core 硬退出、不再取队列（V2）
    expect(await client.waitForEnd()).toMatchObject({ type: "run.failed" });
    expect(undelivered(events)).toMatchObject([{ texts: ["LATE"], reason: "queued" }]);
    beforeTerminal(events);
    expect(s.requests).toHaveLength(2);
    expect(inAny(s.requests, "LATE")).toBe(false);
  }, T);

  it("A2：最后一轮文本回复期间插话 → core 多跑一轮，第 3 个请求里恰好有它一次，没有未送达报告", async () => {
    const g = gate();
    const { s, client, events, errors } = await launchRunner([tool, { kind: "text", chunks: ["a", "b", "c"], gate: g.p }, { kind: "text", chunks: ["after"] }]);
    client.onIntercept(allow);
    let sent = false;
    client.onEvent((e) => {
      events.push(e);
      // 第 2 轮第一个文本块：最后一块要等 gate，插话落在这次流式回复期间
      if (e.type === "text.delta" && !sent) {
        sent = true;
        client.steer("MID");
        void barrier(client, errors).then(g.open);
      }
    });
    await client.start(task());
    expect(await client.waitForEnd()).toMatchObject({ type: "run.settled" });
    expect(s.requests).toHaveLength(3);
    expect(userTexts(s.requests[1])).toEqual(["go"]);
    expect(userTexts(s.requests[2]).filter((t) => t === "MID")).toHaveLength(1);
    expect(undelivered(events)).toEqual([]);
  }, T);

  it("A3：第 2 轮挂起时插话后取消 → run.cancelled 之前先 queued 后 no_response；两者无交集，并集为全部未送达插话", async () => {
    const { s, client, events } = await launchRunner([tool, { kind: "hang" }]);
    client.onIntercept(async () => {
      client.steer("S1"); // 进入第 2 个请求，但该请求被取消、没有回应
      return allow();
    });
    await client.start(task());
    await vi.waitFor(() => expect(s.requests).toHaveLength(2), { timeout: 8000, interval: 10 });
    client.steer("S2"); // 同一连接按序处理：插话先于取消入账
    client.cancel();
    expect(await client.waitForEnd()).toMatchObject({ type: "run.cancelled" });
    const u = undelivered(events);
    expect(u.map((e) => e.reason)).toEqual(["queued", "no_response"]);
    const [queued, noResponse] = u.map((e) => e.texts);
    expect(queued!.filter((t) => noResponse!.includes(t))).toEqual([]);
    expect([...queued!, ...noResponse!].sort()).toEqual(["S1", "S2"]);
    expect(queued).toEqual(["S2"]);
    beforeTerminal(events);
    expect(userTexts(s.requests[1])).toEqual(["go", "S1"]);
    expect(inAny(s.requests, "S2")).toBe(false);
  }, T);
});
