import assert from "node:assert/strict";
import Fastify from "fastify";
import test from "node:test";
import type { ReceiptLineCandidate } from "@groceries/domain";
import { registerTestP1Routes } from "../../testing/testRoutes.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import {
  learnProductAliases,
  productPackageSignature,
  resolveProductAliasesWithStats,
  provisionalProductId,
  resolveProductAliases,
  suggestReceiptAliases,
  normalizeProductAliasLabel,
  normalizeRetailerScope,
} from "../productAliases.js";

async function createHarness() {
  const db = await createTestDatabase();

  const app = Fastify();
  registerTestP1Routes(app, db);
  await app.ready();
  return { app, db };
}

async function confirmationPayload(
  app: Fastify.FastifyInstance,
  draftId: string,
  operationId: string,
  eventAt: string,
) {
  const response = await app.inject({
    method: "GET",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}`,
  });
  assert.equal(response.statusCode, 200, response.body);
  const draft = response.json<{ draft: { reviewRevision: number; productMatchRevision: number } }>().draft;
  return {
    operationId,
    eventAt,
    reviewRevision: draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision,
  };
}

function candidate(args: {
  rawText: string;
  productId: string;
  packageQuantity?: ReceiptLineCandidate["packageQuantity"];
}): ReceiptLineCandidate {
  return {
    id: "candidate-test",
    sequence: 1,
    rawText: args.rawText,
    role: "stock",
    paidAmount: { minor: 139, currency: "EUR" },
    acquisitionQuantity: { value: 1, unit: "piece" },
    packageQuantity: args.packageQuantity,
    productId: args.productId,
  };
}

test("retailer aliases are learned on confirmation and reused with package and retailer boundaries", async () => {
  const { app, db } = await createHarness();
  try {
    const firstDraftId = "draft:alias-kaufland-first";
    const created = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "alias-kaufland-first", fixtureId: "kaufland", originalName: "kaufland.jpg" },
    });
    assert.equal(created.statusCode, 200, created.body);

    const firstLine = await db.query<{ id: string } & Record<string, unknown>>(
      `SELECT id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [firstDraftId, "KGold.getr.Tomaten #1"],
    );
    assert.ok(firstLine.rows[0]);

    const identityChoice = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/lines/${encodeURIComponent(firstLine.rows[0].id)}/product`,
      payload: { action: "create" },
    });
    assert.equal(identityChoice.statusCode, 200, identityChoice.body);
    const selectedProductId = `product:${firstLine.rows[0].id}`;
    assert.equal(identityChoice.json<{ draft: { lines: Array<{ id: string; productId?: string }> } }>().draft.lines
      .find((line) => line.id === firstLine.rows[0]?.id)?.productId, selectedProductId);

    const beforeConfirmation = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM product_aliases",
    );
    assert.equal(beforeConfirmation.rows[0]?.count, 0);

    const operationId = "confirm-kaufland-alias-first";
    const firstConfirmationPayload = await confirmationPayload(
      app,
      firstDraftId,
      operationId,
      "2026-11-15T10:00:00.000Z",
    );
    const confirmed = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/confirm`,
      payload: firstConfirmationPayload,
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);

    const confirmedLineEdit = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/lines/${encodeURIComponent(firstLine.rows[0].id)}/product`,
      payload: { action: "create" },
    });
    assert.equal(confirmedLineEdit.statusCode, 409);

    const learnedAlias = await db.query<{ product_id: string; normalized_store_name: string; normalized_label: string } & Record<string, unknown>>(
      `SELECT product_id, normalized_store_name, normalized_label
         FROM product_aliases
        WHERE normalized_store_name=$1 AND normalized_label=$2`,
      [normalizeProductAliasLabel("Kaufland"), normalizeProductAliasLabel("KGold.getr.Tomaten #1")],
    );
    assert.equal(learnedAlias.rows.length, 1);
    assert.equal(learnedAlias.rows[0]?.product_id, selectedProductId);

    const listedProducts = await app.inject({ method: "GET", url: "/products" });
    assert.equal(listedProducts.statusCode, 200, listedProducts.body);
    assert.ok(listedProducts.json<{ products: Array<{ id: string }> }>().products.some((product) => product.id === selectedProductId));

    const secondDraftId = "draft:alias-kaufland-second";
    const secondCreated = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "alias-kaufland-second", fixtureId: "kaufland", originalName: "kaufland-repeat.jpg" },
    });
    assert.equal(secondCreated.statusCode, 200, secondCreated.body);

    const secondLine = await db.query<{ product_id: string } & Record<string, unknown>>(
      `SELECT product_id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [secondDraftId, "KGold.getr.Tomaten #1"],
    );
    assert.equal(secondLine.rows[0]?.product_id, selectedProductId);

    const secondUnmatchedLine = await db.query<{ id: string } & Record<string, unknown>>(
      `SELECT id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [secondDraftId, "KGold.getr.Tomaten #2"],
    );
    assert.ok(secondUnmatchedLine.rows[0]);
    const unknownProductMatch = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(secondDraftId)}/lines/${encodeURIComponent(secondUnmatchedLine.rows[0].id)}/product`,
      payload: { action: "match", productId: "product:missing" },
    });
    assert.equal(unknownProductMatch.statusCode, 404);
    const matchedExistingProduct = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(secondDraftId)}/lines/${encodeURIComponent(secondUnmatchedLine.rows[0].id)}/product`,
      payload: { action: "match", productId: selectedProductId },
    });
    assert.equal(matchedExistingProduct.statusCode, 200, matchedExistingProduct.body);
    assert.equal(
      matchedExistingProduct.json<{ draft: { lines: Array<{ id: string; productId?: string }> } }>().draft.lines
        .find((line) => line.id === secondUnmatchedLine.rows[0]?.id)?.productId,
      selectedProductId,
    );

    const punctuationVariant = await resolveProductAliases(db, "Kaufland", [
      candidate({ rawText: "KGold-getr. Tomaten #1", productId: "ocr:provisional" }),
    ]);
    assert.equal(punctuationVariant[0]?.productId, selectedProductId);

    const sameRetailerDifferentBranch = await resolveProductAliases(db, "Kaufland Nürnberg", [
      candidate({ rawText: "KGold-getr. Tomaten #1", productId: "ocr:other-branch" }),
    ]);
    assert.equal(sameRetailerDifferentBranch[0]?.productId, selectedProductId);

    const otherRetailer = await resolveProductAliases(db, "E-CENTER PLÄRRER", [
      candidate({ rawText: "KGold-getr. Tomaten #1", productId: "ocr:provisional" }),
    ]);
    assert.equal(otherRetailer[0]?.productId, "ocr:provisional");
    assert.notEqual(
      provisionalProductId("Kaufland", "KGold.getr.Tomaten #1"),
      provisionalProductId("E-CENTER PLÄRRER", "KGold.getr.Tomaten #1"),
    );
    assert.equal(
      provisionalProductId("Kaufland", "KGold.getr.Tomaten #1"),
      provisionalProductId("Kaufland", "KGold-getr. Tomaten #1"),
    );

    const packageMismatch = await resolveProductAliases(db, "Kaufland", [
      candidate({
        rawText: "KGold.getr.Tomaten #1",
        productId: "ocr:wrong-package",
        packageQuantity: { value: 1000, unit: "g" },
      }),
    ]);
    assert.equal(packageMismatch[0]?.productId, "ocr:wrong-package");

    const aliasesBeforeRetry = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM product_aliases",
    );
    const replay = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/confirm`,
      payload: firstConfirmationPayload,
    });
    assert.equal(replay.statusCode, 200, replay.body);

    const secondConfirmation = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/confirm`,
      payload: await confirmationPayload(
        app,
        firstDraftId,
        "confirm-kaufland-alias-second",
        "2026-11-15T10:01:00.000Z",
      ),
    });
    assert.equal(secondConfirmation.statusCode, 409);

    const aliasesAfterRetry = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM product_aliases",
    );
    assert.equal(aliasesAfterRetry.rows[0]?.count, aliasesBeforeRetry.rows[0]?.count);

    await db.query("INSERT INTO products(id,kind,display_name) VALUES('other','packaged','Other')");
    await db.query("UPDATE product_aliases SET product_id='other' WHERE product_id=$1", [selectedProductId]);
    const conflict = candidate({ rawText: "KGold. getr. Tomaten #1", productId: "ocr:conflict" });
    assert.deepEqual(await resolveProductAliasesWithStats(db, "Kaufland", [conflict]), {
      lines: [conflict], eligibleCount: 1, hitCount: 0,
    });

    await db.query("DELETE FROM product_aliases");
    const historyFallback = await resolveProductAliases(db, "Kaufland", [
      candidate({ rawText: "KGold. getr. Tomaten #1", productId: "ocr:history-fallback" }),
    ]);
    assert.equal(historyFallback[0]?.productId, selectedProductId);

    await db.query(`UPDATE purchase_lines SET raw_text='Tomatoes 6 × 90 g', package_quantity=540, package_unit='g'
      WHERE product_id=$1`, [selectedProductId]);
    const pack = candidate({ rawText: "Tomatoes 6 × 90 g", productId: "ocr:pack", packageQuantity: { value: 0.54, unit: "kg" } });
    const fromHistory = await resolveProductAliases(db, "Kaufland", [pack, { ...pack, rawText: "Tomatoes 6 90 g" }]);
    assert.deepEqual(fromHistory.map(line => line.productId), [selectedProductId, "ocr:pack"]);
  } finally {
    await app.close();
    await db.close();
  }
});

test("package signatures normalize equivalent units and preserve different variants", () => {
  assert.equal(productPackageSignature({ value: 0.5, unit: "kg" }), productPackageSignature({ value: 500, unit: "g" }));
  assert.equal(productPackageSignature({ value: 1.25, unit: "l" }), productPackageSignature({ value: 1250, unit: "ml" }));
  assert.notEqual(productPackageSignature({ value: 500, unit: "g" }), productPackageSignature({ value: 1000, unit: "g" }));
  assert.equal(normalizeProductAliasLabel("Straße"), normalizeProductAliasLabel("STRASSE"));
  assert.equal(normalizeRetailerScope("E-CENTER PLÄRRER"), normalizeRetailerScope("E-CENTER FÜRTH"));
  assert.equal(provisionalProductId("E-CENTER PLÄRRER", "Äpfel"), provisionalProductId("E-CENTER FÜRTH", "Aepfel"));
});

test("explicit retailer-scoped rejection suppresses a learned match until the product is confirmed again", async () => {
  const { app, db } = await createHarness();
  try {
    const firstDraftId = "draft:rejection-kaufland-first";
    const created = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "rejection-kaufland-first", fixtureId: "kaufland", originalName: "kaufland.jpg" },
    });
    assert.equal(created.statusCode, 200, created.body);
    const firstLine = await db.query<{ id: string } & Record<string, unknown>>(
      `SELECT id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [firstDraftId, "KGold.getr.Tomaten #1"],
    );
    assert.ok(firstLine.rows[0]);
    const selectedProductId = `product:${firstLine.rows[0].id}`;
    assert.equal((await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/lines/${encodeURIComponent(firstLine.rows[0].id)}/product`,
      payload: { action: "create" },
    })).statusCode, 200);
    assert.equal((await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(firstDraftId)}/confirm`,
      payload: await confirmationPayload(
        app,
        firstDraftId,
        "confirm-rejection-alias-first",
        "2026-11-15T11:00:00.000Z",
      ),
    })).statusCode, 200);

    const repeatDraftId = "draft:rejection-kaufland-repeat";
    assert.equal((await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "rejection-kaufland-repeat", fixtureId: "kaufland", originalName: "kaufland-repeat.jpg" },
    })).statusCode, 200);
    const repeatLine = await db.query<{ id: string; product_id: string } & Record<string, unknown>>(
      `SELECT id, product_id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [repeatDraftId, "KGold.getr.Tomaten #1"],
    );
    assert.equal(repeatLine.rows[0]?.product_id, selectedProductId);

    const rejected = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(repeatDraftId)}/lines/${encodeURIComponent(repeatLine.rows[0].id)}/product`,
      payload: { action: "reject" },
    });
    assert.equal(rejected.statusCode, 200, rejected.body);
    assert.ok(rejected.json<{ draft: { lines: Array<{ id: string; productId?: string }> } }>().draft.lines
      .find((line) => line.id === repeatLine.rows[0]?.id)?.productId?.startsWith("ocr:"));
    const rejectionRows = await db.query<{ count: number } & Record<string, unknown>>(
      `SELECT count(*)::int AS count FROM product_alias_rejections WHERE product_id=$1`,
      [selectedProductId],
    );
    assert.equal(rejectionRows.rows[0]?.count, 1);

    const suppressedDraftId = "draft:rejection-kaufland-suppressed";
    assert.equal((await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "rejection-kaufland-suppressed", fixtureId: "kaufland", originalName: "kaufland-suppressed.jpg" },
    })).statusCode, 200);
    const suppressedLine = await db.query<{ id: string; product_id: string } & Record<string, unknown>>(
      `SELECT id, product_id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [suppressedDraftId, "KGold.getr.Tomaten #1"],
    );
    assert.ok(suppressedLine.rows[0]);
    assert.notEqual(suppressedLine.rows[0].product_id, selectedProductId);
    assert.ok(
      suppressedLine.rows[0].product_id.startsWith("ocr:")
      || suppressedLine.rows[0].product_id.startsWith("fixture:"),
    );

    assert.equal((await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(suppressedDraftId)}/lines/${encodeURIComponent(suppressedLine.rows[0].id)}/product`,
      payload: { action: "match", productId: selectedProductId },
    })).statusCode, 200);
    assert.equal((await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(suppressedDraftId)}/duplicate-review`,
      payload: { action: "distinct_purchase" },
    })).statusCode, 200);
    assert.equal((await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(suppressedDraftId)}/confirm`,
      payload: await confirmationPayload(
        app,
        suppressedDraftId,
        "confirm-rejection-alias-restored",
        "2026-11-15T11:05:00.000Z",
      ),
    })).statusCode, 200);

    const rejectionAfterConfirmation = await db.query<{ count: number } & Record<string, unknown>>(
      `SELECT count(*)::int AS count FROM product_alias_rejections WHERE product_id=$1`,
      [selectedProductId],
    );
    assert.equal(rejectionAfterConfirmation.rows[0]?.count, 0);

    const restoredDraftId = "draft:rejection-kaufland-restored";
    assert.equal((await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "rejection-kaufland-restored", fixtureId: "kaufland", originalName: "kaufland-restored.jpg" },
    })).statusCode, 200);
    const restoredLine = await db.query<{ product_id: string } & Record<string, unknown>>(
      `SELECT product_id FROM receipt_line_candidates WHERE draft_id=$1 AND raw_text=$2`,
      [restoredDraftId, "KGold.getr.Tomaten #1"],
    );
    assert.equal(restoredLine.rows[0]?.product_id, selectedProductId);
  } finally {
    await app.close();
    await db.close();
  }
});

