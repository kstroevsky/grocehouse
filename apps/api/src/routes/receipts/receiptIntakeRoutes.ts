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
    const upload = await request.file();
    if (!upload) throw apiError(400, "A receipt image is required");
    const buffer = await upload.toBuffer();
    if (buffer.length === 0) throw apiError(400, "Receipt image is empty");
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
      contentType: upload.mimetype,
      buffer,
    });
    return receiptIntakeResponse(reply, access, intakeId, receiptExtraction, dispatchReceiptExtraction);
  });

  app.post("/receipt-drafts/from-observations", async (request) => {
    const access = accessFor(request);
    const nativeSubmit = receiptExtraction.acceptNativeObservations;
    if (!nativeSubmit) throw apiError(503, "Native receipt submission is unavailable");
    let metadata: unknown;
    let image: { buffer: Buffer; filename: string; mimetype: string } | undefined;
    // Exactly one bounded JSON metadata field, followed by one image. Ordering
    // allows rejection before buffering unexpected file or duplicate evidence.
    for await (const part of request.parts({
      limits: { fields: 1, files: 1, parts: 2, fieldSize: 256 * 1024, fileSize: 25 * 1024 * 1024 },
    })) {
      if (part.type === "field") {
        if (part.fieldname !== "metadata" || metadata !== undefined || typeof part.value !== "string") {
          throw apiError(400, "Exactly one JSON metadata field is required");
        }
        if (part.valueTruncated || Buffer.byteLength(part.value, "utf8") > 256 * 1024 || part.value.length === 0) {
          throw apiError(413, "Native receipt metadata exceeds size limit");
        }
        try {
          metadata = JSON.parse(part.value);
        } catch {
          throw apiError(400, "Native receipt metadata must be valid JSON");
        }
      } else {
        if (metadata === undefined || image || part.fieldname !== "file") {
          throw apiError(400, "Receipt image must follow the metadata field");
        }
        const buffer = await part.toBuffer();
        if (part.file.truncated) throw apiError(413, "Native receipt exceeds image size limit");
        image = { buffer, filename: part.filename, mimetype: part.mimetype };
      }
    }
    if (!image?.buffer.length || metadata === undefined) throw apiError(400, "Receipt metadata and image are required");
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
