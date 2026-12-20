import { receiptDraftSchema, receiptLineCandidateSchema } from "@groceries/contracts";
import type { ReceiptDraft } from "@groceries/domain";
import { Agent } from "undici";
import { z } from "zod";
import type { ReceiptExtractor, ReceiptExtractorIdentity } from "../receipts/receiptExtraction.js";

export type VllmReceiptInferenceFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface VllmReceiptInferenceOptions {
  endpoint: string | URL;
  model: string;
  identity: ReceiptExtractorIdentity & { parserVersion: string };
  apiKey?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetcher?: VllmReceiptInferenceFetcher;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const modelReceiptLineSchema = receiptLineCandidateSchema.omit({
  sourceRegion: true,
  id: true,
  sequence: true,
  productId: true,
  productResolution: true,
  confirmationState: true,
});
const modelReceiptDraftSchema = receiptDraftSchema.omit({
  id: true,
  parser: true,
  reviewRevision: true,
  productMatchRevision: true,
  productMatchesReviewedRevision: true,
  duplicateReview: true,
}).extend({
  lines: z.array(modelReceiptLineSchema).min(1),
});
const receiptDraftJsonSchema = z.toJSONSchema(modelReceiptDraftSchema);

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function receiptImageMediaType(image: Buffer): string {
  if (
    image.length >= 8
    && image[0] === 0x89
    && image.subarray(1, 4).toString("ascii") === "PNG"
  ) {
    return "image/png";
  }
  if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    image.length >= 12
    && image.subarray(0, 4).toString("ascii") === "RIFF"
    && image.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (image.length >= 12 && image.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = image.subarray(8, 12).toString("ascii");
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) {
      return "image/heic";
    }
    if (brand === "avif") return "image/avif";
  }
  throw new Error("Unsupported receipt image format for vLLM inference");
}

async function readJsonResponse(response: Response, maxResponseBytes: number): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declaredBytes = Number(contentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
      throw new Error(`vLLM response exceeded ${maxResponseBytes} bytes`);
    }
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxResponseBytes) {
    throw new Error(`vLLM response exceeded ${maxResponseBytes} bytes`);
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error) {
    throw Object.assign(new Error("vLLM response was not valid JSON"), { cause: error });
  }
}

function chatCompletionContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    throw new Error("vLLM response did not contain a chat completion");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("vLLM response did not contain a chat completion");
  }
  const message = (choices[0] as { message?: unknown } | undefined)?.message;
  if (!message || typeof message !== "object") {
    throw new Error("vLLM response did not contain a chat completion message");
  }
  const content = (message as { content?: unknown }).content;
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("vLLM response did not contain structured receipt content");
  }
  return content;
}

function normalizeModelDraft(
  payload: unknown,
  draftId: string,
  identity: ReceiptExtractorIdentity & { parserVersion: string },
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const modelDraft = payload as Record<string, unknown>;
  const lines = Array.isArray(modelDraft.lines)
    ? modelDraft.lines.map((line, index) => {
      if (!line || typeof line !== "object" || Array.isArray(line)) return line;
      const {
        productId: _productId,
        productResolution: _productResolution,
        confirmationState: _confirmationState,
        ...modelLine
      } = line as Record<string, unknown>;
      return {
        ...modelLine,
        id: `line-${index + 1}`,
        sequence: index + 1,
      };
    })
    : modelDraft.lines;
  const {
    reviewRevision: _reviewRevision,
    productMatchRevision: _productMatchRevision,
    productMatchesReviewedRevision: _productMatchesReviewedRevision,
    duplicateReview: _duplicateReview,
    ...draft
  } = modelDraft;
  return {
    ...draft,
    id: draftId,
    parser: {
      provider: identity.provider,
      version: identity.parserVersion,
    },
    lines,
  };
}

function inferencePrompt(): string {
  return [
    "Extract the grocery receipt into the supplied JSON schema using only evidence visible in the image.",
    "Preserve readable receipt line text. Represent discounts and deposits as their own lines with the appropriate role.",
    "Use EUR amounts in integer minor units. Set printedTotal to null when the printed total is unreadable.",
    "Use confidence values to reflect uncertainty.",
  ].join(" ");
}

export function createVllmReceiptExtractor(options: VllmReceiptInferenceOptions): ReceiptExtractor {
  const timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxResponseBytes = positiveInteger(
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    "maxResponseBytes",
  );
  const dispatcher = options.fetcher
    ? undefined
    : new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  const fetcher = options.fetcher ?? ((input, init) => globalThis.fetch(input, {
    ...init,
    dispatcher,
  } as RequestInit));
  const identity = { ...options.identity };

  return async (image, draftId): Promise<ReceiptDraft> => {
    const mediaType = receiptImageMediaType(image);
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
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: options.model,
          temperature: 0,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: inferencePrompt() },
              {
                type: "image_url",
                image_url: { url: `data:${mediaType};base64,${image.toString("base64")}` },
              },
            ],
          }],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "grocehouse_receipt_draft",
              strict: true,
              schema: receiptDraftJsonSchema,
            },
          },
        }),
      });
    } catch (error) {
      throw Object.assign(new Error("vLLM receipt inference request failed"), { cause: error });
    }

    if (!response.ok) {
      throw new Error(`vLLM receipt inference failed with HTTP ${response.status}`);
    }

    const completion = await readJsonResponse(response, maxResponseBytes);
    let modelDraft: unknown;
    try {
      modelDraft = JSON.parse(chatCompletionContent(completion)) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw Object.assign(new Error("vLLM structured receipt content was not valid JSON"), { cause: error });
      }
      throw error;
    }
    const parsed = receiptDraftSchema.safeParse(normalizeModelDraft(modelDraft, draftId, identity));
    if (!parsed.success) {
      throw new Error("vLLM structured receipt content did not match the receipt draft schema");
    }
    return parsed.data as ReceiptDraft;
  };
}
