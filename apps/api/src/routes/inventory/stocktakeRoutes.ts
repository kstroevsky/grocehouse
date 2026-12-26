import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  addStocktakeFoundItemRequestSchema,
  applyStocktakeRequestSchema,
  createStocktakeRequestSchema,
  linkStocktakeFoundItemRequestSchema,
  renameStocktakeFoundItemRequestSchema,
  relocateStocktakeFoundItemRequestSchema,
  resolveStocktakePhotoBarcodeRequestSchema,
  uploadStocktakeObservationQuerySchema,
  updateStocktakeFoundItemRequestSchema,
  updateStocktakeItemRequestSchema,
} from "@groceries/contracts";
import type { StocktakeSession } from "@groceries/domain";
import {
  householdScopedId,
  operationStorageId,
  type AccessContext,
} from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { validateImageUpload } from "../../media/imageUpload.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";
import {
  collectStocktakePhotoLabelEnrichments,
  enrichStocktakePhotoAnalysisProducts,
  resolveStocktakePhotoBarcodeFollowUp,
  type StocktakePhotoAnalyzer,
  validateStocktakePhotoAnalysis,
} from "../../inventory/stocktakePhotoAnalysis.js";
import {
  lookupExactOpenFoodFactsProduct,
  persistProductEnrichmentField,
} from "../../products/productCatalog.js";
import { globalGtin } from "../../products/productData.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type StocktakeReader = (db: DatabaseSession, householdId: string, clientSessionId: string) => Promise<StocktakeSession>;
type OpenStocktakeReader = (db: DatabaseSession, householdId: string) => Promise<StocktakeSession | undefined>;
type PantryReader = (db: DatabaseSession, householdId: string) => Promise<unknown[]>;

interface StocktakeMediaStore {
  persist(buffer: Buffer, expectedSha256: string): Promise<{ storageKey: string; sizeBytes: number }>;
  read(storageKey: string, expectedSha256: string): Promise<Buffer>;
}

interface StocktakeObservationRow extends Record<string, unknown> {
  sha256: string;
  view_type: "overview" | "perspective" | "package" | "barcode" | "label";
  captured_at: string | Date | null;
  media_storage_key: string;
  content_type: "image/png" | "image/jpeg";
}

interface StocktakeAnalysisObservationRow extends StocktakeObservationRow {
  client_observation_id: string;
}

interface StocktakeRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  loadStocktake: StocktakeReader;
  loadOpenStocktake: OpenStocktakeReader;
  loadPantry: PantryReader;
  mediaStore: StocktakeMediaStore;
  photoAnalyzer?: StocktakePhotoAnalyzer;
}

function normalizedOptionalTimestamp(value: string | Date | null | undefined): string | undefined {
  return value === null || value === undefined ? undefined : new Date(value).toISOString();
}

async function requireOpenStocktake(
  db: DatabaseSession,
  householdId: string,
  clientSessionId: string,
  apiError: ApiError,
  lock = false,
): Promise<{ id: string }> {
  const result = await db.query<{ id: string; state: "open" | "applied" | "cancelled" } & Record<string, unknown>>(
    `SELECT id, state
       FROM stocktake_sessions
      WHERE household_id=$1 AND client_session_id=$2
      ${lock ? "FOR UPDATE" : ""}`,
    [householdId, clientSessionId],
  );
  const session = result.rows[0];
  if (!session) throw apiError(404, `Stocktake ${clientSessionId} was not found`);
  if (session.state !== "open") throw apiError(409, "Closed stocktakes cannot accept new photo observations");
  return { id: session.id };
}

async function findStocktakeObservation(
  db: DatabaseSession,
  householdId: string,
  sessionId: string,
  observationId: string,
): Promise<StocktakeObservationRow | undefined> {
  const result = await db.query<StocktakeObservationRow>(
    `SELECT o.sha256, o.view_type, o.captured_at, o.media_storage_key, o.content_type
       FROM stocktake_observations o
       JOIN stocktake_sessions s ON s.id=o.session_id
      WHERE o.household_id=$1 AND s.client_session_id=$2 AND o.client_observation_id=$3`,
    [householdId, sessionId, observationId],
  );
  return result.rows[0];
}

async function loadStocktakeAnalysisObservations(
  db: DatabaseSession,
  householdId: string,
  sessionId: string,
): Promise<StocktakeAnalysisObservationRow[]> {
  const result = await db.query<StocktakeAnalysisObservationRow>(
    `SELECT o.client_observation_id, o.sha256, o.view_type, o.captured_at,
            o.media_storage_key, o.content_type
       FROM stocktake_observations o
       JOIN stocktake_sessions s ON s.id=o.session_id
      WHERE o.household_id=$1 AND s.client_session_id=$2
      ORDER BY o.created_at, o.id`,
    [householdId, sessionId],
  );
  return result.rows;
}

