import type { DatabaseSession } from "../db/client.js";

interface StocktakeSessionRow extends Record<string, unknown> {
  id: string;
  client_session_id: string;
  location_scope: string | null;
  state: "open" | "applied" | "cancelled";
  created_at: string | Date;
  applied_at: string | Date | null;
}

interface StocktakeItemRow extends Record<string, unknown> {
  id: string;
  lot_id: string;
  product_id: string;
  display_name: string;
  expected_quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  location: string | null;
  state: "unseen" | "counted" | "skipped";
  counted_quantity: number | string | null;
}

interface StocktakeObservationRow extends Record<string, unknown> {
  client_observation_id: string;
  view_type: "overview" | "perspective" | "package" | "barcode" | "label";
  content_type: "image/png" | "image/jpeg";
  size_bytes: number | string;
  captured_at: string | Date | null;
  created_at: string | Date;
}

interface StocktakeFoundItemRow extends Record<string, unknown> {
  id: string;
  client_item_id: string;
  source_proposal_id: string;
  overlap_group_id: string | null;
  display_name: string;
  product_id: string | null;
  counted_quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  location: string | null;
  evidence_observation_ids: string[];
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function loadStocktake(
  db: DatabaseSession,
  householdId: string,
  clientSessionId: string,
) {
  const sessionResult = await db.query<StocktakeSessionRow>(
    `SELECT id, client_session_id, location_scope, state, created_at, applied_at
       FROM stocktake_sessions
      WHERE household_id=$1 AND client_session_id=$2`,
    [householdId, clientSessionId],
  );
  const session = sessionResult.rows[0];
  if (!session) throw apiError(404, `Stocktake ${clientSessionId} was not found`);

  const itemResult = await db.query<StocktakeItemRow>(
    `SELECT i.id, i.lot_id, i.product_id, p.display_name, i.expected_quantity,
            i.normalized_unit, i.location, i.state, i.counted_quantity
       FROM stocktake_items i
       JOIN products p ON p.id=i.product_id
      WHERE i.session_id=$1
      ORDER BY p.display_name, i.id`,
    [session.id],
  );
  const observationResult = await db.query<StocktakeObservationRow>(
    `SELECT client_observation_id, view_type, content_type, size_bytes, captured_at, created_at
       FROM stocktake_observations
      WHERE session_id=$1
      ORDER BY created_at, id`,
    [session.id],
  );
  const foundResult = await db.query<StocktakeFoundItemRow>(
    `SELECT id, client_item_id, source_proposal_id, overlap_group_id, display_name, product_id, counted_quantity,
            normalized_unit, location, evidence_observation_ids
       FROM stocktake_found_items
      WHERE session_id=$1 AND household_id=$2 AND removed_at IS NULL
      ORDER BY created_at, id`,
    [session.id, householdId],
  );
  return {
    id: session.client_session_id,
    locationScope: session.location_scope ?? undefined,
    state: session.state,
    createdAt: iso(session.created_at),
    appliedAt: session.applied_at ? iso(session.applied_at) : undefined,
    items: itemResult.rows.map((item) => ({
      id: item.id,
      lotId: item.lot_id,
      productId: item.product_id,
      displayName: item.display_name,
      expectedRemaining: Number(item.expected_quantity),
      unit: item.normalized_unit,
      location: item.location ?? undefined,
      state: item.state,
      countedRemaining: item.counted_quantity === null ? undefined : Number(item.counted_quantity),
    })),
    foundItems: foundResult.rows.map((item) => ({
      id: item.id,
      clientItemId: item.client_item_id,
      sourceProposalId: item.source_proposal_id,
      ...(item.overlap_group_id ? { overlapGroupId: item.overlap_group_id } : {}),
      displayName: item.display_name,
      ...(item.product_id ? { productId: item.product_id } : {}),
      countedQuantity: Number(item.counted_quantity),
      unit: item.normalized_unit,
      ...(item.location ? { location: item.location } : {}),
      evidenceObservationIds: item.evidence_observation_ids,
    })),
    observations: observationResult.rows.map((observation) => ({
      id: observation.client_observation_id,
      viewType: observation.view_type,
      contentType: observation.content_type,
      sizeBytes: Number(observation.size_bytes),
      capturedAt: observation.captured_at ? iso(observation.captured_at) : undefined,
      createdAt: iso(observation.created_at),
    })),
  };
}

export async function loadOpenStocktake(db: DatabaseSession, householdId: string) {
  const result = await db.query<{ client_session_id: string } & Record<string, unknown>>(
    `SELECT client_session_id
       FROM stocktake_sessions
      WHERE household_id=$1 AND state='open'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [householdId],
  );
  const row = result.rows[0];
  return row ? loadStocktake(db, householdId, row.client_session_id) : undefined;
}
