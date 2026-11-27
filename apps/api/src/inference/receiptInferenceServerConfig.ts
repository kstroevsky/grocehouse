interface ReceiptInferenceServerBaseConfig {
  host: string;
  port: number;
  bearerToken: string;
}

export interface VllmReceiptInferenceServerConfig extends ReceiptInferenceServerBaseConfig {
  backend: "vllm";
  provider: string;
  parserVersion: string;
  model: string;
  vllmEndpoint: string;
  vllmApiKey?: string;
  vllmTimeoutMs?: number;
}

export interface VisionMacosReceiptInferenceServerConfig extends ReceiptInferenceServerBaseConfig {
  backend: "vision-macos";
}

export type ReceiptInferenceServerConfig =
  | VllmReceiptInferenceServerConfig
  | VisionMacosReceiptInferenceServerConfig;

function requiredEnv(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optionalPositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

export function resolveReceiptInferenceServerConfig(
  env: Readonly<Record<string, string | undefined>>,
): ReceiptInferenceServerConfig {
  const port = optionalPositiveInteger(env.RECEIPT_INFERENCE_PORT, "RECEIPT_INFERENCE_PORT") ?? 4314;
  const common = {
    host: env.RECEIPT_INFERENCE_HOST?.trim() || "127.0.0.1",
    port,
    bearerToken: requiredEnv(env, "RECEIPT_INFERENCE_TOKEN"),
  };
  const backend = env.RECEIPT_INFERENCE_BACKEND?.trim() || "vllm";
  if (backend === "vision-macos") {
    return {
      ...common,
      backend,
    };
  }
  if (backend !== "vllm") {
    throw new Error("RECEIPT_INFERENCE_BACKEND must be vllm or vision-macos");
  }

  return {
    ...common,
    backend,
    provider: requiredEnv(env, "RECEIPT_INFERENCE_PROVIDER"),
    parserVersion: requiredEnv(env, "RECEIPT_INFERENCE_PARSER_VERSION"),
    model: requiredEnv(env, "VLLM_MODEL"),
    vllmEndpoint: requiredEnv(env, "VLLM_CHAT_COMPLETIONS_ENDPOINT"),
    vllmApiKey: env.VLLM_API_KEY?.trim() || undefined,
    vllmTimeoutMs: optionalPositiveInteger(env.VLLM_REQUEST_TIMEOUT_MS, "VLLM_REQUEST_TIMEOUT_MS"),
  };
}
