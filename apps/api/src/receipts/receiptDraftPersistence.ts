import { createHash } from "node:crypto";
import type { CreateFixtureDraftRequest, CreateManualReceiptDraftRequest } from "@groceries/contracts";
import {
  evaluateReceiptIntegrity,
  type PriceBasis,
  type ReceiptDraft,
  type ReceiptLineCandidate,
} from "@groceries/domain";
import type { Database, DatabaseSession } from "../db/client.js";
import type { ReceiptMediaStore } from "./receiptMediaStore.js";
import {
  normalizeProductAliasLabel,
  provisionalProductId,
  normalizeRetailerScope,
  resolveProductAliasesWithStats,
  suggestReceiptAliases,
} from "../products/productAliases.js";
import {
  type AccessContext,
  householdScopedId,
  operationStorageId,
  LEGACY_HOUSEHOLD_ID,
} from "../household/accessContext.js";

import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";

type FixtureReceipts = Readonly<Record<"edeka" | "kaufland", ReceiptDraft>>;

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function jsonValue<T>(value: T | string | null): T | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as T;
  }
}

interface DraftRow extends Record<string, unknown> {
  id: string;
  store_name: string;
  purchased_at: string | Date;
  currency: "EUR";
  printed_total_minor: number | string | null;
  parser_provider: string;
  parser_version: string;
  status: string;
  review_revision: number | string;
  product_match_revision: number | string;
  product_matches_reviewed_revision: number | string;
  duplicate_review_state: "clear" | "needs_review" | "same_purchase" | "distinct_purchase";
  duplicate_match_draft_id: string | null;
  duplicate_match_reason: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity" | null;
}

interface CandidateRow extends Record<string, unknown> {
  id: string;
  sequence: number | string;
  raw_text: string;
  role: ReceiptLineCandidate["role"];
  paid_minor: number | string;
  currency: "EUR";
  acquisition_quantity: number | string | null;
  acquisition_unit: ReceiptLineCandidate["acquisitionQuantity"] extends { unit: infer U } ? U : never;
  package_quantity: number | string | null;
  package_unit: ReceiptLineCandidate["packageQuantity"] extends { unit: infer U } ? U : never;
  explicit_count: number | string | null;
  product_id: string | null;
  price_basis_json: PriceBasis | string | null;
  confidence: number | string | null;
  source_region: ReceiptLineCandidate["sourceRegion"] | string | null;
  product_resolution: ReceiptLineCandidate["productResolution"] | null;
  confirmation_state: "pending" | "confirmed";
}

export function scopeProvisionalProductId(householdId: string, productId: string | undefined): string | undefined {
  if (!productId || householdId === LEGACY_HOUSEHOLD_ID) return productId;
  if (productId.startsWith("ocr:")) {
    return householdScopedId("ocr", householdId, productId.slice("ocr:".length));
  }
  if (productId.startsWith("fixture:")) {
    return householdScopedId("fixture", householdId, productId.slice("fixture:".length));
  }
  return productId;
}

function scopeProvisionalProducts(householdId: string, lines: ReceiptLineCandidate[]): ReceiptLineCandidate[] {
  return lines.map((line) => ({
    ...line,
    productId: scopeProvisionalProductId(householdId, line.productId),
  }));
}

function candidateStorageId(householdId: string, intakeId: string, lineId: string): string {
  return householdScopedId("candidate", householdId, `${intakeId}:${lineId}`);
}

