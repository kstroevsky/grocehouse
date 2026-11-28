import { timingSafeEqual } from "node:crypto";
import { receiptDraftSchema } from "@groceries/contracts";
import Fastify from "fastify";
import type { ReceiptExtractor, ReceiptExtractorIdentity } from "../receipts/receiptExtraction.js";

export interface ReceiptInferenceGatewayOptions {
  bearerToken: string;
  identity: ReceiptExtractorIdentity & { parserVersion: string };
  extractor: ReceiptExtractor;
  logger?: boolean;
  maxUploadBytes?: number;
}

const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function validToken(authorization: string | undefined, expectedToken: string): boolean {
  if (!authorization?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(authorization.slice("Bearer ".length));
  const expected = Buffer.from(expectedToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function draftIdHeader(value: string | string[] | undefined): string | null {
  if (typeof value !== "string") return null;
  const draftId = value.trim();
  return draftId.length > 0 && draftId.length <= 200 ? draftId : null;
}

export function createReceiptInferenceGateway(options: ReceiptInferenceGatewayOptions) {
  if (!options.bearerToken) throw new Error("Receipt inference gateway bearer token is required");
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (!Number.isInteger(maxUploadBytes) || maxUploadBytes <= 0) {
    throw new Error("maxUploadBytes must be a positive integer");
  }

  const app = Fastify({ logger: options.logger ?? false, bodyLimit: maxUploadBytes });
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: maxUploadBytes },
    (_request, body, done) => done(null, body),
  );

  app.get("/health", async () => ({ status: "ok" }));
  app.post("/receipts/extract", async (request, reply) => {
    if (!validToken(request.headers.authorization, options.bearerToken)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const draftId = draftIdHeader(request.headers["x-grocehouse-receipt-draft-id"]);
    if (!draftId) {
      return reply.code(400).send({ error: "X-Grocehouse-Receipt-Draft-Id is required" });
    }
    if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
      return reply.code(400).send({ error: "Receipt image bytes are required" });
    }

    try {
      const extracted = await options.extractor(request.body, draftId);
      const parsed = receiptDraftSchema.safeParse(extracted);
      if (!parsed.success) throw new Error("Receipt extractor returned an invalid receipt draft");
      if (
        parsed.data.id !== draftId
        || parsed.data.parser.provider !== options.identity.provider
        || parsed.data.parser.version !== options.identity.parserVersion
      ) {
        throw new Error("Receipt extractor returned inconsistent receipt identity");
      }
      reply.header("Cache-Control", "no-store");
      return reply.send(parsed.data);
    } catch (error) {
      request.log.error({ err: error }, "Receipt inference failed");
      return reply.code(502).send({ error: "Receipt inference failed" });
    }
  });

  return app;
}
