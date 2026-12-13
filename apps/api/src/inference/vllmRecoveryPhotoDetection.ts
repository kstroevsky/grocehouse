import { createHash } from "node:crypto";
import { receiptRecoveryCandidateRequestSchema } from "@groceries/contracts";
import { z } from "zod";
import type {
  RecoveryPhotoDetectionCandidate,
  RecoveryPhotoDetector,
  RecoveryPhotoDetectorIdentity,
} from "../receipts/receiptRecovery.js";

export type VllmRecoveryPhotoDetectionFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface VllmRecoveryPhotoDetectionOptions {
  endpoint: string | URL;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  maxTokens?: number;
  maxResponseBytes?: number;
  fetcher?: VllmRecoveryPhotoDetectionFetcher;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const RECOVERY_PHOTO_DETECTION_RETRY_GRACE_MS = 30_000;
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const modelCandidateBaseSchema = receiptRecoveryCandidateRequestSchema.omit({
  candidateId: true,
  provider: true,
  providerVersion: true,
  productId: true,
});
const modelCandidateSchema = z.union([
  modelCandidateBaseSchema.extend({
    label: modelCandidateBaseSchema.shape.label.unwrap(),
  }),
  modelCandidateBaseSchema.extend({
    barcode: modelCandidateBaseSchema.shape.barcode.unwrap(),
  }),
]);
const modelDetectionSchema = z.object({
  candidates: z.array(modelCandidateSchema).max(50),
});
const modelDetectionJsonSchema = z.toJSONSchema(modelDetectionSchema);

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

async function withRequestTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new Error(`vLLM recovery photo detection timed out after ${timeoutMs} ms`);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function readJsonResponse(response: Response, maxResponseBytes: number): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declaredBytes = Number(contentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
      throw new Error(`vLLM recovery response exceeded ${maxResponseBytes} bytes`);
    }
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxResponseBytes) {
    throw new Error(`vLLM recovery response exceeded ${maxResponseBytes} bytes`);
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error) {
    throw Object.assign(new Error("vLLM recovery response was not valid JSON"), { cause: error });
  }
}

function chatCompletionContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    throw new Error("vLLM recovery response did not contain a chat completion");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("vLLM recovery response did not contain a chat completion");
  }
  const message = (choices[0] as { message?: unknown } | undefined)?.message;
  if (!message || typeof message !== "object") {
    throw new Error("vLLM recovery response did not contain a chat completion message");
  }
  const content = (message as { content?: unknown }).content;
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("vLLM recovery response did not contain structured detection content");
  }
  return content;
}

function recoveryPhotoMediaType(contentType: string): "image/jpeg" | "image/png" {
  const normalized = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (normalized === "image/jpeg" || normalized === "image/png") return normalized;
  throw new Error("vLLM recovery photo detection requires a PNG or JPEG image");
}

function inferencePrompt(): string {
  return [
    "Analyze this single grouped grocery-package photo for receipt recovery.",
    "Return one candidate for each distinct visible package only when a readable product label or barcode provides reliable evidence.",
    "Do not infer hidden text, barcode digits, brand, package quantity, or variant details that are not visibly readable.",
    "Use label for the most specific readable product or variant text and brand only when the brand is readable.",
    "Include barcode only when every digit is legible.",
    "Include packQuantity only when both quantity and unit are explicitly visible on the package.",
    "When possible, sourceRegion must bound the visible package evidence using normalized [0, 1] top-left coordinates on page 0.",
    "Confidence must describe confidence in the returned visible evidence.",
    "Return an empty candidates array when no reliable package evidence is visible.",
  ].join(" ");
}

function normalizeCandidates(payload: unknown): RecoveryPhotoDetectionCandidate[] {
  const parsed = modelDetectionSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("vLLM structured recovery content did not match the recovery detection schema");
  }

  return parsed.data.candidates
    .filter((candidate) => Boolean(candidate.label || candidate.barcode))
    .map((candidate) => {
      const { sourceRegion: region, ...candidateWithoutRegion } = candidate;
      const validRegion = region
        && region.page === 0
        && region.x + region.width <= 1
        && region.y + region.height <= 1
        ? region
        : undefined;
      return validRegion
        ? { ...candidateWithoutRegion, sourceRegion: validRegion }
        : candidateWithoutRegion;
    });
}

export function createVllmRecoveryPhotoDetectorIdentity(
  model: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): RecoveryPhotoDetectorIdentity {
  const normalizedModel = model.trim();
  if (!normalizedModel) throw new Error("model must not be empty");
  const retryAfterMs = positiveInteger(timeoutMs, "timeoutMs") + RECOVERY_PHOTO_DETECTION_RETRY_GRACE_MS;
  const readableVersion = `1:${normalizedModel}`;
  return {
    provider: "vllm-recovery-photo",
    providerVersion: readableVersion.length <= 100
      ? readableVersion
      : `1:sha256:${createHash("sha256").update(normalizedModel).digest("hex").slice(0, 32)}`,
    retryAfterMs,
  };
}

export function createVllmRecoveryPhotoDetector(
  options: VllmRecoveryPhotoDetectionOptions,
): RecoveryPhotoDetector {
  const timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxTokens = positiveInteger(options.maxTokens ?? DEFAULT_MAX_TOKENS, "maxTokens");
  const maxResponseBytes = positiveInteger(
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    "maxResponseBytes",
  );
  const fetcher = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));

  return async (image, context): Promise<RecoveryPhotoDetectionCandidate[]> => {
    if (image.length === 0) throw new Error("Recovery photo detection requires a non-empty image");
    const mediaType = recoveryPhotoMediaType(context.contentType);

    return withRequestTimeout(timeoutMs, async (signal) => {
      const headers = new Headers({
        Accept: "application/json",
        "Content-Type": "application/json",
      });
      if (options.apiKey) headers.set("Authorization", `Bearer ${options.apiKey}`);

      let response: Response;
      try {
        response = await fetcher(options.endpoint, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            model: options.model,
            temperature: 0,
            max_tokens: maxTokens,
            messages: [{
              role: "user",
              content: [{ type: "text", text: inferencePrompt() }, {
                type: "image_url",
                image_url: { url: `data:${mediaType};base64,${image.toString("base64")}` },
              }],
            }],
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "grocehouse_receipt_recovery_photo_detection",
                strict: true,
                schema: modelDetectionJsonSchema,
              },
            },
          }),
        });
      } catch (error) {
        if (signal.aborted && signal.reason instanceof Error) throw signal.reason;
        throw Object.assign(new Error("vLLM recovery photo detection request failed"), { cause: error });
      }

      if (!response.ok) {
        throw new Error(`vLLM recovery photo detection failed with HTTP ${response.status}`);
      }

      const completion = await readJsonResponse(response, maxResponseBytes);
      let modelDetection: unknown;
      try {
        modelDetection = JSON.parse(chatCompletionContent(completion)) as unknown;
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw Object.assign(
            new Error("vLLM structured recovery content was not valid JSON"),
            { cause: error },
          );
        }
        throw error;
      }
      return normalizeCandidates(modelDetection);
    });
  };
}