export async function loadDraft(
  db: DatabaseSession,
  draftId: string,
  householdId: string,
): Promise<ReceiptDraft & { status: string }> {
  const draftResult = await db.query<DraftRow>(
    `SELECT id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status,
            review_revision,
            product_match_revision, product_matches_reviewed_revision,
            duplicate_review_state, duplicate_match_draft_id, duplicate_match_reason
       FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
    [draftId, householdId],
  );
  const row = draftResult.rows[0];
  if (!row) throw apiError(404, `Receipt draft ${draftId} was not found`);

  const lineResult = await db.query<CandidateRow>(
    `SELECT id, sequence, raw_text, role, paid_minor, currency,
            acquisition_quantity, acquisition_unit, package_quantity, package_unit,
            explicit_count, product_id, price_basis_json, confidence, source_region, product_resolution,
            confirmation_state
       FROM receipt_line_candidates
      WHERE draft_id=$1
      ORDER BY sequence`,
    [draftId],
  );

  const draft: ReceiptDraft & { status: string } = {
    id: row.id,
    storeName: row.store_name,
    purchasedAt: iso(row.purchased_at),
    currency: row.currency,
    printedTotal: row.printed_total_minor === null
      ? null
      : { minor: Number(row.printed_total_minor), currency: row.currency },
    parser: { provider: row.parser_provider, version: row.parser_version },
    status: row.status,
    reviewRevision: Number(row.review_revision),
    productMatchRevision: Number(row.product_match_revision),
    productMatchesReviewedRevision: Number(row.product_matches_reviewed_revision),
    duplicateReview: {
      state: row.duplicate_review_state,
      ...(row.duplicate_match_draft_id ? { matchedDraftId: row.duplicate_match_draft_id } : {}),
      ...(row.duplicate_match_reason ? { reason: row.duplicate_match_reason } : {}),
    },
    lines: lineResult.rows.map((line) => ({
      id: line.id,
      sequence: Number(line.sequence),
      rawText: line.raw_text,
      role: line.role,
      paidAmount: { minor: Number(line.paid_minor), currency: line.currency },
      acquisitionQuantity: line.acquisition_quantity === null || !line.acquisition_unit
        ? undefined
        : { value: Number(line.acquisition_quantity), unit: line.acquisition_unit },
      packageQuantity: line.package_quantity === null || !line.package_unit
        ? undefined
        : { value: Number(line.package_quantity), unit: line.package_unit },
      explicitCount: line.explicit_count === null ? undefined : Number(line.explicit_count),
      productId: line.product_id ?? undefined,
      productResolution: line.product_resolution ?? undefined,
      confirmationState: line.confirmation_state,
      priceBasis: jsonValue<PriceBasis>(line.price_basis_json),
      confidence: line.confidence === null ? undefined : Number(line.confidence),
      sourceRegion: jsonValue<ReceiptLineCandidate["sourceRegion"]>(line.source_region),
    })),
  };
  if (draft.parser.provider === "android-mlkit-latin" && draft.status !== "confirmed") {
    await suggestReceiptAliases(db, householdId, draft.storeName, draft.lines);
  }
  draft.integrityChecks = evaluateReceiptIntegrity(draft);
  return draft;
}

interface ReceiptImportIdentity {
  sourceSha256: string;
  fiscalIdentityKey?: string;
  retailerIdentityKey: string;
  contentFingerprint: string;
}

function buildReceiptImportIdentity(draft: ReceiptDraft, sourceSha256: string): ReceiptImportIdentity {
  const retailerIdentityKey = [
    normalizeRetailerScope(draft.storeName),
    draft.purchasedAt,
    draft.currency,
    draft.printedTotal?.minor ?? `missing:${sourceSha256}`,
  ].join("|");
  const contentFingerprint = createHash("sha256").update(JSON.stringify({
    retailerIdentityKey,
    lines: [...draft.lines]
      .sort((a, b) => a.sequence - b.sequence)
      .map((line) => ({
        role: line.role,
        paidMinor: line.paidAmount.minor,
        rawText: normalizeProductAliasLabel(line.rawText),
      })),
  })).digest("hex");
  return { sourceSha256, retailerIdentityKey, contentFingerprint };
}

async function findDuplicateReceipt(
  db: DatabaseSession,
  householdId: string,
  identity: ReceiptImportIdentity,
  excludedDraftId?: string,
): Promise<{ draftId: string; reason: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity" } | undefined> {
  const result = await db.query<{
    draft_id: string;
    reason: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity";
  } & Record<string, unknown>>(
    `SELECT draft_id,
            CASE
              WHEN $1::text IS NOT NULL AND fiscal_identity_key=$1 THEN 'fiscal_identity'
              WHEN source_sha256=$2 THEN 'source_hash'
              WHEN content_fingerprint=$3 THEN 'content_fingerprint'
              ELSE 'retailer_time_total'
            END AS reason
       FROM receipt_import_identities
      WHERE household_id=$5
        AND ($6::text IS NULL OR draft_id <> $6::text)
        AND (($1::text IS NOT NULL AND fiscal_identity_key=$1)
         OR source_sha256=$2
         OR content_fingerprint=$3
         OR retailer_identity_key=$4)
      ORDER BY CASE
        WHEN $1::text IS NOT NULL AND fiscal_identity_key=$1 THEN 1
        WHEN source_sha256=$2 THEN 2
        WHEN content_fingerprint=$3 THEN 3
        ELSE 4
      END, created_at ASC
      LIMIT 1`,
    [
      identity.fiscalIdentityKey ?? null,
      identity.sourceSha256,
      identity.contentFingerprint,
      identity.retailerIdentityKey,
      householdId,
      excludedDraftId ?? null,
    ],
  );
  const row = result.rows[0];
  return row ? { draftId: row.draft_id, reason: row.reason } : undefined;
}

async function saveReceiptImportIdentity(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
  identity: ReceiptImportIdentity,
): Promise<void> {
  await db.query(
    `INSERT INTO receipt_import_identities
      (draft_id, household_id, source_sha256, fiscal_identity_key, retailer_identity_key, content_fingerprint)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [
      draftId,
      householdId,
      identity.sourceSha256,
      identity.fiscalIdentityKey ?? null,
      identity.retailerIdentityKey,
      identity.contentFingerprint,
    ],
  );
}

