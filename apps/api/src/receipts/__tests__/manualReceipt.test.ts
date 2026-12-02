import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { createHouseholdTransferPendingState } from "../../household/householdTransferPendingState.js";
import { decodeHouseholdTransferBackup, exportHouseholdTransferBackup } from "../../household/householdTransferBackup.js";
import { importHouseholdTransferBackup } from "../../household/householdBackupImport.js";
import { createLocalReceiptMediaStore } from "../receiptMediaStore.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestServer } from "../../testing/testServer.js";

const manual = {
  operationId: "manual-purchase-test-001",
  storeName: "Manual test market",
  purchasedAt: "2026-12-01T10:00:00.000Z",
  printedTotalMinor: 399,
  lines: [
    { label: "Apples", quantity: { value: 0.75, unit: "kg" }, paidMinor: 299 },
    { label: "Carrot", quantity: { value: 2, unit: "piece" }, paidMinor: 100 },
  ],
};

test("manual receipt is reviewed before effects, replays exactly and detects repeated evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  const create = (payload: unknown) => app.inject({ method: "POST", url: "/receipt-drafts/manual", payload: payload as typeof manual });
  const first = await create(manual);
  assert.equal(first.statusCode, 200, first.body);
  const { draft } = first.json<{ draft: ReceiptDraft }>();
  assert.equal(draft.parser.provider, "manual-entry");
  assert.deepEqual(draft.lines[0]?.acquisitionQuantity, manual.lines[0]?.quantity);
  assert.deepEqual(draft.lines[0]?.priceBasis, {
    kind: "mass", paid: { minor: 299, currency: "EUR" }, quantity: manual.lines[0]?.quantity,
  });
  assert.equal(draft.duplicateReview?.state, "clear");
  for (const table of ["purchases", "stock_lots", "stock_movements", "price_observations", "matching_session_metrics"]) {
    assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count, 0, table);
  }
  const exact = await create(manual);
  assert.equal(exact.statusCode, 200, exact.body);
  assert.deepEqual(exact.json(), first.json());
  const conflict = await create({ ...manual, storeName: "Another market" });
  assert.equal(conflict.statusCode, 409, conflict.body);
  const invalid = await create({ ...manual, operationId: "manual-invalid-002", lines: [{ ...manual.lines[1], quantity: { value: 1.5, unit: "piece" } }] });
  assert.equal(invalid.statusCode, 400, invalid.body);
  for (const payload of [
    { ...manual, purchasedAt: "yesterday" },
    { ...manual, lines: [] },
    { ...manual, unexpected: true },
    { ...manual, lines: [{ ...manual.lines[0], paidMinor: -1 }] },
  ]) {
    const response = await create(payload);
    assert.equal(response.statusCode, 400, response.body);
  }
  const repeated = await create({ ...manual, operationId: "manual-purchase-test-002" });
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.equal(repeated.json<{ draft: ReceiptDraft }>().draft.duplicateReview?.matchedDraftId, draft.id);

  const repeatedDraft = repeated.json<{ draft: ReceiptDraft }>().draft;
  const blocked = await app.inject({ method: "POST", url: `/receipt-drafts/${encodeURIComponent(repeatedDraft.id)}/confirm`, payload: {
    operationId: "manual-duplicate-confirm-001", reviewRevision: repeatedDraft.reviewRevision, productMatchRevision: repeatedDraft.productMatchRevision,
  } });
  assert.equal(blocked.statusCode, 409, blocked.body);

  const confirmation = {
    operationId: "manual-confirm-test-001",
    reviewRevision: draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision,
  };
  const confirm = () => app.inject({ method: "POST", url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`, payload: confirmation });
  const confirmed = await confirm();
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const replay = await confirm();
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), confirmed.json());
  for (const [table, count] of [["purchases", 1], ["stock_lots", 2], ["stock_movements", 2], ["price_observations", 2]] as const) {
    assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count, count, table);
  }
  const lots = await db.query<{ quantity: number; unit: string }>(
    "SELECT acquired_quantity::float8 AS quantity, normalized_unit AS unit FROM stock_lots ORDER BY normalized_unit",
  );
  assert.deepEqual(lots.rows, [{ quantity: 750, unit: "g" }, { quantity: 2, unit: "piece" }]);
});

test("manual descriptor and committed creation intent survive household transfer without media", async (context) => {
  const source = await createTestServer();
  context.after(() => source.app.close());
  const target = await createTestServer();
  context.after(() => target.app.close());
  const root = await mkdtemp(join(tmpdir(), "manual-receipt-transfer-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const media = createLocalReceiptMediaStore(root);
  const create = (app: typeof source.app) => app.inject({ method: "POST", url: "/receipt-drafts/manual", payload: manual });
  const first = await create(source.app);
  assert.equal(first.statusCode, 200, first.body);
  const archive = decodeHouseholdTransferBackup(await exportHouseholdTransferBackup(
    source.db, media, "household:legacy", createHouseholdTransferPendingState("member:legacy", []),
  ));
  assert.equal(archive.media.objects.length, 0);
  await importHouseholdTransferBackup(target.db, media, archive);
  const replay = await create(target.app);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), first.json());
  assert.equal((await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM receipt_sources")).rows[0]?.count, 1);
  assert.equal((await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases")).rows[0]?.count, 0);
});
