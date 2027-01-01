import {
  androidReceiptObservationSubmissionSchema,
  createFixtureDraftRequestSchema,
  createManualReceiptDraftRequestSchema,
  type CreateManualReceiptDraftRequest,
  type CreateFixtureDraftRequest,
} from "@groceries/contracts";
import type { ReceiptDraft } from "@groceries/domain";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AccessContext } from "../../household/accessContext.js";
import type { ReceiptIntakeService } from "../../receipts/receiptExtraction.js";
import { hasReceiptImageEnd, validateReceiptImageUpload } from "./receiptImageUpload.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type FixtureDraftCreator = (
  access: AccessContext,
  body: CreateFixtureDraftRequest,
) => Promise<ReceiptDraft>;

export function registerManualReceiptDraftRoute(
  app: FastifyInstance,
  dependencies: {
    accessFor(request: FastifyRequest): AccessContext;
    apiError: ApiError;
    createManualDraft(access: AccessContext, body: CreateManualReceiptDraftRequest): Promise<Record<string, unknown>>;
    readIntake: ReceiptIntakeService["readIntake"];
    recoverFailedIntake(access: AccessContext, intakeId: string, body: CreateManualReceiptDraftRequest): Promise<Record<string, unknown>>;
  },
): void {
  app.get<{ Params: { intakeId: string } }>("/receipt-intakes/:intakeId", async (request) => {
    const access = dependencies.accessFor(request);
    const intakeId = request.params.intakeId.trim();
    if (!intakeId) throw dependencies.apiError(400, "Receipt intake ID is required");
    return { intake: await dependencies.readIntake(access.householdId, intakeId) };
  });

  app.post("/receipt-drafts/manual", async (request) => {
    const access = dependencies.accessFor(request);
    const parsed = createManualReceiptDraftRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw dependencies.apiError(400, parsed.error.issues[0]?.message ?? "Invalid manual purchase");
    }
    return dependencies.createManualDraft(access, parsed.data);
  });
  app.post<{ Params: { intakeId: string } }>("/receipt-intakes/:intakeId/manual-recovery", async (request) => {
    const access = dependencies.accessFor(request);
    const intakeId = request.params.intakeId.trim();
    if (intakeId.length < 8 || intakeId.length > 200) {
      throw dependencies.apiError(400, "A stable intakeId is required");
    }
    const parsed = createManualReceiptDraftRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw dependencies.apiError(400, parsed.error.issues[0]?.message ?? "Invalid manual purchase");
    }
    return dependencies.recoverFailedIntake(access, intakeId, parsed.data);
  });
}

export type ReceiptIntakeRoutesService = ReceiptIntakeService;

interface ReceiptIntakeRouteDependencies {
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  receiptExtraction: ReceiptIntakeRoutesService;
  enableImageIntake?: boolean;
  dispatchReceiptExtraction?: (access: AccessContext, intakeId: string) => Promise<void>;
  createFixtureDraft?: FixtureDraftCreator;
}

async function receiptIntakeResponse(
  reply: FastifyReply,
  access: AccessContext,
  intakeId: string,
  receiptExtraction: ReceiptIntakeRoutesService,
  dispatchReceiptExtraction?: (access: AccessContext, intakeId: string) => Promise<void>,
) {
  if (!dispatchReceiptExtraction) {
    return { draft: await receiptExtraction.extractAcceptedReceipt(access, intakeId) };
  }

  const accepted = await receiptExtraction.readIntake(access.householdId, intakeId);
  if (accepted.state === "completed") {
    return { draft: await receiptExtraction.extractAcceptedReceipt(access, intakeId) };
  }

  await dispatchReceiptExtraction(access, intakeId);
  const queued = await receiptExtraction.readIntake(access.householdId, intakeId);
  if (queued.state === "completed") {
    return { draft: await receiptExtraction.extractAcceptedReceipt(access, intakeId) };
  }

  reply.code(202);
  return { intake: queued };
}

