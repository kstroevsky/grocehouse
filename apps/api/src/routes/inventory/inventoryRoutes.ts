import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  openLotRequestSchema,
  printedLabelCommandSchema,
  recordFreshnessAssessmentRequestSchema,
  recordPrintedExpiryRequestSchema,
} from "@groceries/contracts";
import { operationStorageId, type AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type HouseholdReader = (db: DatabaseSession, householdId: string) => Promise<unknown>;
type PantryLoader = HouseholdReader;
type JsonValue = <T>(value: T | string | null) => T | undefined;

interface RouteAccessDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
}

interface PantryRouteDependencies extends RouteAccessDependencies {
  loadPantry: PantryLoader;
}

interface HistoryRouteDependencies extends RouteAccessDependencies {
  historyPurchases: HouseholdReader;
  historyPurchaseDetail(db: DatabaseSession, householdId: string, purchaseId: string): Promise<unknown | null>;
  historyPurchasesPage(db: DatabaseSession, householdId: string, beforePurchaseId?: string): Promise<{
    purchases: unknown[];
    nextBeforePurchaseId?: string;
  }>;
  historyMovements: HouseholdReader;
  historyMovementsPage(db: DatabaseSession, householdId: string, beforeMovementId: string): Promise<unknown>;
  historyLotMovements(db: DatabaseSession, householdId: string, lotId: string, beforeMovementId?: string): Promise<unknown>;
  historyPricesPage(db: DatabaseSession, householdId: string, beforePriceId?: string): Promise<{
    prices: unknown[];
    nextBeforePriceId?: string;
  }>;
  householdStatistics: HouseholdReader;
  apiError: ApiError;
}

interface LotEventRouteDependencies extends PantryRouteDependencies {
  apiError: ApiError;
  iso(value: string | Date): string;
  jsonValue: JsonValue;
}

export function registerPantryRoutes(
  app: FastifyInstance,
  { db, accessFor, loadPantry }: PantryRouteDependencies,
): void {
  app.get("/pantry", async (request) => {
    const access = accessFor(request);
    return { pantry: await loadPantry(db, access.householdId) };
  });
}

export function registerHistoryRoutes(
  app: FastifyInstance,
  { db, accessFor, historyPurchases, historyPurchaseDetail, historyPurchasesPage, historyMovements, historyMovementsPage, historyLotMovements, historyPricesPage, householdStatistics, apiError }: HistoryRouteDependencies,
): void {
  app.get("/history/purchases", async (request) => {
    const access = accessFor(request);
    return { purchases: await historyPurchases(db, access.householdId) };
  });
  app.get<{ Querystring: { before?: string } }>("/history/purchases/page", async (request) => {
    const access = accessFor(request);
    const { before } = request.query;
    if (before !== undefined && (typeof before !== "string" || before.length < 1 || before.length > 128)) {
      throw apiError(400, "Invalid purchase cursor");
    }
    return historyPurchasesPage(db, access.householdId, before);
  });
  app.get<{ Params: { purchaseId: string } }>("/history/purchases/:purchaseId", async (request) => {
    const access = accessFor(request);
    const { purchaseId } = request.params;
    if (typeof purchaseId !== "string" || !/^[^\s/]{1,128}$/.test(purchaseId)) {
      throw apiError(400, "Invalid purchase ID");
    }
    const detail = await historyPurchaseDetail(db, access.householdId, purchaseId);
    if (!detail) throw apiError(404, "Purchase not found");
    return detail;
  });
  app.get<{ Querystring: { before?: string } }>("/history/movements", async (request) => {
    const access = accessFor(request);
    const { before } = request.query;
    if (before !== undefined && (typeof before !== "string" || before.length < 1 || before.length > 128)) {
      throw apiError(400, "Invalid movement cursor");
    }
    if (before !== undefined) return historyMovementsPage(db, access.householdId, before);
    return { movements: await historyMovements(db, access.householdId) };
  });
  app.get<{ Params: { lotId: string }; Querystring: { before?: string } }>("/lots/:lotId/movements", async (request) => {
    const access = accessFor(request);
    const { before } = request.query;
    if (before !== undefined && (typeof before !== "string" || before.length < 1 || before.length > 128)) {
      throw apiError(400, "Invalid movement cursor");
    }
    return historyLotMovements(db, access.householdId, request.params.lotId, before);
  });
  app.get<{ Querystring: { before?: string } }>("/history/prices", async (request) => {
    const access = accessFor(request);
    const { before } = request.query;
    if (before !== undefined && (typeof before !== "string" || before.length < 1 || before.length > 128)) {
      throw apiError(400, "Invalid price cursor");
    }
    return historyPricesPage(db, access.householdId, before);
  });
  app.get("/history/statistics", async (request) => {
    const access = accessFor(request);
    return { statistics: await householdStatistics(db, access.householdId) };
  });
}