function requireMatchingObservationRetry(
  existing: StocktakeObservationRow | undefined,
  expected: { sha256: string; viewType: StocktakeObservationRow["view_type"]; capturedAt?: string },
  observationId: string,
  apiError: ApiError,
): void {
  if (!existing) return;
  if (
    existing.sha256 !== expected.sha256
    || existing.view_type !== expected.viewType
    || normalizedOptionalTimestamp(existing.captured_at) !== expected.capturedAt
  ) {
    throw apiError(409, `Stocktake observation ${observationId} was already used for different evidence`);
  }
}

export function registerStocktakeRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    loadStocktake,
    loadOpenStocktake,
    loadPantry,
    mediaStore,
    photoAnalyzer,
  }: StocktakeRouteDependencies,
): void {
  app.post("/stocktakes", async (request) => {
    const access = accessFor(request);
    const parsed = createStocktakeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake request");
    const body = parsed.data;
    const storageSessionId = householdScopedId("stocktake", access.householdId, body.sessionId);
    const householdOpenLockId = householdScopedId("stocktake-open", access.householdId, "household");

    const resolvedSessionId = await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [householdOpenLockId]);
      const existingResult = await tx.query<{
        id: string;
        location_scope: string | null;
      } & Record<string, unknown>>(
        `SELECT id, location_scope
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2`,
        [access.householdId, body.sessionId],
      );
      const existing = existingResult.rows[0];
      if (existing) {
        if ((existing.location_scope ?? undefined) !== body.locationScope) {
          throw apiError(409, `Stocktake ${body.sessionId} already exists with a different location scope`);
        }
        return body.sessionId;
      }

      const openResult = await tx.query<{
        client_session_id: string;
        location_scope: string | null;
      } & Record<string, unknown>>(
        `SELECT client_session_id, location_scope
           FROM stocktake_sessions
          WHERE household_id=$1 AND state='open'
          ORDER BY created_at, id
          LIMIT 1`,
        [access.householdId],
      );
      const open = openResult.rows[0];
      if (open) {
        if ((open.location_scope ?? undefined) !== body.locationScope) {
          throw apiError(409, `An open stocktake already exists with a different location scope`);
        }
        return open.client_session_id;
      }

      await tx.query(
        `INSERT INTO stocktake_sessions
          (id, household_id, client_session_id, location_scope, created_by_member_id)
         VALUES($1,$2,$3,$4,$5)`,
        [storageSessionId, access.householdId, body.sessionId, body.locationScope ?? null, access.memberId],
      );

      const lots = body.locationScope === undefined
        ? await tx.query<{
            id: string;
            product_id: string;
            remaining_quantity: number | string;
            normalized_unit: "piece" | "g" | "ml";
            location: string | null;
          } & Record<string, unknown>>(
            `SELECT id, product_id, remaining_quantity, normalized_unit, location
               FROM stock_lots
              WHERE household_id=$1 AND remaining_quantity > 0
              ORDER BY created_at, id`,
            [access.householdId],
          )
        : await tx.query<{
            id: string;
            product_id: string;
            remaining_quantity: number | string;
            normalized_unit: "piece" | "g" | "ml";
            location: string | null;
          } & Record<string, unknown>>(
            `SELECT id, product_id, remaining_quantity, normalized_unit, location
               FROM stock_lots
              WHERE household_id=$1 AND remaining_quantity > 0 AND location=$2
              ORDER BY created_at, id`,
            [access.householdId, body.locationScope],
          );

      for (const lot of lots.rows) {
        const itemKey = createHash("sha256").update(`${body.sessionId}\0${lot.id}`).digest("hex").slice(0, 32);
        const itemId = householdScopedId("stocktake-item", access.householdId, itemKey);
        await tx.query(
          `INSERT INTO stocktake_items
            (id, session_id, lot_id, product_id, expected_quantity, normalized_unit, location)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            itemId,
            storageSessionId,
            lot.id,
            lot.product_id,
            lot.remaining_quantity,
            lot.normalized_unit,
            lot.location,
          ],
        );
      }
      return body.sessionId;
    });

    return { stocktake: await loadStocktake(db, access.householdId, resolvedSessionId) };
  });

  app.get<{ Params: { sessionId: string } }>("/stocktakes/:sessionId", async (request) => {
    const access = accessFor(request);
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.get("/stocktakes/open", async (request) => {
    const access = accessFor(request);
    return { stocktake: await loadOpenStocktake(db, access.householdId) ?? null };
  });

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/found-items", async (request) => {
    const access = accessFor(request);
    const parsed = addStocktakeFoundItemRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid found stock item");
    const body = parsed.data;
    await db.transaction(async (tx) => {
      const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
      const recordedProposal = await tx.query<{ overlap_group_id: string | null } & Record<string, unknown>>(
        `SELECT overlap_group_id FROM stocktake_photo_proposals
          WHERE session_id=$1 AND proposal_id=$2`,
        [session.id, body.sourceProposalId],
      );
      const bound = recordedProposal.rows[0];
      if (!bound) {
        const analyzed = await tx.query<{ proposal_id: string } & Record<string, unknown>>(
          `SELECT proposal_id FROM stocktake_photo_proposals WHERE session_id=$1 LIMIT 1`,
          [session.id],
        );
        if (analyzed.rows[0]) throw apiError(409, "Photo proposal is unknown to this stocktake analysis");
      } else if (body.overlapGroupId && body.overlapGroupId !== (bound.overlap_group_id ?? undefined)) {
        throw apiError(409, "Photo proposal overlap group differs from the analyzed group");
      }
      // Older mobile clients may omit the overlap field. Once photo analysis
      // has bound a proposal, the server supplies its authoritative group.
      const overlapGroupId = bound ? (bound.overlap_group_id ?? undefined) : body.overlapGroupId;
      const storageId = householdScopedId("stocktake-found", access.householdId, `${session.id}:${body.clientItemId}`);
      const existing = await tx.query<{
        source_proposal_id: string;
        overlap_group_id: string | null;
        display_name: string;
        product_id: string | null;
        counted_quantity: number | string;
        normalized_unit: string;
        location: string | null;
        evidence_observation_ids: string[];
      } & Record<string, unknown>>(
        `SELECT source_proposal_id, overlap_group_id, display_name, product_id, counted_quantity, normalized_unit, location, evidence_observation_ids
           FROM stocktake_found_items WHERE id=$1 AND household_id=$2 AND session_id=$3`,
        [storageId, access.householdId, session.id],
      );
      const prior = existing.rows[0];
      if (prior) {
        if (prior.source_proposal_id !== body.sourceProposalId
          || (prior.overlap_group_id ?? undefined) !== overlapGroupId
          || prior.display_name !== body.displayName
          || (prior.product_id ?? undefined) !== body.productId
          || Number(prior.counted_quantity) !== body.countedQuantity
          || prior.normalized_unit !== body.unit
          || (prior.location ?? undefined) !== body.location
          || JSON.stringify(prior.evidence_observation_ids) !== JSON.stringify(body.evidenceObservationIds)) {
          throw apiError(409, "Found-item ID was already used with different details");
        }
        return;
      }

      const activeProposal = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id FROM stocktake_found_items
          WHERE session_id=$1 AND source_proposal_id=$2 AND removed_at IS NULL`,
        [session.id, body.sourceProposalId],
      );
      if (activeProposal.rows[0]) throw apiError(409, "This photo proposal already has a found stock item");

      if (overlapGroupId) {
        const activeGroup = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id FROM stocktake_found_items
            WHERE session_id=$1 AND overlap_group_id=$2 AND removed_at IS NULL`,
          [session.id, overlapGroupId],
        );
        if (activeGroup.rows[0]) throw apiError(409, "This overlapping photo group already has a found stock item");
      }

      const observations = await tx.query<{ client_observation_id: string } & Record<string, unknown>>(
        `SELECT client_observation_id FROM stocktake_observations WHERE session_id=$1 AND household_id=$2`,
        [session.id, access.householdId],
      );
      const retainedIds = new Set(observations.rows.map((row) => row.client_observation_id));
      if (body.evidenceObservationIds.some((id) => !retainedIds.has(id))) {
        throw apiError(409, "Found stock item references photos outside this stocktake");
      }
      if (body.productId) {
        const product = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id FROM products
            WHERE id=$1 AND id NOT LIKE 'ocr:%' AND id NOT LIKE 'fixture:%'
              AND (owner_household_id IS NULL OR owner_household_id=$2)`,
          [body.productId, access.householdId],
        );
        if (!product.rows[0]) throw apiError(404, "Product is unavailable to this household");
      }
      await tx.query(
        `INSERT INTO stocktake_found_items
          (id, household_id, session_id, client_item_id, source_proposal_id, overlap_group_id, display_name, product_id,
           counted_quantity, normalized_unit, location, evidence_observation_ids)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
        [storageId, access.householdId, session.id, body.clientItemId, body.sourceProposalId,
          overlapGroupId ?? null,
          body.displayName, body.productId ?? null, body.countedQuantity,
          body.unit, body.location ?? null, JSON.stringify(body.evidenceObservationIds)],
      );
    });
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.patch<{ Params: { sessionId: string; clientItemId: string } }>(
    "/stocktakes/:sessionId/found-items/:clientItemId",
    async (request) => {
      const access = accessFor(request);
      const parsed = updateStocktakeFoundItemRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid found stock quantity");
      const body = parsed.data;
      await db.transaction(async (tx) => {
        const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
        const found = await tx.query<{ id: string; counted_quantity: number | string } & Record<string, unknown>>(
          `SELECT id, counted_quantity FROM stocktake_found_items
            WHERE session_id=$1 AND household_id=$2 AND client_item_id=$3 AND removed_at IS NULL`,
          [session.id, access.householdId, request.params.clientItemId],
        );
        const item = found.rows[0];
        if (!item) throw apiError(404, "Found stock item was not found");
        const current = Number(item.counted_quantity);
        // A repeated request with the same result is safe after a lost reply.
        if (current === body.countedQuantity) return;
        if (current !== body.expectedCountedQuantity) {
          throw apiError(409, `Found stock quantity changed from ${body.expectedCountedQuantity} to ${current}`);
        }
        await tx.query("UPDATE stocktake_found_items SET counted_quantity=$2 WHERE id=$1", [item.id, body.countedQuantity]);
      });
      return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
    },
  );

  app.patch<{ Params: { sessionId: string; clientItemId: string } }>(
    "/stocktakes/:sessionId/found-items/:clientItemId/name",
    async (request) => {
      const access = accessFor(request);
      const parsed = renameStocktakeFoundItemRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid found stock name");
      const body = parsed.data;
      await db.transaction(async (tx) => {
        const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
        const result = await tx.query<{ id: string; display_name: string; product_id: string | null } & Record<string, unknown>>(
          `SELECT id, display_name, product_id FROM stocktake_found_items
            WHERE session_id=$1 AND household_id=$2 AND client_item_id=$3 AND removed_at IS NULL`,
          [session.id, access.householdId, request.params.clientItemId],
        );
        const item = result.rows[0];
        if (!item) throw apiError(404, "Found stock item was not found");
        if (item.product_id) throw apiError(409, "A found item linked to a product cannot be renamed");
        if (item.display_name === body.displayName) return;
        if (item.display_name !== body.expectedDisplayName) {
          throw apiError(409, "Found stock name changed during review");
        }
        await tx.query("UPDATE stocktake_found_items SET display_name=$2 WHERE id=$1", [item.id, body.displayName]);
      });
      return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
    },
  );

  app.patch<{ Params: { sessionId: string; clientItemId: string } }>(
    "/stocktakes/:sessionId/found-items/:clientItemId/location",
    async (request) => {
      const access = accessFor(request);
      const parsed = relocateStocktakeFoundItemRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid found stock location");
      const body = parsed.data;
      await db.transaction(async (tx) => {
        const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
        const found = await tx.query<{ id: string; location: string | null } & Record<string, unknown>>(
          `SELECT id, location FROM stocktake_found_items
            WHERE session_id=$1 AND household_id=$2 AND client_item_id=$3 AND removed_at IS NULL`,
          [session.id, access.householdId, request.params.clientItemId],
        );
        const item = found.rows[0];
        if (!item) throw apiError(404, "Found stock item was not found");
        // A lost response can be retried without relocating inventory twice.
        if (item.location === body.location) return;
        if (item.location !== body.expectedLocation) {
          throw apiError(409, "Found stock location changed during review");
        }
        await tx.query("UPDATE stocktake_found_items SET location=$2 WHERE id=$1", [item.id, body.location]);
      });
      return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
    },
  );

  app.patch<{ Params: { sessionId: string; clientItemId: string } }>(
    "/stocktakes/:sessionId/found-items/:clientItemId/product",
    async (request) => {
      const access = accessFor(request);
      const parsed = linkStocktakeFoundItemRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid found stock product");
      const body = parsed.data;
      await db.transaction(async (tx) => {
        const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
        const found = await tx.query<{ id: string; product_id: string | null } & Record<string, unknown>>(
          `SELECT id, product_id FROM stocktake_found_items
            WHERE session_id=$1 AND household_id=$2 AND client_item_id=$3 AND removed_at IS NULL`,
          [session.id, access.householdId, request.params.clientItemId],
        );
        const item = found.rows[0];
        if (!item) throw apiError(404, "Found stock item was not found");
        // A retry after a lost reply must preserve the already selected identity.
        if (item.product_id === body.productId) return;
        if (item.product_id !== body.expectedProductId) {
          throw apiError(409, "Found stock product changed during review");
        }
        if (body.productId !== null) {
          const product = await tx.query<{ id: string } & Record<string, unknown>>(
            `SELECT id FROM products
              WHERE id=$1 AND id NOT LIKE 'ocr:%' AND id NOT LIKE 'fixture:%'
                AND (owner_household_id IS NULL OR owner_household_id=$2)`,
            [body.productId, access.householdId],
          );
          if (!product.rows[0]) throw apiError(404, "Product is unavailable to this household");
        }
        await tx.query("UPDATE stocktake_found_items SET product_id=$2 WHERE id=$1", [item.id, body.productId]);
      });
      return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
    },
  );

  app.delete<{ Params: { sessionId: string; clientItemId: string } }>(
    "/stocktakes/:sessionId/found-items/:clientItemId",
    async (request) => {
      const access = accessFor(request);
      await db.transaction(async (tx) => {
        const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
        const item = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id FROM stocktake_found_items
            WHERE session_id=$1 AND household_id=$2 AND client_item_id=$3`,
          [session.id, access.householdId, request.params.clientItemId],
        );
        if (!item.rows[0]) throw apiError(404, "Found stock item was not found");
        await tx.query("UPDATE stocktake_found_items SET removed_at=COALESCE(removed_at, now()) WHERE id=$1", [item.rows[0].id]);
      });
      return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
    },
  );

  app.post<{
    Params: { sessionId: string };
    Querystring: { observationId?: string | string[]; viewType?: string | string[]; capturedAt?: string | string[] };
  }>("/stocktakes/:sessionId/observations", async (request) => {
    const access = accessFor(request);
    const parsed = uploadStocktakeObservationQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake observation metadata");
    }
    const metadata = parsed.data;
    const upload = await request.file();
    if (!upload) throw apiError(400, "A stocktake image is required");
    const buffer = await upload.toBuffer();
    if (buffer.length === 0) throw apiError(400, "Stocktake image is empty");
    const imageValidation = validateImageUpload(upload.mimetype, buffer);
    if (imageValidation === "unsupported_type") {
      throw apiError(415, "Stocktake upload must be a PNG or JPEG image");
    }
    if (imageValidation === "content_mismatch") {
      throw apiError(415, "Stocktake image bytes do not match the declared image type");
    }

    const contentType = upload.mimetype.trim().toLowerCase() as "image/png" | "image/jpeg";
    const capturedAt = metadata.capturedAt ? new Date(metadata.capturedAt).toISOString() : undefined;
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    await requireOpenStocktake(db, access.householdId, request.params.sessionId, apiError);
    requireMatchingObservationRetry(
      await findStocktakeObservation(db, access.householdId, request.params.sessionId, metadata.observationId),
      { sha256, viewType: metadata.viewType, capturedAt },
      metadata.observationId,
      apiError,
    );

    const persisted = await mediaStore.persist(buffer, sha256);
    const observationStorageId = householdScopedId(
      "stocktake-observation",
      access.householdId,
      `${request.params.sessionId}:${metadata.observationId}`,
    );
    await db.transaction(async (tx) => {
      const session = await requireOpenStocktake(
        tx,
        access.householdId,
        request.params.sessionId,
        apiError,
        true,
      );
      const existing = await findStocktakeObservation(
        tx,
        access.householdId,
        request.params.sessionId,
        metadata.observationId,
      );
      requireMatchingObservationRetry(
        existing,
        { sha256, viewType: metadata.viewType, capturedAt },
        metadata.observationId,
        apiError,
      );
      if (existing) return;
      await tx.query(
        `INSERT INTO stocktake_observations
          (id, household_id, session_id, client_observation_id, view_type, media_storage_key,
           original_name, content_type, size_bytes, sha256, captured_at, created_by_member_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          observationStorageId,
          access.householdId,
          session.id,
          metadata.observationId,
          metadata.viewType,
          persisted.storageKey,
          upload.filename,
          contentType,
          persisted.sizeBytes,
          sha256,
          capturedAt ?? null,
          access.memberId,
        ],
      );
      await tx.query("UPDATE stocktake_sessions SET updated_at=now() WHERE id=$1", [session.id]);
    });

    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.get<{ Params: { sessionId: string; observationId: string } }>(
    "/stocktakes/:sessionId/observations/:observationId/media",
    async (request, reply) => {
      const access = accessFor(request);
      const observation = await findStocktakeObservation(
        db,
        access.householdId,
        request.params.sessionId,
        request.params.observationId,
      );
      if (!observation) throw apiError(404, `Stocktake observation ${request.params.observationId} was not found`);
      const buffer = await mediaStore.read(observation.media_storage_key, observation.sha256);
      return reply.type(observation.content_type).send(buffer);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/stocktakes/:sessionId/analyze-photos",
    async (request) => {
      const access = accessFor(request);
      if (!photoAnalyzer) throw apiError(503, "Stocktake photo analysis is not configured");
      await requireOpenStocktake(db, access.householdId, request.params.sessionId, apiError);
      const stocktake = await loadStocktake(db, access.householdId, request.params.sessionId);
      const observationRows = await loadStocktakeAnalysisObservations(
        db,
        access.householdId,
        request.params.sessionId,
      );
      if (observationRows.length === 0) {
        throw apiError(409, "Add at least one stocktake photo before analysis");
      }

      const observations = await Promise.all(observationRows.map(async (observation) => ({
        id: observation.client_observation_id,
        viewType: observation.view_type,
        contentType: observation.content_type,
        capturedAt: normalizedOptionalTimestamp(observation.captured_at),
        image: await mediaStore.read(observation.media_storage_key, observation.sha256),
      })));
      const analysisInput = {
        sessionId: stocktake.id,
        locationScope: stocktake.locationScope,
        items: stocktake.items,
        observations,
      };

      try {
        const validatedAnalysis = validateStocktakePhotoAnalysis(
          analysisInput,
          await photoAnalyzer(analysisInput),
        );
        const analysis = await enrichStocktakePhotoAnalysisProducts(
          analysisInput,
          validatedAnalysis,
          async (barcode) => (await lookupExactOpenFoodFactsProduct(db, globalGtin(barcode))).persistedProduct?.id,
        );
        const labelEnrichments = collectStocktakePhotoLabelEnrichments(
          analysisInput,
          analysis,
          new Date().toISOString(),
        );
        if (labelEnrichments.length > 0) {
          await db.transaction(async (tx) => {
            for (const field of labelEnrichments) {
              await persistProductEnrichmentField(tx, access.householdId, field.productId, {
                fieldName: field.fieldName,
                value: field.value,
                provider: "stocktake_label",
                providerRecordId: field.providerRecordId,
                fetchedAt: field.fetchedAt,
                confidence: field.confidence,
              });
            }
          });
        }
        const recordedAnalysis = await db.transaction(async (tx) => {
          const session = await requireOpenStocktake(tx, access.householdId, request.params.sessionId, apiError, true);
          const recorded = await tx.query<{
            proposal_id: string;
            overlap_group_id: string | null;
          } & Record<string, unknown>>(
            `SELECT proposal_id, overlap_group_id FROM stocktake_photo_proposals WHERE session_id=$1`,
            [session.id],
          );
          const previousByProposal = new Map(recorded.rows.map((row) => [row.proposal_id, row.overlap_group_id]));
          const previousGroupByCurrentGroup = new Map<string, string>();
          for (const proposal of analysis.proposals) {
            const previousGroup = previousByProposal.get(proposal.proposalId);
            if (!proposal.overlapGroupId || !previousGroup) continue;
            const existing = previousGroupByCurrentGroup.get(proposal.overlapGroupId);
            if (existing && existing !== previousGroup) {
              throw new Error("Conflicting historical overlap groups in photo analysis");
            }
            previousGroupByCurrentGroup.set(proposal.overlapGroupId, previousGroup);
          }
          const proposals = analysis.proposals.map((proposal) => {
            const previous = previousByProposal.get(proposal.proposalId);
            const overlapGroupId = previous ?? (proposal.overlapGroupId
              ? previousGroupByCurrentGroup.get(proposal.overlapGroupId) ?? proposal.overlapGroupId
              : undefined);
            const { overlapGroupId: _untrusted, ...rest } = proposal;
            return { ...rest, ...(overlapGroupId ? { overlapGroupId } : {}) };
          });
          for (const proposal of proposals) {
            await tx.query(
              `INSERT INTO stocktake_photo_proposals(session_id, proposal_id, overlap_group_id)
               VALUES($1,$2,$3) ON CONFLICT(session_id, proposal_id) DO NOTHING`,
              [session.id, proposal.proposalId, proposal.overlapGroupId ?? null],
            );
            if (proposal.overlapGroupId && previousByProposal.get(proposal.proposalId) === null) {
              // A new view can reveal that an earlier ungrouped proposal belongs
              // to this group. Include an already reviewed draft in the group.
              // The active-group unique index rejects conflicting old drafts.
              await tx.query(
                `UPDATE stocktake_found_items SET overlap_group_id=$3
                  WHERE session_id=$1 AND source_proposal_id=$2
                    AND overlap_group_id IS NULL AND removed_at IS NULL`,
                [session.id, proposal.proposalId, proposal.overlapGroupId],
              );
              await tx.query(
                `UPDATE stocktake_photo_proposals SET overlap_group_id=$3
                  WHERE session_id=$1 AND proposal_id=$2 AND overlap_group_id IS NULL`,
                [session.id, proposal.proposalId, proposal.overlapGroupId],
              );
            }
          }
          return { ...analysis, proposals };
        });
        return { analysis: recordedAnalysis };
      } catch (error) {
        request.log.error({ err: error }, "Stocktake photo analysis failed");
        throw apiError(502, "Stocktake photo analysis failed");
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/stocktakes/:sessionId/resolve-photo-barcode",
    async (request) => {
      const access = accessFor(request);
      const parsed = resolveStocktakePhotoBarcodeRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake barcode request");
      await requireOpenStocktake(db, access.householdId, request.params.sessionId, apiError);
      const stocktake = await loadStocktake(db, access.householdId, request.params.sessionId);
      const observationRows = await loadStocktakeAnalysisObservations(
        db,
        access.householdId,
        request.params.sessionId,
      );
      const analysisInput = {
        sessionId: stocktake.id,
        locationScope: stocktake.locationScope,
        items: stocktake.items,
        observations: observationRows.map((observation) => ({
          id: observation.client_observation_id,
          viewType: observation.view_type,
          contentType: observation.content_type,
          capturedAt: normalizedOptionalTimestamp(observation.captured_at),
          image: Buffer.alloc(0),
        })),
      };

      let barcode: string;
      try {
        barcode = globalGtin(parsed.data.barcode, parsed.data.barcodeType);
      } catch (error) {
        throw apiError(400, error instanceof Error ? error.message : "Invalid barcode");
      }

      let resolved;
      try {
        const validated = validateStocktakePhotoAnalysis(analysisInput, parsed.data.analysis);
        resolved = resolveStocktakePhotoBarcodeFollowUp(validated, {
          requestId: parsed.data.requestId,
          proposalId: parsed.data.proposalId,
          barcode,
        });
      } catch (error) {
        throw apiError(409, error instanceof Error ? error.message : "Stocktake barcode follow-up could not be resolved");
      }

      const analysis = await enrichStocktakePhotoAnalysisProducts(
        analysisInput,
        resolved,
        async (resolvedBarcode) => (
          await lookupExactOpenFoodFactsProduct(db, resolvedBarcode)
        ).persistedProduct?.id,
      );
      return { analysis };
    },
  );

  app.patch<{ Params: { sessionId: string; itemId: string } }>(
    "/stocktakes/:sessionId/items/:itemId",
    async (request) => {
      const access = accessFor(request);
      const parsed = updateStocktakeItemRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake item request");
      const body = parsed.data;
      const storageOperationId = operationStorageId(access.householdId, body.operationId);
      const hash = payloadHash({
        kind: "stocktake_item_update",
        sessionId: request.params.sessionId,
        itemId: request.params.itemId,
        action: body.action,
        ...(body.action === "count" ? { countedRemaining: body.countedRemaining } : {}),
        expectedState: body.expectedState,
        ...(body.expectedState === "counted" ? { expectedCountedRemaining: body.expectedCountedRemaining } : {}),
      });
      const result = await db.transaction(async (tx) => {
        await lockOperationKey(tx, storageOperationId);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
        if (prior) return prior;

        const sessionResult = await tx.query<{
          id: string;
          state: "open" | "applied" | "cancelled";
        } & Record<string, unknown>>(
          `SELECT id, state
             FROM stocktake_sessions
            WHERE household_id=$1 AND client_session_id=$2
            FOR UPDATE`,
          [access.householdId, request.params.sessionId],
        );
        const session = sessionResult.rows[0];
        if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
        if (session.state !== "open") throw apiError(409, "Applied stocktakes cannot be changed");

        const itemResult = await tx.query<{
          id: string;
          state: "unseen" | "counted" | "skipped";
          counted_quantity: number | string | null;
        } & Record<string, unknown>>(
          `SELECT id, state, counted_quantity
             FROM stocktake_items
            WHERE id=$1 AND session_id=$2`,
          [request.params.itemId, session.id],
        );
        const item = itemResult.rows[0];
        if (!item) throw apiError(404, `Stocktake item ${request.params.itemId} was not found`);
        const currentCountedRemaining = item.counted_quantity === null ? undefined : Number(item.counted_quantity);
        if (
          item.state !== body.expectedState
          || (body.expectedState === "counted" && currentCountedRemaining !== body.expectedCountedRemaining)
        ) {
          const current = item.state === "counted" ? `counted at ${currentCountedRemaining}` : item.state;
          const expected = body.expectedState === "counted" ? `counted at ${body.expectedCountedRemaining}` : body.expectedState;
          throw apiError(409, `Stocktake item changed from expected ${expected} to ${current}`);
        }

        const eventAt = body.eventAt ?? new Date().toISOString();
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'stocktake_item_update',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, eventAt],
        );

        if (body.action === "count") {
          await tx.query(
            `UPDATE stocktake_items
                SET state='counted', counted_quantity=$3, reviewed_by_member_id=$4, reviewed_at=$5
              WHERE id=$1 AND session_id=$2`,
            [request.params.itemId, session.id, body.countedRemaining, access.memberId, eventAt],
          );
        } else {
          await tx.query(
            `UPDATE stocktake_items
                SET state='skipped', counted_quantity=NULL, reviewed_by_member_id=$3, reviewed_at=$4
              WHERE id=$1 AND session_id=$2`,
            [request.params.itemId, session.id, access.memberId, eventAt],
          );
        }
        await tx.query("UPDATE stocktake_sessions SET updated_at=now() WHERE id=$1", [session.id]);
        const summary = {
          sessionId: request.params.sessionId,
          itemId: request.params.itemId,
          state: body.action === "count" ? "counted" : "skipped",
          ...(body.action === "count" ? { countedRemaining: body.countedRemaining } : {}),
        };
        await tx.query(
          `UPDATE operation_intents
              SET state='committed', result_json=$3::jsonb, updated_at=now()
            WHERE id=$1 AND household_id=$2`,
          [storageOperationId, access.householdId, JSON.stringify(summary)],
        );
        return summary;
      });
      return {
        result,
        stocktake: await loadStocktake(db, access.householdId, request.params.sessionId),
      };
    },
  );

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/cancel", async (request) => {
    const access = accessFor(request);
    await db.transaction(async (tx) => {
      const sessionResult = await tx.query<{
        id: string;
        state: "open" | "applied" | "cancelled";
      } & Record<string, unknown>>(
        `SELECT id, state
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2
          FOR UPDATE`,
        [access.householdId, request.params.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
      if (session.state === "applied") throw apiError(409, "Applied stocktakes cannot be cancelled");
      if (session.state === "cancelled") return;
      await tx.query(
        "UPDATE stocktake_sessions SET state='cancelled', updated_at=now() WHERE id=$1",
        [session.id],
      );
    });
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/apply", async (request) => {
    const access = accessFor(request);
    const parsed = applyStocktakeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake apply request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "stocktake_apply", sessionId: request.params.sessionId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const sessionResult = await tx.query<{
        id: string;
        state: "open" | "applied" | "cancelled";
      } & Record<string, unknown>>(
        `SELECT id, state
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2
          FOR UPDATE`,
        [access.householdId, request.params.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
      if (session.state !== "open") throw apiError(409, "Stocktake has already been applied");

      const itemResult = await tx.query<{
        id: string;
        lot_id: string;
        expected_quantity: number | string;
        counted_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        remaining_quantity: number | string;
        current_unit: "piece" | "g" | "ml";
        location: string | null;
        current_location: string | null;
      } & Record<string, unknown>>(
        `SELECT i.id, i.lot_id, i.expected_quantity, i.counted_quantity, i.normalized_unit,
                i.location, l.remaining_quantity, l.normalized_unit AS current_unit,
                l.location AS current_location
           FROM stocktake_items i
           JOIN stock_lots l ON l.id=i.lot_id AND l.household_id=$2
          WHERE i.session_id=$1 AND i.state='counted'
          ORDER BY i.id
          FOR UPDATE`,
        [session.id, access.householdId],
      );

      const conflicts = itemResult.rows.filter((item) =>
        item.current_unit !== item.normalized_unit
        || Number(item.remaining_quantity) !== Number(item.expected_quantity)
        || item.current_location !== item.location);
      if (conflicts.length > 0) {
        const details = conflicts
          .map((item) => `${item.lot_id} expected ${Number(item.expected_quantity)} ${item.normalized_unit} at ${item.location ?? "unassigned"}, current ${Number(item.remaining_quantity)} ${item.current_unit} at ${item.current_location ?? "unassigned"}`)
          .join("; ");
        throw apiError(409, `Stocktake snapshot is stale: ${details}`);
      }

      const foundItems = await tx.query<{
        id: string;
        source_proposal_id: string;
        display_name: string;
        product_id: string | null;
        counted_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        location: string | null;
        evidence_observation_ids: string[];
      } & Record<string, unknown>>(
        `SELECT id, source_proposal_id, display_name, product_id, counted_quantity, normalized_unit,
                location, evidence_observation_ids
           FROM stocktake_found_items
          WHERE session_id=$1 AND household_id=$2 AND removed_at IS NULL
          ORDER BY created_at, id`,
        [session.id, access.householdId],
      );

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'stocktake_apply',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );

      const corrections: Array<{
        movementId: string;
        lotId: string;
        previousRemaining: number;
        remaining: number;
        unit: "piece" | "g" | "ml";
      }> = [];
      for (const [index, item] of itemResult.rows.entries()) {
        const previousRemaining = Number(item.expected_quantity);
        const correctedRemaining = Number(item.counted_quantity);
        if (correctedRemaining === previousRemaining) continue;
        const delta = correctedRemaining - previousRemaining;
        await tx.query(
          `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
          [item.lot_id, access.householdId, correctedRemaining],
        );
        const movementId = `${storageOperationId}:movement:${index + 1}`;
        await tx.query(
          `INSERT INTO stock_movements
            (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
           VALUES($1,$2,$3,'correction',$4,$5,$6,$7,$8::jsonb)`,
          [
            movementId,
            access.householdId,
            storageOperationId,
            item.lot_id,
            Math.abs(delta),
            item.normalized_unit,
            eventAt,
            JSON.stringify({
              delta,
              previousRemaining,
              correctedRemaining,
              stocktakeSessionId: request.params.sessionId,
              stocktakeItemId: item.id,
            }),
          ],
        );
        corrections.push({
          movementId,
          lotId: item.lot_id,
          previousRemaining,
          remaining: correctedRemaining,
          unit: item.normalized_unit,
        });
      }

      for (const [index, item] of foundItems.rows.entries()) {
        const amount = Number(item.counted_quantity);
        const productId = item.product_id
          ?? householdScopedId("product", access.householdId, item.id);
        if (!item.product_id) {
          await tx.query(
            `INSERT INTO products(id, kind, display_name, owner_household_id)
             VALUES($1,'generic',$2,$3)`,
            [productId, item.display_name, access.householdId],
          );
        }
        const lotId = householdScopedId("stocktake-found-lot", access.householdId, item.id);
        await tx.query(
          `INSERT INTO stock_lots
            (id, household_id, product_id, acquired_quantity, remaining_quantity, normalized_unit, location)
           VALUES($1,$2,$3,$4,$4,$5,$6)`,
          [lotId, access.householdId, productId, amount, item.normalized_unit, item.location],
        );
        const movementId = `${storageOperationId}:found:${index + 1}`;
        await tx.query(
          `INSERT INTO stock_movements
            (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
           VALUES($1,$2,$3,'correction',$4,$5,$6,$7,$8::jsonb)`,
          [movementId, access.householdId, storageOperationId, lotId, amount,
            item.normalized_unit, eventAt, JSON.stringify({
              delta: amount,
              previousRemaining: 0,
              correctedRemaining: amount,
              source: "stocktake_found",
              stocktakeSessionId: request.params.sessionId,
              stocktakeFoundItemId: item.id,
              sourceProposalId: item.source_proposal_id,
              evidenceObservationIds: item.evidence_observation_ids,
            })],
        );
        corrections.push({ movementId, lotId, previousRemaining: 0, remaining: amount, unit: item.normalized_unit });
      }

      const summary = { sessionId: request.params.sessionId, corrections };
      await tx.query(
        `UPDATE stocktake_sessions
            SET state='applied', updated_at=now(), applied_by_member_id=$2, applied_at=now(), apply_operation_id=$3
          WHERE id=$1`,
        [session.id, access.memberId, storageOperationId],
      );
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });

    return {
      result,
      stocktake: await loadStocktake(db, access.householdId, request.params.sessionId),
      pantry: await loadPantry(db, access.householdId),
    };
  });

}
