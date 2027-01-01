import { receiptDraftSchema } from "@groceries/contracts";
import type { ReceiptDraft } from "@groceries/domain";
import {
  RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS,
  type ReceiptExtractionStrategy,
  type ReceiptExtractorIdentity,
} from "./receiptExtraction.js";

export type RemoteReceiptExtractionFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export const DEFAULT_REMOTE_RECEIPT_EXTRACTION_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface RemoteReceiptExtractionOptions {
  endpoint: string | URL;
  identity: ReceiptExtractorIdentity;
  bearerToken?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetcher?: RemoteReceiptExtractionFetcher;
}

export interface RemoteReceiptExtractionEnvironment {
  RECEIPT_INFERENCE_ENDPOINT?: string;
  RECEIPT_INFERENCE_TOKEN?: string;
  RECEIPT_INFERENCE_PROVIDER?: string;
  RECEIPT_INFERENCE_MODEL?: string;
  RECEIPT_INFERENCE_PARSER_VERSION?: string;
  RECEIPT_INFERENCE_TIMEOUT_MS?: string;
}

export type ResolvedRemoteReceiptExtractionOptions = Omit<RemoteReceiptExtractionOptions, "fetcher">;

function optionalPositiveInteger(value: string | undefined, name: string, maximum?: number): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  if (maximum !== undefined && parsed > maximum) {
    throw new Error(`${name} must not exceed ${maximum}`);
  }
  return parsed;
}

export function resolveRemoteReceiptExtractionOptions(
  env: Readonly<RemoteReceiptExtractionEnvironment>,
): ResolvedRemoteReceiptExtractionOptions | undefined {
  const configuredValues = [
    env.RECEIPT_INFERENCE_ENDPOINT,
    env.RECEIPT_INFERENCE_TOKEN,
    env.RECEIPT_INFERENCE_PROVIDER,
    env.RECEIPT_INFERENCE_MODEL,
    env.RECEIPT_INFERENCE_PARSER_VERSION,
    env.RECEIPT_INFERENCE_TIMEOUT_MS,
  ];
  if (!configuredValues.some((value) => value !== undefined && value.length > 0)) return undefined;

  const endpoint = env.RECEIPT_INFERENCE_ENDPOINT?.trim();
  const provider = env.RECEIPT_INFERENCE_PROVIDER?.trim();
  const parserVersion = env.RECEIPT_INFERENCE_PARSER_VERSION?.trim();
  const model = env.RECEIPT_INFERENCE_MODEL?.trim();
  const timeoutMs = optionalPositiveInteger(
    env.RECEIPT_INFERENCE_TIMEOUT_MS,
    "RECEIPT_INFERENCE_TIMEOUT_MS",
    RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS,
  );
  if (!endpoint || !provider || !parserVersion) {
    throw new Error("Receipt inference configuration is incomplete");
  }
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    throw new Error("RECEIPT_INFERENCE_ENDPOINT must be an absolute HTTP or HTTPS URL");
  }
  if (
    (endpointUrl.protocol !== "http:" && endpointUrl.protocol !== "https:")
    || endpointUrl.username.length > 0
    || endpointUrl.password.length > 0
  ) {
    throw new Error("RECEIPT_INFERENCE_ENDPOINT must be an absolute HTTP or HTTPS URL without embedded credentials");
  }

  return {
    endpoint,
    ...(env.RECEIPT_INFERENCE_TOKEN?.trim()
      ? { bearerToken: env.RECEIPT_INFERENCE_TOKEN.trim() }
      : {}),
    identity: {
      provider,
      parserVersion,
      ...(model ? { model } : {}),
    },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

async function readResponseJson(response: Response, maxResponseBytes: number): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declaredBytes = Number(contentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Remote receipt extraction response exceeded ${maxResponseBytes} bytes`);
    }
  }

  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxResponseBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Remote receipt extraction response exceeded ${maxResponseBytes} bytes`);
        }
        chunks.push(value.slice());
      }
    } finally {
      reader.releaseLock();
    }
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error) {
    throw Object.assign(new Error("Remote receipt extraction response was not valid JSON"), {
      cause: error,
    });
  }
}

export function createRemoteReceiptExtractionStrategy(
  options: RemoteReceiptExtractionOptions,
): ReceiptExtractionStrategy {
  const timeoutMs = positiveInteger(
    options.timeoutMs ?? DEFAULT_REMOTE_RECEIPT_EXTRACTION_TIMEOUT_MS,
    "timeoutMs",
  );
  const maxResponseBytes = positiveInteger(
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    "maxResponseBytes",
  );
  const fetcher = options.fetcher ?? globalThis.fetch;
  const identity = { ...options.identity };

  return {
    identity,
    async extractor(image, draftId): Promise<ReceiptDraft> {
      const headers = new Headers({
        Accept: "application/json",
        "Content-Type": "application/octet-stream",
        "X-Grocehouse-Receipt-Draft-Id": draftId,
      });
      if (options.bearerToken) {
        headers.set("Authorization", `Bearer ${options.bearerToken}`);
      }

      let response: Response;
      try {
        response = await fetcher(options.endpoint, {
          method: "POST",
          headers,
          body: new Uint8Array(image),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw Object.assign(new Error("Remote receipt extraction request failed"), { cause: error });
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Remote receipt extraction failed with HTTP ${response.status}`);
      }

      const payload = await readResponseJson(response, maxResponseBytes);
      const parsed = receiptDraftSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error("Remote receipt extraction response did not match the receipt draft schema");
      }

      const draft = parsed.data as ReceiptDraft;
      if (draft.id !== draftId) {
        throw new Error("Remote receipt extraction returned a different draft ID");
      }
      if (
        draft.parser.provider !== identity.provider
        || (identity.parserVersion !== undefined && draft.parser.version !== identity.parserVersion)
      ) {
        throw new Error("Remote receipt extraction returned an inconsistent parser identity");
      }
      return draft;
    },
  };
}