test("similar retailer labels are unselected hints scoped to household, pack, and rejection history", async () => {
  const db = await createTestDatabase();
  try {
    await db.query("INSERT INTO products(id,kind,display_name) VALUES('bean','packaged','Beans'),('other','packaged','Other')");
    async function addAlias(label: string, product: string) {
      await db.query(
        `INSERT INTO product_aliases(id, household_scope, household_id, store_name, normalized_store_name,
          raw_label, normalized_label, product_id, confirmed_at, package_signature)
          VALUES($1,'household:legacy','household:legacy','Market','market',$1,$1,$2,now(),'mass:200')`,
        [label, product],
      );
    }
    await addAlias("mungobohnen 200g", "bean");
    async function hint(rawText: string, household = "household:legacy", store = "Market", grams = 200) {
      const row = candidate({ rawText, productId: "ocr:pending", packageQuantity: { value: grams, unit: "g" } });
      await suggestReceiptAliases(db, household, store, [row]);
      assert.equal(row.productId, "ocr:pending");
      assert.equal(row.productResolution, undefined);
      return row.suggestedProductId;
    }
    const label = "Mungobahnen 200g";
    assert.equal(await hint(label), "bean");
    assert.equal(await hint("Mungob ohnen 200g"), "bean");
    assert.equal(await hint("Mungoboh nen 300g"), undefined);
    assert.equal(await hint("Mungobohnen 201g"), undefined);
    assert.equal(await hint("Mungobohnen 200l"), undefined);
    assert.equal(await hint(label, "other-household"), undefined);
    assert.equal(await hint(label, undefined, "Other"), undefined);
    assert.equal(await hint(label, undefined, undefined, 250), undefined);
    await addAlias("mungobehnen 200g", "other");
    assert.equal(await hint(label), undefined);
    await db.query("DELETE FROM product_aliases WHERE product_id='other'");
    await db.query(`INSERT INTO product_alias_rejections(id,household_scope,household_id,store_name,
      normalized_store_name,raw_label,normalized_label,product_id,rejected_at,package_signature)
      VALUES('reject','household:legacy','household:legacy','Market','market',$1,$1,'bean',now(),'mass:200')`,
      [normalizeProductAliasLabel(label)]);
    assert.equal(await hint(label), undefined);
  } finally { await db.close(); }
});