/** Keep duplicate matching aligned with a corrected purchase date. */
export async function refreshReceiptImportIdentityAfterDateEdit(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
): Promise<void> {
  const stored = await db.query<{ source_sha256: string; fiscal_identity_key: string | null }>(
    `SELECT source_sha256, fiscal_identity_key FROM receipt_import_identities
      WHERE draft_id=$1 AND household_id=$2 FOR UPDATE`,
    [draftId, householdId],
  );
  const row = stored.rows[0];
  if (!row) return;

  const draft = await loadDraft(db, draftId, householdId);
  const identity = {
    ...buildReceiptImportIdentity(draft, row.source_sha256),
    fiscalIdentityKey: row.fiscal_identity_key ?? undefined,
  };
  await db.query(
    `UPDATE receipt_import_identities
       SET retailer_identity_key=$1, content_fingerprint=$2
     WHERE draft_id=$3 AND household_id=$4`,
    [identity.retailerIdentityKey, identity.contentFingerprint, draftId, householdId],
  );

  const duplicate = await findDuplicateReceipt(db, householdId, identity, draftId);
  await db.query(
    `UPDATE receipt_drafts
       SET duplicate_review_state=$1, duplicate_match_draft_id=$2, duplicate_match_reason=$3
     WHERE id=$4 AND household_id=$5`,
    [duplicate ? "needs_review" : "clear", duplicate?.draftId ?? null, duplicate?.reason ?? null, draftId, householdId],
  );

  // Other unconfirmed drafts may have matched this receipt using its previous date.
  const referencingDrafts = await db.query<{ id: string; source_sha256: string; fiscal_identity_key: string | null }>(
    `SELECT d.id, i.source_sha256, i.fiscal_identity_key
       FROM receipt_drafts d
       JOIN receipt_import_identities i ON i.draft_id=d.id AND i.household_id=d.household_id
      WHERE d.household_id=$1 AND d.duplicate_match_draft_id=$2 AND d.status <> 'confirmed'
      ORDER BY d.id FOR UPDATE OF d`,
    [householdId, draftId],
  );
  for (const referencing of referencingDrafts.rows) {
    const referencedDraft = await loadDraft(db, referencing.id, householdId);
    const referencedIdentity = {
      ...buildReceiptImportIdentity(referencedDraft, referencing.source_sha256),
      fiscalIdentityKey: referencing.fiscal_identity_key ?? undefined,
    };
    const candidate = await findDuplicateReceipt(db, householdId, referencedIdentity, referencing.id);
    await db.query(
      `UPDATE receipt_drafts
          SET duplicate_review_state=$1, duplicate_match_draft_id=$2, duplicate_match_reason=$3,
              review_revision=review_revision+1
        WHERE id=$4 AND household_id=$5`,
      [candidate ? "needs_review" : "clear", candidate?.draftId ?? null, candidate?.reason ?? null,
        referencing.id, householdId],
    );
  }
}

