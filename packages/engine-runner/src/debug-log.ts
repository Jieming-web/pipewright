import { appendFileSync } from "node:fs";

// 排查用调试日志（T24-5b）：设 FP_RUNNER_DEBUG_LOG=<路径> 时每个事件追加一行"毫秒时间戳 pid 事件"，未设时什么都不做。
// 时间戳 = performance.timeOrigin + performance.now()：进程内单调，跨进程与测试里同样算出的时间可比
const path = process.env.FP_RUNNER_DEBUG_LOG;
export const debugLog = (event: string): void => {
  if (!path) return;
  try {
    appendFileSync(path, `${(performance.timeOrigin + performance.now()).toFixed(3)} ${process.pid} ${event}\n`);
  } catch {} // 调试日志写不进去不影响运行
};
