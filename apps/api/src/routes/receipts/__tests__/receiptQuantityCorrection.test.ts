import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPreparationEvidenceSnapshot, scalePreparationEvidence } from "../../../preparations/preparationEvidence.js";
import { canonicalJson } from "../../../canonicalJson.js";
import { createHouseholdTransferPendingState } from "../../../household/householdTransferPendingState.js";
import { decodeHouseholdTransferBackup, exportHouseholdTransferBackup, householdTransferPendingState } from "../../../household/householdTransferBackup.js";
import { importHouseholdTransferBackup } from "../../../household/householdBackupImport.js";
import { createLocalReceiptMediaStore } from "../../../receipts/receiptMediaStore.js";
import type { FastifyInstance } from "fastify";
import type { ReceiptDraft, ReceiptLineCandidate } from "@groceries/domain";
import { createTestServer } from "../../../testing/testServer.js";

type Draft = ReceiptDraft & { status: string };
type CorrectionResult = {
  draft: Draft;
  previousQuantityEvidence: {
    lineId: string;
    acquisitionQuantity: ReceiptLineCandidate["acquisitionQuantity"] | null;
    packageQuantity: ReceiptLineCandidate["packageQuantity"] | null;
    explicitCount: number | null;
    priceBasis: ReceiptLineCandidate["priceBasis"] | null;
  };
};
const eventAt = "2026-12-03T08:30:00.000Z";