async function initializeMatchingMetrics(
  tx: DatabaseSession,
  householdId: string,
  draftId: string,
  storeName: string,
  lines: ReceiptLineCandidate[],
  repeatAliasEligible: number,
  repeatAliasHits: number,
): Promise<void> {
  const stockLines = lines.filter((line) => line.role === "stock");
  await tx.query(
    `INSERT INTO matching_session_metrics
      (receipt_draft_id, household_id, retailer_scope, eligible_stock_line_count, repeat_alias_eligible_count,
       repeat_alias_hit_count, automatic_preselection_count, review_started_at)
     VALUES($1,$2,$3,$4,$5,$6,$6,now())
     ON CONFLICT(receipt_draft_id) DO NOTHING`,
    [draftId, householdId, normalizeRetailerScope(storeName), stockLines.length, repeatAliasEligible, repeatAliasHits],
  );
}

export async function persistExtractedImageDraft(
  tx: DatabaseSession,
  access: AccessContext,
  intakeId: string,
  sourceId: string,
  sourceSha256: string,
  extracted: ReceiptDraft,
  sourceKind: "image" | "manual-entry" | "manual-recovery" = "image",
): Promise<void> {
  const independentManual = sourceKind === "manual-entry";
  const draftId = householdScopedId(independentManual ? "manual-draft" : "draft", access.householdId, intakeId);
  if (extracted.id !== draftId) throw new Error("Receipt extractor returned an unexpected draft identity");

  const alreadyCreated = await tx.query<{ id: string } & Record<string, unknown>>(
    `SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
    [draftId, access.householdId],
  );
  if (alreadyCreated.rows.length > 0) return;

  const aliasResolution = await resolveProductAliasesWithStats(
    tx,
    extracted.storeName,
    extracted.lines,
    access.householdId,
  );
  const resolvedLines = scopeProvisionalProducts(access.householdId, aliasResolution.lines);
  const importIdentity = buildReceiptImportIdentity(extracted, sourceSha256);
  const duplicate = await findDuplicateReceipt(tx, access.householdId, importIdentity);
  await tx.query(
    `INSERT INTO receipt_drafts
      (id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status,
       duplicate_review_state, duplicate_match_draft_id, duplicate_match_reason)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'needs_review',$10,$11,$12)`,
    [
      draftId,
      access.householdId,
      sourceId,
      extracted.storeName,
      extracted.purchasedAt,
      extracted.currency,
      extracted.printedTotal?.minor ?? null,
      extracted.parser.provider,
      extracted.parser.version,
      duplicate ? "needs_review" : "clear",
      duplicate?.draftId ?? null,
      duplicate?.reason ?? null,
    ],
  );
  await saveReceiptImportIdentity(tx, access.householdId, draftId, importIdentity);
  for (const line of resolvedLines) {
    await tx.query(
      `INSERT INTO receipt_line_candidates
        (id, draft_id, sequence, raw_text, role, paid_minor, currency,
         acquisition_quantity, acquisition_unit, package_quantity, package_unit,
         explicit_count, product_id, price_basis_json, confidence, source_region, product_resolution)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,$17)`,
      [
        independentManual
          ? householdScopedId("manual-candidate", access.householdId, `${intakeId}:${line.id}`)
          : candidateStorageId(access.householdId, intakeId, line.id),
        draftId,
        line.sequence,
        line.rawText,
        line.role,
        line.paidAmount.minor,
        line.paidAmount.currency,
        line.acquisitionQuantity?.value ?? null,
        line.acquisitionQuantity?.unit ?? null,
        line.packageQuantity?.value ?? null,
        line.packageQuantity?.unit ?? null,
        line.explicitCount ?? null,
        line.productId ?? null,
        line.priceBasis ? JSON.stringify(line.priceBasis) : null,
        line.confidence ?? null,
        line.sourceRegion ? JSON.stringify(line.sourceRegion) : null,
        line.productResolution ?? null,
      ],
    );
  }
  if (sourceKind === "image") {
    await initializeMatchingMetrics(
      tx,
      access.householdId,
      draftId,
      extracted.storeName,
      resolvedLines,
      aliasResolution.eligibleCount,
      aliasResolution.hitCount,
    );
  }
}

function buildManualDraft(
  draftId: string,
  evidence: Omit<CreateManualReceiptDraftRequest, "operationId">,
): ReceiptDraft {
  return {
    id: draftId,
    storeName: evidence.storeName,
    purchasedAt: new Date(evidence.purchasedAt).toISOString(),
    currency: "EUR",
    printedTotal: evidence.printedTotalMinor === null
      ? null
      : { minor: evidence.printedTotalMinor, currency: "EUR" },
    parser: { provider: "manual-entry", version: "1" },
    lines: evidence.lines.map((line, index) => {
      const paid = { minor: line.paidMinor, currency: "EUR" as const };
      const quantity = line.quantity;
      const priceBasis: PriceBasis = quantity.unit === "piece"
        ? { kind: "piece", paid, pieces: quantity.value }
        : { kind: quantity.unit === "g" || quantity.unit === "kg" ? "mass" : "volume", paid, quantity };
      return {
        id: String(index),
        sequence: index,
        rawText: line.label,
        role: "stock",
        paidAmount: paid,
        acquisitionQuantity: quantity,
        priceBasis,
        productId: provisionalProductId(evidence.storeName, line.label),
        confidence: 1,
      };
    }),
  };
}

export async function createManualReceiptDraft(
  db: Database,
  access: AccessContext,
  body: CreateManualReceiptDraftRequest,
): Promise<Record<string, unknown>> {
  const { operationId, ...evidence } = body;
  const purchasedAt = new Date(evidence.purchasedAt).toISOString();
  const normalizedEvidence = { ...evidence, purchasedAt };
  const hash = payloadHash({ kind: "receipt_manual_draft_create", evidence: normalizedEvidence });
  const storageId = operationStorageId(access.householdId, operationId);
  const draftId = householdScopedId("manual-draft", access.householdId, operationId);
  const sourceId = householdScopedId("manual-source", access.householdId, operationId);

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageId);
    const prior = await readExistingOperation(tx, access.householdId, operationId, hash);
    if (prior) return prior;

    const sourceSha256 = payloadHash(normalizedEvidence);
    await lockOperationKey(tx, `manual-receipt:${access.householdId}:${sourceSha256}`);
    const draft = buildManualDraft(draftId, normalizedEvidence);
    await tx.query(
      `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
       VALUES($1,$2,'manual-entry','Manual purchase',$3,now())`,
      [sourceId, access.householdId, sourceSha256],
    );
    await persistExtractedImageDraft(tx, access, operationId, sourceId, sourceSha256, draft, "manual-entry");
    const result = { draft: await loadDraft(tx, draftId, access.householdId) };
    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at, result_json)
       VALUES($1,$2,$3,'receipt_manual_draft_create',$4,'committed',now(),$5::jsonb)`,
      [storageId, access.householdId, operationId, hash, JSON.stringify(result)],
    );
    return result;
  });
}

