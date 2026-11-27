import { apiHealthStatus, apiReadinessStatus } from "./apiStatus.js";
import type { Database } from "./db/database.js";
import { requireAccessFromHeaders } from "./household/accessContext.js";
import type { ReceiptIntakeRoutesService } from "./routes/receipts/receiptIntakeRoutes.js";
import { validateReceiptImageUpload } from "./routes/receipts/receiptImageUpload.js";

const maxReceiptImageBytes = 25 * 1024 * 1024;

export interface WorkerApiAppOptions {
  requiredMigrationNames: readonly string[];
  receiptExtraction?: ReceiptIntakeRoutesService;
}

function jsonResponse(body: unknown, status = 200, includeBody = true): Response {
  return new Response(includeBody ? JSON.stringify(body) : null, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function errorName(statusCode: number): string {
  switch (statusCode) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 404:
      return "Not Found";
    case 409:
      return "Conflict";
    case 413:
      return "Payload Too Large";
    case 415:
      return "Unsupported Media Type";
    case 422:
      return "Unprocessable Entity";
    case 503:
      return "Service Unavailable";
    default:
      return "Internal Server Error";
  }
}

function errorResponse(error: unknown): Response {
  const statusCode =
    typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : 500;
  const boundedStatusCode = statusCode >= 400 && statusCode <= 599 ? statusCode : 500;
  const message =
    boundedStatusCode === 500
      ? "Internal Server Error"
      : error instanceof Error
        ? error.message
        : errorName(boundedStatusCode);
  return jsonResponse(
    { statusCode: boundedStatusCode, error: errorName(boundedStatusCode), message },
    boundedStatusCode,
  );
}

async function receiptAccess(db: Database, request: Request) {
  return requireAccessFromHeaders(
    db,
    {
      authorization: request.headers.get("authorization") ?? undefined,
      householdId: request.headers.get("x-groceries-household-id") ?? undefined,
      memberId: request.headers.get("x-groceries-member-id") ?? undefined,
    },
    { requireAuthenticatedSession: true },
  );
}

function requiredIntakeId(values: readonly string[]): string {
  const intakeId = values.length === 1 ? values[0]?.trim() : undefined;
  if (!intakeId || intakeId.length < 8 || intakeId.length > 200) {
    throw apiError(400, "A stable intakeId is required");
  }
  return intakeId;
}

function pathIntakeId(encodedIntakeId: string): string {
  let intakeId: string;
  try {
    intakeId = decodeURIComponent(encodedIntakeId).trim();
  } catch {
    throw apiError(400, "Receipt intake ID is required");
  }
  if (!intakeId) throw apiError(400, "Receipt intake ID is required");
  return intakeId;
}

async function receiptImage(request: Request) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw apiError(400, "A receipt image is required");
  }

  const files = [...form.values()].filter((value): value is File => value instanceof File);
  if (files.length !== 1) throw apiError(400, "A single receipt image is required");
  const file = files[0];
  if (!file) throw apiError(400, "A single receipt image is required");
  if (file.size === 0) throw apiError(400, "Receipt image is empty");
  if (file.size > maxReceiptImageBytes) throw apiError(413, "Receipt image exceeds the 25 MiB limit");

  const buffer = Buffer.from(await file.arrayBuffer());
  const imageValidation = validateReceiptImageUpload(file.type, buffer);
  if (imageValidation === "unsupported_type") {
    throw apiError(415, "Receipt upload must be a PNG or JPEG image");
  }
  if (imageValidation === "content_mismatch") {
    throw apiError(415, "Receipt image bytes do not match the declared image type");
  }
  return { file, buffer };
}

export function createWorkerApiApp(db: Database, options: WorkerApiAppOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url);
        const { pathname } = url;
        if ((request.method === "GET" || request.method === "HEAD") && pathname === "/health") {
          return jsonResponse(apiHealthStatus(db.kind), 200, request.method !== "HEAD");
        }
        if ((request.method === "GET" || request.method === "HEAD") && pathname === "/ready") {
          const readiness = await apiReadinessStatus(db, options.requiredMigrationNames);
          return jsonResponse(readiness.body, readiness.statusCode, request.method !== "HEAD");
        }

        if (options.receiptExtraction) {
          if (request.method === "POST" && pathname === "/receipt-drafts/from-image") {
            const access = await receiptAccess(db, request);
            const intakeId = requiredIntakeId(url.searchParams.getAll("intakeId"));
            const { file, buffer } = await receiptImage(request);
            await options.receiptExtraction.acceptImageIntake(access, {
              intakeId,
              originalName: file.name,
              contentType: file.type,
              buffer,
            });
            return jsonResponse({
              draft: await options.receiptExtraction.extractAcceptedReceipt(access, intakeId),
            });
          }

          const retryMatch = /^\/receipt-intakes\/([^/]+)\/retry$/.exec(pathname);
          if (request.method === "POST" && retryMatch) {
            const access = await receiptAccess(db, request);
            const intakeId = pathIntakeId(retryMatch[1] ?? "");
            await options.receiptExtraction.ensureIntake(access.householdId, intakeId);
            return jsonResponse({
              draft: await options.receiptExtraction.extractAcceptedReceipt(access, intakeId),
            });
          }

          const intakeMatch = /^\/receipt-intakes\/([^/]+)$/.exec(pathname);
          if (request.method === "GET" && intakeMatch) {
            const access = await receiptAccess(db, request);
            const intakeId = pathIntakeId(intakeMatch[1] ?? "");
            return jsonResponse({
              intake: await options.receiptExtraction.readIntake(access.householdId, intakeId),
            });
          }
        }

        return jsonResponse({ statusCode: 404, error: "Not Found", message: "Route not found" }, 404);
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}
