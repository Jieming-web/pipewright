import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";

type Entry = Partial<Model<Api>> & { id: string };
type Provider = Partial<Pick<Model<Api>, "api" | "baseUrl" | "compat">> & { apiKey?: string; models?: Entry[] };

/**
 * 读 pi 格式的 models.json（与此前 pi 会话读的是同一份文件），缺省值与 pi 1.5.1 的 modelFromJson 相同。
 * 密钥只走 "$ENV" 引用或字面值。samplingParams 不读：采样参数由模型代理补，两组口径一致（T28 注明）。
 * shortcut: 不读 pi 的 "!command" 密钥、headers、thinkingLevelMap、inputLimits、promptCache，现有配置都没用到，需要时再加。
 */
export function loadModel(modelsPath: string, provider: string, id: string): { model: Model<Api>; apiKey: string } {
  const p = (JSON.parse(readFileSync(modelsPath, "utf8")) as { providers?: Record<string, Provider> }).providers?.[provider];
  const m = p?.models?.find((x) => x.id === id);
  if (!p || !m) throw new Error(`model not found: ${provider}/${id}`);
  let apiKey = p.apiKey ?? "";
  if (apiKey.startsWith("$")) {
    const name = apiKey.slice(1);
    const v = process.env[name];
    if (v === undefined) throw new Error(`missing environment variable ${name} for provider ${provider}`);
    apiKey = v;
  }
  const api = m.api ?? p.api;
  const baseUrl = m.baseUrl ?? p.baseUrl;
  if (!api || !baseUrl) throw new Error(`invalid models config ${modelsPath}: ${provider}/${id} needs "api" and "baseUrl"`);
  const model: Model<Api> = {
    id, name: m.name ?? id, api, provider, baseUrl,
    reasoning: m.reasoning ?? false,
    input: m.input ?? ["text"],
    cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow ?? 128000,
    maxTokens: m.maxTokens ?? 16384,
    compat: { ...p.compat, ...m.compat } as Model<Api>["compat"],
  };
  return { model, apiKey };
}