test("the unknown-store placeholder neither learns nor reuses retailer product mappings", async () => {
  const db = await createTestDatabase();
  try {
    await db.query("INSERT INTO products(id,kind,display_name) VALUES('bean','packaged','Beans')");
    const line = candidate({ rawText: "Green beans", productId: "bean" });
    const purchase = { ...line, purchaseId: "purchase-test", sourceLineId: line.id };
    await learnProductAliases(db, "Unknown store", [purchase], new Date().toISOString());
    assert.equal((await db.query("SELECT id FROM product_aliases")).rows.length, 0);

    // Keep an old mapping intact, but never offer it on a new unknown receipt.
    await db.query(`INSERT INTO product_aliases(id, household_scope, household_id, store_name, normalized_store_name,
      raw_label, normalized_label, product_id, confirmed_at, package_signature)
      VALUES('old','household:legacy','household:legacy','Unknown store','unknown store',
        'Green beans','green beans','bean',now(),'')`);
    const exact = candidate({ rawText: "Green beans", productId: "ocr:pending" });
    const result = await resolveProductAliasesWithStats(db, " UNKNOWN STORE ", [exact]);
    assert.deepEqual(result, { lines: [exact], eligibleCount: 0, hitCount: 0 });
    assert.equal(result.lines[0]!.productId, "ocr:pending");
    const near = candidate({ rawText: "Green beons", productId: "ocr:pending" });
    await suggestReceiptAliases(db, "household:legacy", "Unknown store", [near]);
    assert.equal(near.suggestedProductId, undefined);
    assert.equal((await db.query("SELECT id FROM product_aliases WHERE id='old'")).rows.length, 1);
  } finally { await db.close(); }
});

