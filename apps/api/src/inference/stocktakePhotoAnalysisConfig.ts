export interface StocktakePhotoAnalysisConfig {
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}

function optionalPositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function resolveStocktakePhotoAnalysisConfig(
  env: Readonly<Record<string, string | undefined>>,
): StocktakePhotoAnalysisConfig | undefined {
  const endpoint = env.STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT?.trim();
  const model = env.STOCKTAKE_VLLM_MODEL?.trim();
  const apiKey = env.STOCKTAKE_VLLM_API_KEY?.trim() || undefined;
  const timeoutMs = optionalPositiveInteger(
    env.STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS,
    "STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS",
  );
  const configured = Boolean(endpoint || model || apiKey || timeoutMs !== undefined);
  if (!configured) return undefined;
  if (!endpoint) throw new Error("STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT is required");
  if (!model) throw new Error("STOCKTAKE_VLLM_MODEL is required");

  return { endpoint, model, apiKey, timeoutMs };
}
