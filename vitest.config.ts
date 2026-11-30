import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // 终端输出不变，另存一份 JSON 供偶发失败事后定位；文件名带时间戳，连跑不互相覆盖
    reporters: ["default", "json"],
    outputFile: { json: `test-results/vitest-${new Date().toISOString().replace(/[:.]/g, "-")}.json` },
  },
});