async function createDraft(app: FastifyInstance): Promise<Draft> {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/manual",
    payload: {
      operationId: "quantity-fixture-manual-create",
      storeName: "Quantity QA market",
      purchasedAt: eventAt,
      printedTotalMinor: 600,
      lines: [
        { label: "Yoghurt", quantity: { value: 1, unit: "piece" }, paidMinor: 200 },
        { label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 200 },
        { label: "Juice", quantity: { value: 1, unit: "piece" }, paidMinor: 200 },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: Draft }>().draft;
}

function patchQuantity(app: FastifyInstance, draft: Draft, lineId: string, operationId: string, correction: {
  acquisitionQuantity: { value: number; unit: string };
  packageQuantity: { value: number; unit: string } | null;
}) {
  return app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(lineId)}/quantity`,
    payload: { ...correction, operationId, reviewRevision: draft.reviewRevision, eventAt },
  });
}

function confirm(app: FastifyInstance, draft: Draft, operationId: string, lineIds?: string[]) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: { operationId, reviewRevision: draft.reviewRevision, productMatchRevision: draft.productMatchRevision, ...(lineIds ? { lineIds } : {}) },
  });
}

test("quantity correction guards replays and confirmation and preserves acquisition and price evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  const original = await createDraft(app);
  const [yoghurt, apples, juice] = original.lines;
  assert.ok(yoghurt && apples && juice);
  assert.equal(yoghurt.confidence, 1);
  const unchangedInitialCorrection = { acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null };
  const unchangedInitial = await patchQuantity(app, original, yoghurt.id, "quantity-unchanged-initial-001", unchangedInitialCorrection);
  assert.equal(unchangedInitial.statusCode, 200, unchangedInitial.body);
  const unchangedInitialResult = unchangedInitial.json<CorrectionResult>();
  assert.deepEqual(unchangedInitialResult.draft, original);
  assert.deepEqual(unchangedInitialResult.previousQuantityEvidence.acquisitionQuantity, yoghurt.acquisitionQuantity);
  assert.deepEqual(unchangedInitialResult.previousQuantityEvidence.packageQuantity, yoghurt.packageQuantity ?? null);
  assert.equal(unchangedInitialResult.previousQuantityEvidence.explicitCount, null);
  assert.deepEqual(unchangedInitialResult.previousQuantityEvidence.priceBasis, yoghurt.priceBasis);
  const unchangedInitialReplay = await patchQuantity(app, original, yoghurt.id, "quantity-unchanged-initial-001", unchangedInitialCorrection);
  assert.deepEqual(unchangedInitialReplay.json(), unchangedInitialResult);
  const changedInitialReplay = await patchQuantity(app, original, yoghurt.id, "quantity-unchanged-initial-001", {
    acquisitionQuantity: { value: 2, unit: "piece" },
    packageQuantity: null,
  });
  assert.equal(changedInitialReplay.statusCode, 409, changedInitialReplay.body);
  const packageCorrection = { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 500, unit: "g" } };
  const invalid = await patchQuantity(app, original, yoghurt.id, "quantity-invalid-001", { ...packageCorrection, acquisitionQuantity: { value: 2.5, unit: "piece" } });
  assert.equal(invalid.statusCode, 400, invalid.body);
  const first = await patchQuantity(app, original, yoghurt.id, "quantity-package-001", packageCorrection);
  assert.equal(first.statusCode, 200, first.body);
  const result = first.json<CorrectionResult>();
  const corrected = result.draft.lines.find(line => line.id === yoghurt.id)!;
  assert.deepEqual(corrected.acquisitionQuantity, packageCorrection.acquisitionQuantity);
  assert.deepEqual(corrected.packageQuantity, packageCorrection.packageQuantity);
  assert.equal(corrected.explicitCount, 2);
  assert.deepEqual(corrected.priceBasis, { kind: "package", paid: yoghurt.paidAmount, packages: 2 });
  for (const key of ["paidAmount", "rawText", "sourceRegion", "confidence"] as const) {
    assert.deepEqual(corrected[key], yoghurt[key], key);
  }
  assert.equal(result.draft.reviewRevision, original.reviewRevision! + 1);
  assert.equal(result.draft.productMatchRevision, original.productMatchRevision! + 1);
  assert.deepEqual(result.previousQuantityEvidence.acquisitionQuantity, yoghurt.acquisitionQuantity);
  assert.deepEqual(result.previousQuantityEvidence.priceBasis, yoghurt.priceBasis);
  const replay = await patchQuantity(app, original, yoghurt.id, "quantity-package-001", packageCorrection);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), result);
  const changedReplay = await patchQuantity(app, original, yoghurt.id, "quantity-package-001", { ...packageCorrection, acquisitionQuantity: { value: 3, unit: "piece" } });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);
  const unchanged = await patchQuantity(app, result.draft, yoghurt.id, "quantity-unchanged-001", packageCorrection);
  assert.equal(unchanged.statusCode, 200, unchanged.body);
  const unchangedResult = unchanged.json<CorrectionResult>();
  assert.deepEqual(unchangedResult.draft, result.draft);
  assert.deepEqual(unchangedResult.previousQuantityEvidence.acquisitionQuantity, corrected.acquisitionQuantity);
  assert.deepEqual(unchangedResult.previousQuantityEvidence.packageQuantity, corrected.packageQuantity);
  assert.deepEqual(unchangedResult.previousQuantityEvidence.priceBasis, corrected.priceBasis);
  const unchangedReplay = await patchQuantity(app, result.draft, yoghurt.id, "quantity-unchanged-001", packageCorrection);
  assert.deepEqual(unchangedReplay.json(), unchangedResult);
  const changedUnchangedReplay = await patchQuantity(app, result.draft, yoghurt.id, "quantity-unchanged-001", {
    ...packageCorrection,
    acquisitionQuantity: { value: 3, unit: "piece" },
  });
  assert.equal(changedUnchangedReplay.statusCode, 409, changedUnchangedReplay.body);
  const massCorrection = { acquisitionQuantity: { value: 0.75, unit: "kg" }, packageQuantity: null };
  const stale = await patchQuantity(app, original, apples.id, "quantity-stale-001", massCorrection);
  assert.equal(stale.statusCode, 409, stale.body);
  const oldConfirmation = await confirm(app, original, "quantity-stale-confirm");
  assert.equal(oldConfirmation.statusCode, 409, oldConfirmation.body);
  const mass = await patchQuantity(app, result.draft, apples.id, "quantity-mass-001", massCorrection);
  assert.equal(mass.statusCode, 200, mass.body);
  const massDraft = mass.json<CorrectionResult>().draft;
  const massLine = massDraft.lines.find(line => line.id === apples.id)!;
  assert.deepEqual(massLine.priceBasis, { kind: "mass", paid: apples.paidAmount, quantity: massCorrection.acquisitionQuantity });
  assert.equal(massLine.explicitCount, undefined);
  for (const table of ["purchases", "stock_lots", "stock_movements", "price_observations"]) {
    assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count, 0, table);
  }
  const partial = await confirm(app, massDraft, "quantity-partial-confirm", [yoghurt.id]);
  assert.equal(partial.statusCode, 200, partial.body);
  const afterPartialResponse = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(original.id)}` });
  assert.equal(afterPartialResponse.statusCode, 200, afterPartialResponse.body);
  const afterPartial = afterPartialResponse.json<{ draft: Draft }>().draft;
  assert.equal(afterPartial.lines.find(line => line.id === yoghurt.id)?.confirmationState, "confirmed");
  const confirmedEdit = await patchQuantity(app, afterPartial, yoghurt.id, "quantity-confirmed-line", packageCorrection);
  assert.equal(confirmedEdit.statusCode, 409, confirmedEdit.body);

  const volumeCorrection = { acquisitionQuantity: { value: 1.5, unit: "l" }, packageQuantity: null };
  const volume = await patchQuantity(app, afterPartial, juice.id, "quantity-volume-001", volumeCorrection);
  assert.equal(volume.statusCode, 200, volume.body);
  const volumeDraft = volume.json<CorrectionResult>().draft;
  const volumeLine = volumeDraft.lines.find(line => line.id === juice.id)!;
  assert.deepEqual(volumeLine.priceBasis, { kind: "volume", paid: juice.paidAmount, quantity: volumeCorrection.acquisitionQuantity });
  const final = await confirm(app, volumeDraft, "quantity-final-confirm", [apples.id, juice.id]);
  assert.equal(final.statusCode, 200, final.body);
  const finalDraft = (await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(original.id)}` })).json<{ draft: Draft }>().draft;
  assert.equal(finalDraft.status, "confirmed");
  const blocked = await patchQuantity(app, finalDraft, juice.id, "quantity-after-confirm", volumeCorrection);
  assert.equal(blocked.statusCode, 409, blocked.body);
  const replayAfterConfirm = await patchQuantity(app, original, yoghurt.id, "quantity-package-001", packageCorrection);
  assert.equal(replayAfterConfirm.statusCode, 200, replayAfterConfirm.body);
  assert.deepEqual(replayAfterConfirm.json(), result);
  const ledger = await db.query<{
    candidate: string;
    acquisition: number;
    unit: string;
    package_size: number | null;
    paid: number;
    stock: number;
    normalized: string;
    movement: number;
    price: number;
    basis: unknown;
    purchase_basis: unknown;
  }>(`SELECT pl.source_candidate_id AS candidate, pl.acquisition_quantity::float8 AS acquisition,
      pl.acquisition_unit AS unit, pl.package_quantity::float8 AS package_size, pl.paid_minor AS paid,
      sl.acquired_quantity::float8 AS stock, sl.normalized_unit AS normalized,
      sm.quantity::float8 AS movement, po.paid_minor AS price, po.basis_json AS basis, pl.price_basis_json AS purchase_basis
    FROM purchase_lines pl JOIN stock_lots sl ON sl.purchase_line_id=pl.id
    JOIN stock_movements sm ON sm.purchase_line_id=pl.id JOIN price_observations po ON po.purchase_line_id=pl.id
    ORDER BY pl.sequence`);
  assert.deepEqual(ledger.rows.map(({ candidate, acquisition, unit, package_size, paid, stock, normalized, movement, price }) => ({
    candidate, acquisition, unit, package_size, paid, stock, normalized, movement, price,
  })), [
    { candidate: yoghurt.id, acquisition: 2, unit: "piece", package_size: 500, paid: 200, stock: 2, normalized: "piece", movement: 2, price: 200 },
    { candidate: apples.id, acquisition: 0.75, unit: "kg", package_size: null, paid: 200, stock: 750, normalized: "g", movement: 750, price: 200 },
    { candidate: juice.id, acquisition: 1.5, unit: "l", package_size: null, paid: 200, stock: 1500, normalized: "ml", movement: 1500, price: 200 },
  ]);
  assert.deepEqual(ledger.rows.map(row => row.purchase_basis), [corrected.priceBasis, massLine.priceBasis, volumeLine.priceBasis]);
  assert.deepEqual(ledger.rows.map(row => row.basis), ledger.rows.map(row => row.purchase_basis));
  assert.equal((await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases")).rows[0]?.count, 1);
});

test("quantity evidence invalidates inferred identities only when matching assumptions change", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  const original = await createDraft(app);
  const [yoghurt, apples, juice] = original.lines;
  assert.ok(yoghurt && apples && juice);
  await db.query(`UPDATE receipt_line_candidates SET product_resolution='retailer_alias', product_id='product:inferred', package_quantity=500, package_unit='g' WHERE id=$1`, [yoghurt.id]);
  await db.query(`UPDATE receipt_line_candidates SET product_resolution='receipt_history', product_id='product:historical', acquisition_quantity=NULL, acquisition_unit=NULL WHERE id=$1`, [apples.id]);
  await db.query(`UPDATE receipt_line_candidates SET product_resolution='barcode', product_id='product:barcode' WHERE id=$1`, [juice.id]);
  const equivalent = await patchQuantity(app, original, yoghurt.id, "quantity-equivalent-001", { acquisitionQuantity: { value: 3, unit: "piece" }, packageQuantity: { value: 0.5, unit: "kg" } });
  assert.equal(equivalent.statusCode, 200, equivalent.body);
  const equivalentDraft = equivalent.json<CorrectionResult>().draft;
  assert.equal(equivalentDraft.lines[0]?.productId, "product:inferred");
  const changed = await patchQuantity(app, equivalentDraft, yoghurt.id, "quantity-different-package", { acquisitionQuantity: { value: 3, unit: "piece" }, packageQuantity: { value: 750, unit: "g" } });
  assert.equal(changed.statusCode, 200, changed.body);
  const changedDraft = changed.json<CorrectionResult>().draft;
  assert.equal(changedDraft.lines[0]?.productId, undefined);
  assert.equal(changedDraft.lines[0]?.productResolution, undefined);
  const newEvidence = await patchQuantity(app, changedDraft, apples.id, "quantity-new-evidence", { acquisitionQuantity: { value: 1, unit: "kg" }, packageQuantity: null });
  assert.equal(newEvidence.statusCode, 200, newEvidence.body);
  const newDraft = newEvidence.json<CorrectionResult>().draft;
  assert.equal(newDraft.lines[1]?.productId, undefined);
  const explicit = await patchQuantity(app, newDraft, juice.id, "quantity-barcode-identity", { acquisitionQuantity: { value: 1, unit: "l" }, packageQuantity: null });
  assert.equal(explicit.statusCode, 200, explicit.body);
  const explicitDraft = explicit.json<CorrectionResult>().draft;
  assert.equal(explicitDraft.lines[2]?.productId, "product:barcode");
  assert.equal(explicitDraft.lines[2]?.productResolution, "barcode");
  const missing = await patchQuantity(app, explicitDraft, "missing-line", "quantity-missing-line", { acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null });
  assert.equal(missing.statusCode, 404, missing.body);
  await db.query("UPDATE receipt_line_candidates SET role='deposit' WHERE id=$1", [juice.id]);
  const nonStock = await patchQuantity(app, explicitDraft, juice.id, "quantity-non-stock", { acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null });
  assert.equal(nonStock.statusCode, 400, nonStock.body);
});


test("quantity correction supersedes accepted recovery evidence and preserves source evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  const original = await createDraft(app);
  const line = original.lines[0]!;
  const region = { page: 0, x: 0.01, y: 0.02, width: 0.1, height: 0.08 };
  await db.query("INSERT INTO products(id,kind,display_name) VALUES('product:quantity-recovery','generic','Recovered yoghurt')");
  await db.query(`UPDATE receipt_line_candidates SET product_resolution='recovery_photo', product_id='product:quantity-recovery',
    package_quantity=500, package_unit='g', confidence=0.2, source_region=$2::jsonb WHERE id=$1`, [line.id, JSON.stringify(region)]);
  await db.query(`INSERT INTO receipt_recovery_photos(id,household_id,receipt_draft_id,client_photo_id,media_storage_key,original_name,content_type,size_bytes,sha256,created_by_member_id)
    VALUES('quantity-photo','household:legacy',$1,'quantity-client-photo','quantity-media','photo.jpg','image/jpeg',1,'fixture','member:legacy')`, [original.id]);
  await db.query(`INSERT INTO receipt_recovery_candidates(id,recovery_photo_id,client_candidate_id,provider,label,pack_quantity,pack_unit,product_id,payload_hash,state)
    VALUES('quantity-candidate','quantity-photo','quantity-client-candidate','fixture','Yoghurt',500,'g','product:quantity-recovery','fixture','assigned')`);
  await db.query(`INSERT INTO receipt_recovery_assignments(id,client_assignment_id,recovery_candidate_id,receipt_line_id,product_id,payload_hash,state,confirmed_by_member_id)
    VALUES('quantity-assignment','quantity-client-assignment','quantity-candidate',$1,'product:quantity-recovery','fixture','accepted','member:legacy')`, [line.id]);
  const response = await patchQuantity(app, original, line.id, "quantity-recovery-change", { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 750, unit: "g" } });
  assert.equal(response.statusCode, 200, response.body);
  const corrected = response.json<CorrectionResult>().draft.lines[0]!;
  assert.equal(corrected.productId, undefined);
  assert.equal(corrected.productResolution, undefined);
  assert.equal(corrected.confidence, 0.2);
  assert.deepEqual(corrected.sourceRegion, region);
  assert.equal(corrected.rawText, line.rawText);
  assert.deepEqual(corrected.paidAmount, line.paidAmount);
  const states = await db.query(`SELECT a.state AS assignment_state, c.state AS candidate_state, a.superseded_at IS NOT NULL AS superseded
    FROM receipt_recovery_assignments a JOIN receipt_recovery_candidates c ON c.id=a.recovery_candidate_id WHERE a.id='quantity-assignment'`);
  assert.deepEqual(states.rows, [{ assignment_state: "superseded", candidate_state: "proposed", superseded: true }]);
});

test("pending and committed quantity corrections survive household transfer", async (context) => {
  const source = await createTestServer();
  context.after(() => source.app.close());
  const target = await createTestServer();
  context.after(() => target.app.close());
  const root = await mkdtemp(join(tmpdir(), "quantity-transfer-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const media = createLocalReceiptMediaStore(root);
  const original = await createDraft(source.app);
  const [first, second] = original.lines;
  assert.ok(first && second);
  const correction = { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 500, unit: "g" } };
  const committed = await patchQuantity(source.app, original, first.id, "quantity-transfer-committed", correction);
  assert.equal(committed.statusCode, 200, committed.body);
  const updated = committed.json<CorrectionResult>().draft;
  const pendingCorrection = { acquisitionQuantity: { value: 0.75, unit: "kg" }, packageQuantity: null };
  function pending(operationId: string, draft: Draft, lineId: string, evidence: object) {
    const payloadJson = canonicalJson({ draftId: draft.id, lineId, reviewRevision: draft.reviewRevision, ...evidence });
    let hash = 0x811c9dc5;
    for (let index = 0; index < payloadJson.length; index += 1) hash = Math.imul(hash ^ payloadJson.charCodeAt(index), 0x01000193);
    return { operationId, kind: "receipt_line_quantity", payloadJson, payloadHash: `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`, eventAt, createdAt: eventAt, state: "pending", attempts: 1, lastError: "offline" };
  }
  const operations = [pending("quantity-transfer-committed", original, first.id, correction), pending("quantity-transfer-pending", updated, second.id, pendingCorrection)];
  assert.throws(() => createHouseholdTransferPendingState("member:legacy", [pending("quantity-invalid-transfer", updated, second.id, { ...pendingCorrection, packageQuantity: correction.packageQuantity })]), /invalid receipt quantity correction/);
  const archive = decodeHouseholdTransferBackup(await exportHouseholdTransferBackup(source.db, media, "household:legacy", createHouseholdTransferPendingState("member:legacy", operations)));
  assert.deepEqual(householdTransferPendingState(archive, "member:legacy")?.operations, operations);
  await importHouseholdTransferBackup(target.db, media, archive);
  const replay = await patchQuantity(target.app, original, first.id, operations[0]!.operationId, correction);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), committed.json());
  const applied = await patchQuantity(target.app, updated, second.id, operations[1]!.operationId, pendingCorrection);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json<CorrectionResult>().draft.reviewRevision, updated.reviewRevision! + 1);
  const again = await patchQuantity(target.app, updated, second.id, operations[1]!.operationId, pendingCorrection);
  assert.deepEqual(again.json(), applied.json());
  assert.equal((await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM operation_intents WHERE kind='receipt_line_quantity'")).rows[0]?.count, 2);
  assert.equal((await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases")).rows[0]?.count, 0);
});

test("reviewed multipack total is committed once as measured stock and paid price on replay", async context => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  const created = await app.inject({
    method: "POST", url: "/receipt-drafts/manual",
    payload: {
      operationId: "create-waffle-packs", storeName: "Market", purchasedAt: eventAt, printedTotalMinor: 486,
      lines: [{ label: "Waffles 6 × 90 g", quantity: { value: 2, unit: "piece" }, paidMinor: 486 }],
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{ draft: Draft }>().draft;
  const line = draft.lines[0]!;
  const correction = { acquisitionQuantity: { value: 1080, unit: "g" }, packageQuantity: null };
  const reviewed = await patchQuantity(app, draft, line.id, "review-waffle-total", correction);
  assert.equal(reviewed.statusCode, 200, reviewed.body);
  const updated = reviewed.json<CorrectionResult>().draft;
  const first = await confirm(app, updated, "confirm-waffle-total");
  assert.equal(first.statusCode, 200, first.body);
  const replay = await confirm(app, updated, "confirm-waffle-total");
  assert.equal(replay.statusCode, 200, replay.body);
  const ledger = await db.query(`SELECT pl.acquisition_quantity::float8 AS acquired, pl.acquisition_unit AS unit,
    pl.package_quantity AS pack, sl.acquired_quantity::float8 AS stock, sl.normalized_unit AS normalized,
    sm.quantity::float8 AS movement, pl.paid_minor AS paid, po.paid_minor AS price, po.basis_json AS basis
    FROM purchase_lines pl JOIN stock_lots sl ON sl.purchase_line_id=pl.id
    JOIN stock_movements sm ON sm.purchase_line_id=pl.id JOIN price_observations po ON po.purchase_line_id=pl.id`);
  assert.deepEqual(ledger.rows, [{
    acquired: 1080, unit: "g", pack: null, stock: 1080, normalized: "g", movement: 1080, paid: 486, price: 486,
    basis: { kind: "mass", paid: { minor: 486, currency: "EUR" }, quantity: { value: 1080, unit: "g" } },
  }]);

  const lots = await db.query<{ id: string; household_id: string }>("SELECT id, household_id FROM stock_lots");
  assert.equal(lots.rows.length, 1);
  const lot = lots.rows[0]!;
  const half = await buildPreparationEvidenceSnapshot(db, lot.household_id,
    [{ lotId: lot.id, quantity: 540, unit: "g" }], { quantity: 2, unit: "piece" });
  assert.equal(half.cost.totalMinor, 243);
  assert.equal(scalePreparationEvidence(half, 0.5).cost.totalMinor, 121.5);
});
