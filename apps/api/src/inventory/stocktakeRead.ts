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
