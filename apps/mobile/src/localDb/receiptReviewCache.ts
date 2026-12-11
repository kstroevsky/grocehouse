import type { SQLiteDatabase } from "expo-sqlite";
import { receiptDraftSchema } from "@groceries/contracts";
import type { ReviewDraft } from "../api";
import type { AccessContext } from "../household/accessContext";

function parseReviewDraft(value: unknown): ReviewDraft | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ReviewDraft>;
  if (!receiptDraftSchema.safeParse(candidate).success
    || typeof candidate.status !== "string"
    || candidate.status === "confirmed"
    || typeof candidate.reviewRevision !== "number"
    || !Number.isSafeInteger(candidate.reviewRevision)
    || candidate.reviewRevision < 0
    || typeof candidate.productMatchRevision !== "number"
    || !Number.isSafeInteger(candidate.productMatchRevision)
    || candidate.productMatchRevision < 0) return null;
  return candidate as ReviewDraft;
}

export async function saveReceiptReviewSnapshot(
  db: SQLiteDatabase,
  access: AccessContext,
  draft: ReviewDraft,
): Promise<void> {
  const validated = parseReviewDraft(draft);
  if (!validated) return;

  await db.runAsync(
    `INSERT INTO receipt_review_cache(
       household_id,member_id,draft_id,payload_json,review_revision,product_match_revision,updated_at
     ) VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(household_id,member_id,draft_id) DO UPDATE SET
       payload_json=excluded.payload_json,
       review_revision=excluded.review_revision,
       product_match_revision=excluded.product_match_revision,
       updated_at=excluded.updated_at
     WHERE excluded.review_revision >= receipt_review_cache.review_revision
       AND excluded.product_match_revision >= receipt_review_cache.product_match_revision`,
    access.householdId,
    access.memberId,
    validated.id,
    JSON.stringify(validated),
    validated.reviewRevision,
    validated.productMatchRevision,
    new Date().toISOString(),
  );
}

export async function readReceiptReviewSnapshot(
  db: SQLiteDatabase,
  access: AccessContext,
  draftId: string,
): Promise<ReviewDraft | null> {
  const row = await db.getFirstAsync<{
    payload_json: string;
    review_revision: number;
    product_match_revision: number;
  }>(
    `SELECT payload_json,review_revision,product_match_revision
       FROM receipt_review_cache
      WHERE household_id=? AND member_id=? AND draft_id=?`,
    access.householdId, access.memberId, draftId,
  );
  if (!row) return null;

  try {
    const parsed = parseReviewDraft(JSON.parse(row.payload_json));
    if (parsed?.id !== draftId
      || parsed.reviewRevision !== row.review_revision
      || parsed.productMatchRevision !== row.product_match_revision) return null;
    return parsed;
  } catch {
    return null;
  }
}
