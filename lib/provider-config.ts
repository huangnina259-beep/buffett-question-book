/** Server-only configuration contract; do not import this file in a client component. */
export type ProviderConfig = {
  name: string;
  baseURL: string;
  protocol: "chat-completions" | "responses";
  apiKey: string;
  model: string;
  dailyRequestLimit: number;
};

export function readProviderConfig(values: Record<string, string | undefined>): ProviderConfig | null {
  if (values.GENERATION_ENABLED !== "true") return null;
  const name = values.MODEL_PROVIDER_NAME?.trim();
  const base = values.MODEL_BASE_URL?.trim();
  const apiKey = values.MODEL_API_KEY?.trim();
  const model = values.MODEL_NAME?.trim();
  const protocol = values.MODEL_PROTOCOL;
  const limit = Number(values.MODEL_DAILY_REQUEST_LIMIT);
  if (!name || !base || !apiKey || !model) throw new Error("Live generation is not fully configured.");
  if (protocol !== "chat-completions" && protocol !== "responses") throw new Error("Unsupported provider protocol.");
  const url = new URL(base);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || /\/(console|login)(\/|$)/i.test(url.pathname)) {
    throw new Error("Use the provider's documented HTTPS inference base URL.");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Set an explicit daily generation request limit.");
  return { name, baseURL: url.href.replace(/\/$/, ""), protocol, apiKey, model, dailyRequestLimit: limit };
}

export type ModelStage = "planner" | "writer" | "reviewer" | "editor";
export type StageProfile = {
  model: string;
  timeoutMs: number;
  maxTokens: number;
  inputMicroCnyPerToken: number;
  outputMicroCnyPerToken: number;
  reservationBasis: "historical_displayed_rate" | "configured_conservative_cap";
  jsonObject?: boolean;
  enableThinking?: boolean;
  reasoningEffort?: "low" | "medium" | "xhigh";
};
const VERIFIED_CHAT_MODELS = new Set(["MiniMax-M3-W8A8", "Qwen3.6-35B-A3B", "Qwen3.8-Flash-Next-W8A8", "DeepSeek-V4-Flash", "DeepSeek-V4-Flash-0731"]);
const HISTORICAL_PRICES = new Set(["MiniMax-M3-W8A8", "Qwen3.6-35B-A3B", "Qwen3.8-Flash-Next-W8A8", "DeepSeek-V4-Flash-0731"]);
const STAGE_DEFAULTS = { planner: [45_000, 4096], writer: [120_000, 8192], reviewer: [45_000, 4096], editor: [120_000, 8192] } as const;

/** Prices here reserve an application allowance; they are never a settled bill. */
export function readStageProfile(values: Record<string, string | undefined>, stage: ModelStage, fallbackModel: string): StageProfile {
  const prefix = `MODEL_${stage.toUpperCase()}_`;
  const model = values[`${prefix}NAME`]?.trim() || fallbackModel;
  if (!VERIFIED_CHAT_MODELS.has(model)) throw new Error("The configured stage model has not been checked in the provider catalog.");
  const integer = (suffix: string, fallback: number, maximum: number) => {
    const value = values[prefix + suffix] === undefined ? fallback : Number(values[prefix + suffix]);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error("Invalid model stage limit.");
    return value;
  };
  const optionalBoolean = (suffix: string) => {
    const value = values[prefix + suffix];
    if (value === undefined) return undefined;
    if (value !== "true" && value !== "false") throw new Error("Invalid model stage option.");
    return value === "true";
  };
  const input = values[prefix + "INPUT_CNY_PER_MILLION"];
  const output = values[prefix + "OUTPUT_CNY_PER_MILLION"];
  if ((input === undefined) !== (output === undefined) || (input === undefined && !HISTORICAL_PRICES.has(model))) {
    throw new Error("Set both conservative stage reservation rates for this model.");
  }
  const inputRate = input === undefined ? 2 : Number(input);
  const outputRate = output === undefined ? 4 : Number(output);
  if (![inputRate, outputRate].every(rate => Number.isFinite(rate) && rate > 0 && rate <= 100_000)) throw new Error("Invalid stage reservation rate.");
  const effort = values[prefix + "REASONING_EFFORT"];
  if (effort !== undefined && !["low", "medium", "xhigh"].includes(effort)) throw new Error("Invalid stage reasoning option.");
  return { model, timeoutMs: integer("TIMEOUT_MS", STAGE_DEFAULTS[stage][0], 120_000), maxTokens: integer("MAX_TOKENS", STAGE_DEFAULTS[stage][1], 8192),
    inputMicroCnyPerToken: inputRate, outputMicroCnyPerToken: outputRate,
    reservationBasis: input === undefined ? "historical_displayed_rate" : "configured_conservative_cap",
    ...(values[prefix + "JSON_OBJECT"] === undefined ? {} : { jsonObject: optionalBoolean("JSON_OBJECT") }),
    ...(values[prefix + "ENABLE_THINKING"] === undefined ? {} : { enableThinking: optionalBoolean("ENABLE_THINKING") }),
    ...(effort === undefined ? {} : { reasoningEffort: effort as StageProfile["reasoningEffort"] }) };
}