test("explicit multipacks require a compatible learned signature even when punctuation normalizes away", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query("INSERT INTO products(id,kind,display_name) VALUES('waffles','packaged','Waffles')");
  const pack = candidate({ rawText: "Waffles 6 × 90 g", productId: "ocr:pack", packageQuantity: { value: 540, unit: "g" } });
  const unstructured = { ...pack, rawText: "Waffles 6 90 g" };
  assert.equal(normalizeProductAliasLabel(pack.rawText), normalizeProductAliasLabel(unstructured.rawText));
  const learn = (line: ReceiptLineCandidate) => learnProductAliases(db, "Market",
    [{ ...line, productId: "waffles", purchaseId: "purchase", sourceLineId: line.id }], new Date().toISOString());
  const resolve = async () => (await resolveProductAliases(db, "Market", [pack, unstructured])).map(line => line.productId);
  await learn(unstructured);
  assert.deepEqual(await resolve(), ["ocr:pack", "waffles"]);
  await db.query("DELETE FROM product_aliases");
  await learn(pack);
  assert.deepEqual(await resolve(), ["waffles", "ocr:pack"]);
  await db.query(`INSERT INTO product_alias_rejections(id,household_scope,household_id,store_name,
    normalized_store_name,raw_label,normalized_label,product_id,rejected_at,package_signature)
    VALUES('reject','household:legacy','household:legacy','Market','market',$1,$2,'waffles',now(),'mass:540')`,
    [pack.rawText, normalizeProductAliasLabel(pack.rawText)]);
  assert.deepEqual(await resolve(), ["ocr:pack", "ocr:pack"]);
  await learn(pack);
  assert.deepEqual(await resolve(), ["waffles", "ocr:pack"]);
});