export function registerLotEventRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError, iso, jsonValue, loadPantry }: LotEventRouteDependencies,
): void {
  app.post<{ Params: { lotId: string } }>("/lots/:lotId/open", async (request) => {
    const access = accessFor(request);
    const parsed = openLotRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid lot open request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "open_lot", lotId: request.params.lotId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      if (!lotResult.rows[0]) throw apiError(404, `Lot ${request.params.lotId} was not found`);

      const opened = await tx.query<{ id: string; occurred_at: string | Date } & Record<string, unknown>>(
        `SELECT id, occurred_at
           FROM stock_lot_events
          WHERE household_id=$1 AND lot_id=$2 AND kind='opened'
          LIMIT 1`,
        [access.householdId, request.params.lotId],
      );
      if (opened.rows[0]) {
        throw apiError(409, `Lot ${request.params.lotId} was already opened at ${iso(opened.rows[0].occurred_at)}`);
      }

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'open_lot',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      const eventId = `${storageOperationId}:lot-event`;
      await tx.query(
        `INSERT INTO stock_lot_events
          (id, household_id, lot_id, operation_id, kind, occurred_at, created_by_member_id)
         VALUES($1,$2,$3,$4,'opened',$5,$6)`,
        [eventId, access.householdId, request.params.lotId, storageOperationId, eventAt, access.memberId],
      );
      const summary = { eventId, lotId: request.params.lotId, openedAt: eventAt };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  // Separate path prevents an older server from dropping the reviewed label type.
  const labelRequest = recordPrintedExpiryRequestSchema.omit({ date: true, source: true })
    .extend({ review: printedLabelCommandSchema.omit({ lotId: true }) }).strict();
  async function saveLabel(request: FastifyRequest<{ Params: { lotId: string } }>, typed: boolean) {
    const access = accessFor(request);
    const parsed = typed ? labelRequest.safeParse(request.body) : recordPrintedExpiryRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid printed expiry request");
    const review = "review" in parsed.data ? parsed.data.review : undefined;
    const body = "review" in parsed.data
      ? { ...parsed.data, date: parsed.data.review.date, source: "package_print" }
      : parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "record_printed_expiry",
      lotId: request.params.lotId,
      date: body.date,
      source: body.source,
      ...(review ? { review } : {}),
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      if (!lotResult.rows[0]) throw apiError(404, `Lot ${request.params.lotId} was not found`);

      const existing = await tx.query<{
        source_kind: string;
        value_json: unknown;
        revision: number;
      } & Record<string, unknown>>(
        `SELECT source_kind, value_json, COALESCE((value_json->>'revision')::integer, 0) AS revision
           FROM stock_lot_evidence
          WHERE household_id=$1 AND lot_id=$2 AND kind='printed_expiry'
          ORDER BY revision DESC LIMIT 1`,
        [access.householdId, request.params.lotId],
      );
      const current = existing.rows[0];
      if (review) {
        const previous = current && jsonValue<{ date: string }>(current.value_json as string);
        if (review.expected === null ? !!current
          : !current || review.expected.revision !== current.revision || review.expected.date !== previous?.date) {
          throw apiError(409, "Printed label changed. Refresh Kitchen and check the package again.");
        }
      } else if (existing.rows[0]) {
        const value = jsonValue<{ date?: unknown }>(existing.rows[0].value_json as { date?: unknown } | string | null);
        const existingDate = typeof value?.date === "string" ? value.date : "unknown";
        throw apiError(
          409,
          `Lot ${request.params.lotId} already has printed expiry ${existingDate} from ${existing.rows[0].source_kind}`,
        );
      }

      const fields = review ? { labelType: review.labelType, revision: current ? current.revision + 1 : 0 } : {};
      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'record_printed_expiry',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      const evidenceId = `${storageOperationId}:lot-evidence`;
      await tx.query(
        `INSERT INTO stock_lot_evidence
          (id, household_id, lot_id, operation_id, kind, source_kind, value_json, observed_at, recorded_by_member_id)
         VALUES($1,$2,$3,$4,'printed_expiry',$5,$6::jsonb,$7,$8)`,
        [
          evidenceId,
          access.householdId,
          request.params.lotId,
          storageOperationId,
          body.source,
          JSON.stringify({ date: body.date, ...fields }),
          eventAt,
          access.memberId,
        ],
      );
      const summary = {
        evidenceId,
        ...fields,
        lotId: request.params.lotId,
        date: body.date,
        source: body.source,
        observedAt: eventAt,
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  }
  app.post<{ Params: { lotId: string } }>("/lots/:lotId/printed-expiry", request => saveLabel(request, false));
  app.post<{ Params: { lotId: string } }>("/lots/:lotId/printed-label", request => saveLabel(request, true));

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/freshness-assessment", async (request) => {
    const access = accessFor(request);
    const parsed = recordFreshnessAssessmentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid freshness assessment request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "freshness_assessment",
      lotId: request.params.lotId,
      assessment: body.assessment,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      if (!lotResult.rows[0]) throw apiError(404, `Lot ${request.params.lotId} was not found`);

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'freshness_assessment',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      const eventId = `${storageOperationId}:lot-event`;
      await tx.query(
        `INSERT INTO stock_lot_events
          (id, household_id, lot_id, operation_id, kind, occurred_at, created_by_member_id, metadata)
         VALUES($1,$2,$3,$4,'freshness_assessment',$5,$6,$7::jsonb)`,
        [
          eventId,
          access.householdId,
          request.params.lotId,
          storageOperationId,
          eventAt,
          access.memberId,
          JSON.stringify({ assessment: body.assessment, ...(body.note !== undefined ? { note: body.note } : {}) }),
        ],
      );
      const summary = {
        eventId,
        lotId: request.params.lotId,
        assessment: body.assessment,
        ...(body.note !== undefined ? { note: body.note } : {}),
        assessedAt: eventAt,
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

}