export async function recoverFailedReceiptIntake(
  db: Database,
  mediaStore: ReceiptMediaStore,
  access: AccessContext,
  intakeId: string,
  body: CreateManualReceiptDraftRequest,
  recheckAccess: (tx: DatabaseSession) => Promise<AccessContext>,
): Promise<Record<string, unknown>> {
  const { operationId, ...evidence } = body;
  const normalizedEvidence = { ...evidence, purchasedAt: new Date(evidence.purchasedAt).toISOString() };
  const hash = payloadHash({ kind: "receipt_manual_intake_recover", intakeId, evidence: normalizedEvidence });
  const storageId = operationStorageId(access.householdId, operationId);

  async function loadSource(session: DatabaseSession, lock: boolean) {
    const result = await session.query<{
      id: string;
      draft_id: string;
      source_id: string;
      state: string;
      sha256: string;
      media_storage_key: string | null;
      media_size_bytes: number | string | null;
    } & Record<string, unknown>>(
      `SELECT i.id, i.draft_id, i.source_id, i.state, s.sha256, s.media_storage_key, s.media_size_bytes
         FROM receipt_intakes i
         JOIN receipt_sources s ON s.id=i.source_id AND s.household_id=i.household_id
        WHERE i.household_id=$1 AND i.client_intake_id=$2
        ${lock ? "FOR UPDATE OF i FOR SHARE OF s" : ""}`,
      [access.householdId, intakeId],
    );
    return result.rows[0];
  }

  // Drain the verifying stream before taking any database locks. A completed retry
  // can return the committed result even if the media store is now unavailable.
  const source = await loadSource(db, false);
  let verified = false;
  if (source?.state === "failed" && source.media_storage_key && Number(source.media_size_bytes) > 0) {
    try {
      const expected = Number(source.media_size_bytes);
      let received = 0;
      for await (const chunk of mediaStore.readStream(source.media_storage_key, source.sha256, expected)) {
        received += chunk.length;
      }
      verified = received === expected;
    } catch {
      // Check for a concurrent committed operation before reporting the media failure.
    }
  }

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageId);
    // Membership departures lock the household before revoking its sessions.
    // Follow that order after the media read, including for a committed replay.
    await tx.query("SELECT id FROM households WHERE id=$1 FOR KEY SHARE", [access.householdId]);
    const current = await recheckAccess(tx);
    if (current.householdId !== access.householdId || current.memberId !== access.memberId) {
      throw apiError(401, "Household access changed during manual recovery");
    }
    const prior = await readExistingOperation(tx, access.householdId, operationId, hash);
    if (prior) return prior;

    const intake = await loadSource(tx, true);
    if (!intake) throw apiError(404, "Receipt intake was not found");
    if (intake.state !== "failed") throw apiError(409, "Only a failed receipt intake can be recovered manually");
    if (!intake.media_storage_key) throw apiError(409, "Receipt intake has no retained source media");

    if (!source || source.state !== "failed" || source.id !== intake.id || source.draft_id !== intake.draft_id
      || source.source_id !== intake.source_id || source.sha256 !== intake.sha256
      || source.media_storage_key !== intake.media_storage_key || source.media_size_bytes !== intake.media_size_bytes) {
      throw apiError(409, "Receipt source changed during manual recovery");
    }
    if (!verified) throw apiError(503, "Retained receipt media is unavailable or failed integrity verification");

    const existing = await tx.query(`SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
      [intake.draft_id, access.householdId]);
    if (existing.rows.length > 0) throw apiError(409, "Receipt intake already has a review draft");

    const draft = buildManualDraft(intake.draft_id, normalizedEvidence);
    await persistExtractedImageDraft(tx, access, intakeId, intake.source_id, intake.sha256, draft, "manual-recovery");
    await tx.query(
      `UPDATE receipt_intakes
          SET state='completed', last_error=NULL, processing_owner=NULL,
              processing_started_at=NULL, updated_at=now(), completed_at=now()
        WHERE id=$1 AND household_id=$2`,
      [intake.id, access.householdId],
    );
    const result = { draft: await loadDraft(tx, intake.draft_id, access.householdId) };
    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at, result_json)
       VALUES($1,$2,$3,'receipt_manual_intake_recover',$4,'committed',now(),$5::jsonb)`,
      [storageId, access.householdId, operationId, hash, JSON.stringify(result)],
    );
    return result;
  });
}

