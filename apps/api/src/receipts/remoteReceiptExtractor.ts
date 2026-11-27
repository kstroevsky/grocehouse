import { receiptDraftSchema } from "@groceries/contracts";
import type { ReceiptDraft } from "@groceries/domain";
import type {
  ReceiptExtractionStrategy,
  ReceiptExtractorIdentity,
} from "./receiptExtraction.js";

export type RemoteReceiptExtractionFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface RemoteReceiptExtractionOptions {
  endpoint: string | URL;
  identity: ReceiptExtractorIdentity;
  bearerToken?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetcher?: RemoteReceiptExtractionFetcher;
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
      throw new Error(`Remote receipt extraction response exceeded ${maxResponseBytes} bytes`);
    }
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxResponseBytes) {
    throw new Error(`Remote receipt extraction response exceeded ${maxResponseBytes} bytes`);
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
  const timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, "timeoutMs");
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