async function readReceiptFiles(request: FastifyRequest, apiError: ApiError, native: boolean) {
  const digest = request.headers["x-receipt-original-sha256"];
  if (digest !== undefined && (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
    throw apiError(400, "Invalid receipt original digest");
  }
  const limit = 25 * 1024 * 1024;
  let metadata: unknown;
  let original: { buffer: Buffer; sha256: string } | undefined;
  let image: { buffer: Buffer; filename: string; mimetype: string } | undefined;
  const files = digest ? 2 : 1;
  for await (const part of request.parts({
    limits: { fields: native ? 1 : 0, files, parts: files + Number(native), fieldSize: 256 * 1024, fileSize: limit },
  })) {
    if (part.type === "field") {
      if (!native || part.fieldname !== "metadata" || metadata !== undefined || typeof part.value !== "string") {
        throw apiError(400, "Exactly one JSON metadata field is required");
      }
      if (part.valueTruncated || Buffer.byteLength(part.value, "utf8") > 256 * 1024 || !part.value.length) {
        throw apiError(413, "Native receipt metadata exceeds size limit");
      }
      try {
        metadata = JSON.parse(part.value);
      } catch {
        throw apiError(400, "Native receipt metadata must be valid JSON");
      }
      continue;
    }
    if (native && metadata === undefined) throw apiError(400, "Receipt image must follow the metadata field");
    // Original first so a legacy single-file server cannot silently keep only the derivative.
    if (digest && !original) {
      if (part.fieldname !== "original" || part.mimetype !== "image/heic") throw apiError(415, "Expected HEIC original first");
      const buffer = await part.toBuffer();
      if (part.file.truncated) throw apiError(413, "Receipt original is too large");
      original = { buffer, sha256: digest };
      continue;
    }
    if (image || ((native || digest) && part.fieldname !== "file")) throw apiError(400, "Expected one receipt image");
    const remaining = limit - (original?.buffer.length ?? 0);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of part.file) {
      size += chunk.length;
      if (size <= remaining) chunks.push(chunk);
    }
    if (part.file.truncated || size > remaining) {
      throw apiError(413, "Receipt files exceed the combined 25 MiB limit");
    }
    image = { buffer: Buffer.concat(chunks, size), filename: part.filename, mimetype: part.mimetype };
  }
  if (!image?.buffer.length) throw apiError(400, "A receipt image is required");
  return { metadata, original, image };
}

export function registerReceiptIntakeRoutes(
  app: FastifyInstance,
  {
    accessFor,
    apiError,
    receiptExtraction,
    enableImageIntake = true,
    dispatchReceiptExtraction,
    createFixtureDraft,
  }: ReceiptIntakeRouteDependencies,
): void {
  if (enableImageIntake) app.post<{ Querystring: { intakeId?: string | string[] } }>("/receipt-drafts/from-image", async (request, reply) => {
    const access = accessFor(request);
    const intakeId = typeof request.query.intakeId === "string" ? request.query.intakeId.trim() : undefined;
    if (!intakeId || intakeId.length < 8 || intakeId.length > 200) {
      throw apiError(400, "A stable intakeId is required");
    }
    const { image: upload, original } = await readReceiptFiles(request, apiError, false);
    const buffer = upload.buffer;
    const imageValidation = validateReceiptImageUpload(upload.mimetype, buffer);
    if (imageValidation === "unsupported_type") {
      throw apiError(415, "Receipt upload must be a PNG or JPEG image");
    }
    if (imageValidation === "content_mismatch") {
      throw apiError(415, "Receipt image bytes do not match the declared image type");
    }

    await receiptExtraction.acceptImageIntake(access, {
      intakeId,
      originalName: upload.filename,
      original,
      contentType: upload.mimetype,
      buffer,
    });
    return receiptIntakeResponse(reply, access, intakeId, receiptExtraction, dispatchReceiptExtraction);
  });

  app.post("/receipt-drafts/from-observations", async (request) => {
    const access = accessFor(request);
    const nativeSubmit = receiptExtraction.acceptNativeObservations;
    if (!nativeSubmit) throw apiError(503, "Native receipt submission is unavailable");
    const { metadata, image, original } = await readReceiptFiles(request, apiError, true);
    const parsed = androidReceiptObservationSubmissionSchema.safeParse(metadata);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid native receipt metadata");
    const imageValidation = validateReceiptImageUpload(image.mimetype, image.buffer);
    if (imageValidation !== "valid" || parsed.data.imageContentType !== image.mimetype) {
      throw apiError(415, "Native receipt requires matching PNG or JPEG bytes");
    }
    if (!hasReceiptImageEnd(image.mimetype, image.buffer)) {
      throw apiError(422, "Native receipt image is incomplete");
    }
    return { draft: await nativeSubmit(access, {
      intakeId: parsed.data.intakeId,
      originalName: image.filename,
      original,
      contentType: image.mimetype,
      buffer: image.buffer,
      submission: parsed.data,
    }) };
  });


  app.post<{ Params: { intakeId: string } }>("/receipt-intakes/:intakeId/retry", async (request, reply) => {
    if (!enableImageIntake) throw apiError(503, "Remote receipt extraction is not configured");
    const access = accessFor(request);
    const intakeId = request.params.intakeId.trim();
    if (!intakeId) throw apiError(400, "Receipt intake ID is required");
    await receiptExtraction.ensureIntake(access.householdId, intakeId);
    return receiptIntakeResponse(reply, access, intakeId, receiptExtraction, dispatchReceiptExtraction);
  });

  if (createFixtureDraft) {
    app.post("/receipt-drafts/from-fixture", async (request) => {
      const access = accessFor(request);
      const body = createFixtureDraftRequestSchema.parse(request.body);
      return { draft: await createFixtureDraft(access, body) };
    });
  }
}