export async function createDeterministicFixtureDraft(
  db: Database,
  access: AccessContext,
  fixtureReceipts: FixtureReceipts,
  body: CreateFixtureDraftRequest,
): Promise<ReceiptDraft> {
  const fixture = fixtureReceipts[body.fixtureId];
  const draftId = householdScopedId("draft", access.householdId, body.intakeId);
  const sourceId = householdScopedId("source", access.householdId, body.intakeId);

  await db.transaction(async (tx) => {
    const existing = await tx.query<{ id: string } & Record<string, unknown>>(
      `SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
      [draftId, access.householdId],
    );
    if (existing.rows.length > 0) return;
    const aliasResolution = await resolveProductAliasesWithStats(
      tx,
      fixture.storeName,
      fixture.lines,
      access.householdId,
    );
    const resolvedLines = scopeProvisionalProducts(access.householdId, aliasResolution.lines);

    const sourceFingerprint = createHash("sha256")
      .update(`${body.intakeId}:${body.fixtureId}:${body.originalName}`)
      .digest("hex");
    const importIdentity = buildReceiptImportIdentity(fixture, sourceFingerprint);
    const duplicate = await findDuplicateReceipt(tx, access.householdId, importIdentity);
    await tx.query(
      `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
       VALUES($1,$2,'fixture-reference',$3,$4,$5)`,
      [sourceId, access.householdId, body.originalName, sourceFingerprint, new Date().toISOString()],
    );
    await tx.query(
      `INSERT INTO receipt_drafts
        (id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status,
         duplicate_review_state, duplicate_match_draft_id, duplicate_match_reason)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'needs_review',$10,$11,$12)`,
      [
        draftId,
        access.householdId,
        sourceId,
        fixture.storeName,
        fixture.purchasedAt,
        fixture.currency,
        fixture.printedTotal!.minor,
        "deterministic-fixture",
        fixture.parser.version,
        duplicate ? "needs_review" : "clear",
        duplicate?.draftId ?? null,
        duplicate?.reason ?? null,
      ],
    );
    await saveReceiptImportIdentity(tx, access.householdId, draftId, importIdentity);
    for (const line of resolvedLines) {
      await tx.query(
        `INSERT INTO receipt_line_candidates
          (id, draft_id, sequence, raw_text, role, paid_minor, currency,
           acquisition_quantity, acquisition_unit, package_quantity, package_unit,
           explicit_count, product_id, price_basis_json, confidence, source_region, product_resolution)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,$17)`,
        [
          candidateStorageId(access.householdId, body.intakeId, line.id),
          draftId,
          line.sequence,
          line.rawText,
          line.role,
          line.paidAmount.minor,
          line.paidAmount.currency,
          line.acquisitionQuantity?.value ?? null,
          line.acquisitionQuantity?.unit ?? null,
          line.packageQuantity?.value ?? null,
          line.packageQuantity?.unit ?? null,
          line.explicitCount ?? null,
          line.productId ?? null,
          line.priceBasis ? JSON.stringify(line.priceBasis) : null,
          line.confidence ?? null,
          line.sourceRegion ? JSON.stringify(line.sourceRegion) : null,
          line.productResolution ?? null,
        ],
      );
    }
    await initializeMatchingMetrics(
      tx,
      access.householdId,
      draftId,
      fixture.storeName,
      resolvedLines,
      aliasResolution.eligibleCount,
      aliasResolution.hitCount,
    );
  });

  return loadDraft(db, draftId, access.householdId);
}
