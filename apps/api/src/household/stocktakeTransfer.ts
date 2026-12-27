import { addStocktakeFoundItemRequestSchema } from "@groceries/contracts";
import { z } from "zod";
import { householdScopedId } from "./accessContext.js";
import type { DatabaseSession } from "../db/client.js";
import type { HouseholdBackupRow } from "./householdBackup.js";

const fields = addStocktakeFoundItemRequestSchema.shape;
const session = z.string().min(1);
const group = fields.overlapGroupId.unwrap().nullable();
const timestamp = z.iso.datetime({ offset: true });
const proposal = z.strictObject({
  session_id: session,
  proposal_id: fields.sourceProposalId,
  overlap_group_id: group,
});
const found = z.strictObject({
  id: z.string(),
  household_id: z.string(),
  session_id: session,
  client_item_id: fields.clientItemId,
  source_proposal_id: fields.sourceProposalId,
  overlap_group_id: group,
  display_name: fields.displayName,
  product_id: fields.productId.unwrap().nullable(),
  counted_quantity: fields.countedQuantity,
  normalized_unit: fields.unit,
  location: fields.location.unwrap().nullable(),
  evidence_observation_ids: fields.evidenceObservationIds,
  removed_at: timestamp.nullable(),
  created_at: timestamp,
});

export const reviewTables = ["stocktake_photo_proposals", "stocktake_found_items"] as const;
export type ReviewTable = typeof reviewTables[number];
export const reviewColumns = {
  stocktake_photo_proposals: Object.keys(proposal.shape),
  stocktake_found_items: Object.keys(found.shape),
};

export function reviewSql(table: ReviewTable, count = false): string {
  const scope = table === "stocktake_photo_proposals"
    ? "session_id IN (SELECT id FROM stocktake_sessions WHERE household_id=$1)"
    : "household_id=$1";
  const from = `FROM ${table} WHERE ${scope}`;
  if (count) return `SELECT count(*)::text AS count ${from}`;
  const order = table === "stocktake_photo_proposals" ? "session_id,proposal_id" : "session_id,id";
  return `SELECT to_jsonb(r) AS data FROM (SELECT ${reviewColumns[table].join(",")} ${from} ORDER BY ${order}) r`;
}

function invalid(reason: string): never {
  throw new Error(`Invalid household transfer backup: stocktake review ${reason}`);
}

function key(sessionId: unknown, id: unknown) {
  return JSON.stringify([sessionId, id]);
}

// Streaming cannot retain every observation or product ID. Check references in
// the same snapshot. On restore also check bindings already on the destination.
export async function invalidReviewReferences(tx: DatabaseSession, householdId: string, sessions?: unknown[]) {
  const result = await tx.query(
    `SELECT 1 FROM stocktake_found_items f
      LEFT JOIN stocktake_sessions s ON s.id=f.session_id AND s.household_id=f.household_id
      LEFT JOIN products p ON p.id=f.product_id
      LEFT JOIN stocktake_photo_proposals b ON b.session_id=f.session_id AND b.proposal_id=f.source_proposal_id
     WHERE f.household_id=$1 ${sessions ? "AND f.session_id=ANY($2::text[])" : ""}
       AND (s.id IS NULL
         OR (f.product_id IS NOT NULL AND (p.id IS NULL OR p.owner_household_id<>$1))
         OR (f.removed_at IS NULL AND b.proposal_id IS NOT NULL AND b.overlap_group_id IS DISTINCT FROM f.overlap_group_id)
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(f.evidence_observation_ids) e(id)
            WHERE NOT EXISTS (SELECT 1 FROM stocktake_observations o WHERE o.household_id=$1
              AND o.session_id=f.session_id AND o.client_observation_id=e.id)
         ))
     LIMIT 1`,
    sessions ? [householdId, sessions] : [householdId],
  );
  return result.rows.length > 0;
}

function readProposal(raw: HouseholdBackupRow) {
  const row = proposal.safeParse(raw).data;
  if (!row || row.proposal_id !== raw.proposal_id || row.overlap_group_id !== raw.overlap_group_id) {
    invalid("proposal is invalid");
  }
  return row;
}

function readItem(raw: HouseholdBackupRow, householdId: string) {
  const row = found.safeParse(raw).data;
  if (!row || row.household_id !== householdId || row.product_id?.match(/^(ocr|fixture):/)
    || row.id !== householdScopedId("stocktake-found", householdId, `${row.session_id}:${row.client_item_id}`)
    || Object.entries(row).some(([field, value]) => typeof value === "string" && value !== raw[field])
    || row.evidence_observation_ids.some((id, i) => id !== (raw.evidence_observation_ids as string[])[i])) {
    invalid("item is invalid");
  }
  return row;
}

export function reviewStreamRow(table: ReviewTable, raw: HouseholdBackupRow, householdId: string) {
  if (table === "stocktake_photo_proposals") readProposal(raw);
  else readItem(raw, householdId);
  return raw;
}

export function validateStocktakeReview(
  householdId: string,
  tables: Record<string, unknown>,
  counts: Record<string, unknown>,
) {
  const proposals = tables.stocktake_photo_proposals;
  const items = tables.stocktake_found_items;
  if (!Array.isArray(proposals) || proposals.length !== counts.stocktake_photo_proposals
    || !Array.isArray(items) || items.length !== counts.stocktake_found_items) invalid("counts differ");
  // These dependencies have already passed the logical and observation decoders.
  const sessions = new Set((tables.stocktake_sessions as HouseholdBackupRow[]).map(r => r.id));
  const products = new Set((tables.products as HouseholdBackupRow[]).map(r => r.id));
  const evidence = new Set((tables.stocktake_observations as HouseholdBackupRow[])
    .map(r => key(r.session_id, r.client_observation_id)));
  const bindings = new Map<string, string | null>();
  for (const raw of proposals) {
    const row = readProposal(raw);
    if (!sessions.has(row.session_id)) invalid("proposal references a missing session");
    const id = key(row.session_id, row.proposal_id);
    if (bindings.has(id)) invalid("has duplicate proposals");
    bindings.set(id, row.overlap_group_id);
  }
  const ids = new Set<string>();
  const active = new Set<string>();
  const groups = new Set<string>();
  for (const raw of items) {
    const row = readItem(raw, householdId);
    if (!sessions.has(row.session_id) || (row.product_id !== null && !products.has(row.product_id))
      || row.evidence_observation_ids.some(id => !evidence.has(key(row.session_id, id)))) {
      invalid("item references a missing session, product or observation");
    }
    if (ids.has(row.id)) invalid("has duplicate items");
    ids.add(row.id);
    // Removed drafts retain their original group. Pre-031 drafts can lack a binding.
    if (row.removed_at !== null) continue;
    const id = key(row.session_id, row.source_proposal_id);
    if (bindings.has(id) && bindings.get(id) !== row.overlap_group_id) invalid("binding differs");
    const overlap = key(row.session_id, row.overlap_group_id);
    if (active.has(id) || (row.overlap_group_id && groups.has(overlap))) invalid("counts an item twice");
    active.add(id);
    groups.add(overlap);
  }
  return {
    stocktake_photo_proposals: proposals as HouseholdBackupRow[],
    stocktake_found_items: items as HouseholdBackupRow[],
  };
}
