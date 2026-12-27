import { androidReceiptObservationSubmissionSchema, canonicalNormalizedReceiptOcrJson, normalizeNativeReceiptOcr } from "@groceries/contracts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { createTestDatabase } from "../../db/testDatabase.js";
import { registerP1Routes } from "../../p1.js";
import { createNodeP1RouteDependencies } from "../../p1NodeDependencies.js";
import { createLocalReceiptMediaStore } from "../receiptMediaStore.js";
import { nativeReceiptBytes as bytes, nativeReceiptSubmission as submission } from "../../testing/nativeReceiptFixture.js";

const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");

function form(value: unknown, image: Buffer = bytes, fields?: string[]) {
  const boundary = "----groceries-native-receipt-test";
  const metadata = JSON.stringify(value);
  const parts = fields ?? [metadata];
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      ...parts.flatMap((field) => [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${field}\r\n`),
      ]),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="receipt.png"\r\nContent-Type: image/png\r\n\r\n`),
      image,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

test("native observation receipt persists once, replays a lost reply and never auto-approves stock", async () => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-native-receipt-"));
  const app = Fastify();
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerP1Routes(app, db, createNodeP1RouteDependencies({
    receiptMediaStore: createLocalReceiptMediaStore(root),
  }, {}, "linux"));
  await app.ready();

  async function send(value: unknown, image?: Buffer, fields?: string[]) {
    const body = form(value, image, fields);
    return app.inject({
      method: "POST",
      url: "/receipt-drafts/from-observations",
      headers: { "content-type": body.contentType },
      payload: body.body,
    });
  }

  try {
    const metadata = submission();
    const [first, concurrent] = await Promise.all([send(metadata), send(metadata)]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(concurrent.statusCode, 200, concurrent.body);
    const draft = first.json<{ draft: { id: string; purchasedAt: string; lines: Array<{ confidence?: number }> } }>().draft;
    assert.equal(draft.purchasedAt, metadata.purchasedAt);
    assert.ok(draft.lines.length > 0);
    assert.ok(draft.lines.every((line) => (line.confidence ?? 0) <= 0.2));
    assert.equal(concurrent.json<{ draft: { id: string } }>().draft.id, draft.id);
    assert.equal((await send(metadata)).statusCode, 200);

    const status = await app.inject({ method: "GET", url: `/receipt-intakes/${metadata.intakeId}` });
    assert.equal(status.json().intake.nativeFingerprint, sha(Buffer.from(JSON.stringify(androidReceiptObservationSubmissionSchema.parse(metadata)))));
    const counts = await db.query<{ sources: number; drafts: number; attempts: number; purchases: number } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM receipt_sources) AS sources,
              (SELECT count(*)::int FROM receipt_drafts) AS drafts,
              (SELECT count(*)::int FROM receipt_extraction_attempts) AS attempts,
              (SELECT count(*)::int FROM purchases) AS purchases`,
    );
    assert.deepEqual(counts.rows[0], { sources: 1, drafts: 1, attempts: 1, purchases: 0 });
    const disputed = structuredClone(submission({ version: 2, intakeId: "native-deposit-001" }));
    disputed.lines[1]!.text = "Pfardartikel";
    disputed.normalized.observations[1]!.text = "Pfardartikel";
    disputed.lines[4]!.text = "2,00";
    disputed.normalized.observations[4]!.text = "2,00";
    for (const index of [1, 2]) {
      const row = structuredClone(disputed.lines[index]!);
      const obs = structuredClone(disputed.normalized.observations[index]!);
      row.id += "-extra";
      if (index === 1) row.text = obs.text = "Pfandartikel";
      row.bounds!.top = 470;
      row.bounds!.bottom = 500;
      obs.y = 0.5;
      disputed.lines.push(row);
      disputed.normalized.observations.push(obs);
    }
    disputed.observationSha256 = sha(Buffer.from(canonicalNormalizedReceiptOcrJson(disputed.normalized)));
    const held = await send(disputed);
    assert.equal(held.statusCode, 422, held.body);
    assert.match(held.body, /manual recovery/);
    const heldStatus = await app.inject({ method: "GET", url: `/receipt-intakes/${disputed.intakeId}` });
    assert.equal(heldStatus.json().intake.state, "failed");
    assert.equal(heldStatus.json().intake.draftId, undefined);
    const url = `/receipt-drafts/${encodeURIComponent(draft.id)}`;
    const review = first.json().draft;
    const line = review.lines[0];
    const confirm = (current: typeof review, operationId: string) => app.inject({
      method: "POST", url: `${url}/confirm`,
      payload: { operationId, reviewRevision: current.reviewRevision, productMatchRevision: current.productMatchRevision },
    });
    const unsafe = await confirm(review, "native-before-review");
    assert.equal(unsafe.statusCode, 409, unsafe.body);
    assert.match(unsafe.body, /requires_review/);
    const edited = await app.inject({
      method: "PATCH", url: `${url}/lines/${encodeURIComponent(line.id)}`,
      payload: { paidMinor: 100, operationId: "native-checked-price", reviewRevision: review.reviewRevision },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const reread = (await send(metadata)).json().draft;
    assert.equal(reread.lines[0].confidence, 1);
    const approved = await confirm(reread, "native-approve-purchase");
    assert.equal(approved.statusCode, 200, approved.body);
    assert.deepEqual((await confirm(reread, "native-approve-purchase")).json(), approved.json());
    const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) AS purchases, (SELECT count(*)::int FROM stock_lots) AS lots");
    assert.deepEqual(effects.rows[0], { purchases: 1, lots: 1 });
    // A v1 receipt with a separately recognized tax letter remains disputed.
    // Replaying the same hierarchy as v2 must not silently change its intent.
    const tagged = submission({ intakeId: "native-tax-v2", version: 2 });
    const price = tagged.lines[2]!;
    price.text = "1,00 A";
    price.elements = [
      { id: "amount", text: "1,00", bounds: price.bounds, confidence: 1 },
      { id: "tax", text: "A", bounds: { left: 860, top: 270, right: 880, bottom: 300 }, confidence: 1 },
    ];
    tagged.normalized = structuredClone(tagged.normalized);
    tagged.normalized.observations[2]!.text = price.text;
    tagged.observationSha256 = sha(Buffer.from(canonicalNormalizedReceiptOcrJson(tagged.normalized)));
    const legacy = { ...tagged, version: 1, intakeId: "native-tax-v1",
      issues: [{ lineId: price.id, reason: "ambiguous-amount" }] };
    assert.equal((await send(legacy)).statusCode, 422);
    assert.equal((await send({ ...tagged, intakeId: legacy.intakeId })).statusCode, 409);
    assert.equal((await send({ ...tagged, version: 1 })).statusCode, 400);
    const accepted = await send(tagged);
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(accepted.json().draft.lines.length, 1);
    assert.equal(accepted.json().draft.lines[0].paidAmount.minor, 100);
    assert.equal((await send(legacy)).statusCode, 422);
    assert.equal((await send(tagged)).json().draft.id, accepted.json().draft.id);
    await db.query("INSERT INTO products(id,kind,display_name) VALUES('suggest-milk','packaged','Whole Milk')");
    await db.query(`INSERT INTO product_aliases(id, household_scope, household_id, store_name,
      normalized_store_name, raw_label, normalized_label, product_id, confirmed_at, package_signature)
      VALUES('suggest-milk-alias','household:legacy','household:legacy','EDEKA',
      'edeka','Vollmilch','vollmilch','suggest-milk',now(),'')`);
    const typo = structuredClone(submission({ version: 2, intakeId: "native-hint-001" }));
    typo.lines[1]!.text = typo.normalized.observations[1]!.text = "VolImilch";
    typo.observationSha256 = sha(Buffer.from(canonicalNormalizedReceiptOcrJson(typo.normalized)));
    const proposed = await send(typo);
    assert.equal(proposed.statusCode, 200, proposed.body);
    const proposedLine = proposed.json().draft.lines[0];
    assert.equal(proposedLine.suggestedProductId, "suggest-milk");
    assert.match(proposedLine.productId, /^ocr:/);
    assert.equal(proposedLine.productResolution, undefined);
    assert.ok(proposedLine.confidence <= 0.2);
    const persisted = await db.query("SELECT product_id FROM receipt_line_candidates WHERE id=$1", [proposedLine.id]);
    assert.equal(persisted.rows[0]?.product_id, proposedLine.productId);

    const changed = await send(submission({ purchasedAt: "2026-12-18T08:00:00.000Z" }));
    assert.equal(changed.statusCode, 409, changed.body);
    const changedAttempt = await send(submission({ attemptId: "native-attempt-002" }));
    assert.equal(changedAttempt.statusCode, 409, changedAttempt.body);
    const truncated = bytes.subarray(0, -1);
    assert.equal((await send(submission({ imageSha256: sha(truncated), imageSizeBytes: truncated.length }), truncated)).statusCode, 422);
    const wrongSource = await send(submission({ imageSha256: "f".repeat(64) }));
    assert.equal(wrongSource.statusCode, 422, wrongSource.body);
    const wrongOcr = await send(submission({ observationSha256: "f".repeat(64) }));
    assert.equal(wrongOcr.statusCode, 422, wrongOcr.body);
    const forged = structuredClone(metadata);
    forged.lines[1]!.text = "OTHER";
    assert.equal((await send(forged)).statusCode, 400);
    assert.equal((await send(metadata, bytes, [JSON.stringify(metadata).padEnd(270000)])).statusCode, 413);
    const duplicateField = await send(metadata, bytes, [JSON.stringify(metadata), JSON.stringify(metadata)]);
    assert.ok(duplicateField.statusCode >= 400, duplicateField.body);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("unresolved native observations retain the image for manual recovery and reject conflicting attempts", async () => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-native-failed-"));
  const app = Fastify();
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  await app.ready();
  const unresolved = submission({
    lines: [...submission().lines, { id: "missing", text: "Unknown", bounds: null, confidence: null, elements: [] }],
    issues: [{ lineId: "missing", reason: "missing-bounds" }],
  });
  const upload = form(unresolved);
  try {
    const first = await app.inject({
      method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": upload.contentType }, payload: upload.body,
    });
    assert.equal(first.statusCode, 422, first.body);
    const status = await app.inject({ method: "GET", url: "/receipt-intakes/native-intake-001" });
    assert.equal(status.statusCode, 200, status.body);
    assert.equal(status.json<{ intake: { state: string; source: { sha256: string } } }>().intake.state, "failed");
    assert.equal(status.json<{ intake: { source: { sha256: string } } }>().intake.source.sha256, sha(bytes));
    const pending = await db.query<{ attempts: number; drafts: number } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM receipt_extraction_attempts) AS attempts,
              (SELECT count(*)::int FROM receipt_drafts) AS drafts`,
    );
    assert.deepEqual(pending.rows[0], { attempts: 1, drafts: 0 });
    const retry = await app.inject({
      method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": upload.contentType }, payload: upload.body,
    });
    assert.equal(retry.statusCode, 422, retry.body);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("v3 column recovery holds every amount and unknown quantities across replay and partial confirmation", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-column-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  await app.ready();

  function token(text: string, left: number, top: number) {
    return { id: `box-${left}-${top}`, text, confidence: 1, elements: [],
      bounds: { left, top, right: left + 110, bottom: top + 36 } };
  }
  const lines = [
    token("EDEKA", 100, 40), token("EUR", 750, 150),
    token("Apfel", 100, 250), token("1,00", 750, 250),
    token("Pfand", 100, 380), token("0,25", 750, 380),
    token("Brot", 100, 500), token("2,00", 750, 500),
    token("SUMMEe", 100, 680), token("3,25", 750, 680),
    token("Visa", 100, 750), token("3,25", 750, 750),
  ];
  async function send(intakeId: string, version: 2 | 3, input: ReturnType<typeof submission>["lines"] = lines) {
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines: input,
    });
    const data = submission({ version, intakeId, lines: input, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) });
    const multipartBody = form(data);
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": multipartBody.contentType }, payload: multipartBody.body });
  }
  const id = "column-review-001";
  const created = await send(id, 3);
  assert.equal(created.statusCode, 200, created.body);
  let draft = created.json().draft;
  assert.equal(draft.parser.version, "android-column-review-v7");
  assert.equal(draft.printedTotal.minor, 325);
  assert.equal(draft.lines.length, 3);
  assert.equal(draft.lines[0].acquisitionQuantity, undefined);
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}`;
  const [apple, deposit] = draft.lines;
  const confirm = (operationId: string, lineIds?: string[]) => app.inject({
    method: "POST", url: `${url}/confirm`, payload: { operationId, lineIds,
      reviewRevision: draft.reviewRevision, productMatchRevision: draft.productMatchRevision },
  });
  const edit = async (lineId: string, patch: object, suffix = "") => {
    const response = await app.inject({ method: "PATCH", url: `${url}/lines/${encodeURIComponent(lineId)}${suffix}`,
      payload: { operationId: `column-edit-${draft.reviewRevision}`, reviewRevision: draft.reviewRevision, ...patch } });
    assert.equal(response.statusCode, 200, response.body);
    draft = response.json().draft;
  };
  assert.equal((await confirm("unsafe-whole")).statusCode, 409);
  assert.equal((await confirm("unsafe-all", draft.lines.map((l: { id: string }) => l.id))).statusCode, 409);
  assert.equal((await confirm("unsafe-deposit", [deposit.id])).statusCode, 409);
  await edit(apple.id, { paidMinor: 100 });
  draft = (await send(id, 3)).json().draft;
  assert.equal(draft.lines[0].confidence, 1);
  assert.equal((await confirm("unknown-count", [apple.id])).statusCode, 409);
  await edit(apple.id, { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: null }, "/quantity");
  const approved = await confirm("safe-subset", [apple.id]);
  assert.equal(approved.statusCode, 200, approved.body);
  assert.deepEqual((await confirm("safe-subset", [apple.id])).json(), approved.json());
  const after = (await send(id, 3)).json().draft;
  assert.equal(after.lines[0].confirmationState, "confirmed");
  assert.equal(after.lines[1].confirmationState, "pending");
  draft = after;
  const bread = draft.lines[2];
  await edit(bread.id, { acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null }, "/quantity");
  assert.equal((await confirm("quantity-only", [bread.id])).statusCode, 409);
  await edit(bread.id, { paidMinor: 200 });
  assert.equal((await confirm("deposit-still-held", [deposit.id, bread.id])).statusCode, 409);
  await edit(deposit.id, { paidMinor: 25 });
  const remaining = [deposit.id, bread.id];
  const final = await confirm("safe-final", remaining);
  assert.equal(final.statusCode, 200, final.body);
  assert.deepEqual((await confirm("safe-final", remaining)).json(), final.json());
  assert.equal((await send(id, 3)).json().draft.status, "confirmed");
  assert.equal((await send(id, 2)).statusCode, 409);
  assert.equal((await send("invalid-multiplier", 3, [...lines, token("1 * 1,00", 400, 250)])).statusCode, 422);
  assert.equal((await send("hidden-money", 3, [...lines, token("2 * 0,50 1,99", 400, 250)])).statusCode, 422);
  const displaced = structuredClone(lines);
  displaced[5] = token("0,25", 750, 280);
  assert.equal((await send("competing-row", 3, displaced)).statusCode, 422);
  const missing = [...lines, { ...token("1,25", 780, 560), bounds: null }];
  assert.equal((await send("missing-box", 3, missing)).statusCode, 422);
  assert.equal((await send("column-legacy-001", 2)).statusCode, 422);
  const conflicting = structuredClone(lines);
  conflicting[9]!.text = "4,25";
  assert.equal((await send("column-dispute-001", 3, conflicting)).statusCode, 422);
  const extra = [...lines, token("9,99", 780, 560)];
  assert.equal((await send("column-extra-001", 3, extra)).statusCode, 422);
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots, (SELECT count(*)::int FROM receipt_drafts) drafts");
  assert.deepEqual(effects.rows[0], { purchases: 1, lots: 2, drafts: 1 });

  const single = (await send("single-review", 3)).json().draft;
  const [item, fee] = single.lines;
  const quick = (lineId: string, patch: Record<string, unknown> = {}) => app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(single.id)}/lines/${encodeURIComponent(lineId)}/quantity`,
    payload: { operationId: "single-count-price", reviewRevision: single.reviewRevision,
      acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null, verifiedPaidMinor: 100, ...patch },
  });
  assert.equal((await quick(fee.id)).statusCode, 400);
  assert.equal((await quick(item.id, { verifiedPaidMinor: 101 })).statusCode, 409);
  assert.equal((await quick(item.id, { reviewRevision: single.reviewRevision + 1 })).statusCode, 409);
  const saved = await quick(item.id);
  assert.equal(saved.statusCode, 200, saved.body);
  const reviewed = saved.json().draft;
  assert.equal(reviewed.reviewRevision, single.reviewRevision + 1);
  assert.equal(reviewed.lines[0].confidence, 1);
  assert.equal(reviewed.lines[0].paidAmount.minor, 100);
  assert.deepEqual(reviewed.lines[0].acquisitionQuantity, { value: 1, unit: "piece" });
  assert.equal(reviewed.lines[1].confidence, fee.confidence);
  assert.deepEqual((await quick(item.id)).json(), saved.json());
  assert.equal((await quick(item.id, { verifiedPaidMinor: undefined })).statusCode, 409);
  assert.equal((await quick(item.id, { operationId: "another-single", reviewRevision: reviewed.reviewRevision })).statusCode, 409);
  assert.equal((await db.query("SELECT count(*)::int AS lots FROM stock_lots")).rows[0]?.lots, 2);
});

test("cash footer recovery requires explicit scoped deposit or stock classification before approval", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-cash-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  await app.ready();

  function token(text: string, left: number, top: number) {
    return { id: `box-${left}-${top}`, text, confidence: 1, elements: [],
      bounds: { left, top, right: left + 110, bottom: top + 36 } };
  }
  async function send(intakeId: string, version: 3 | 4, change = "0,50", footer = "A 19,00%") {
    const lines = [
      token("Markt", 100, 40), token("EUR", 750, 150),
      token("Pfardartikel", 100, 250), token("0,25", 750, 250),
      token("Pfand", 100, 380), token("0,25", 750, 380),
      token("Brot", 100, 500), token("2,00", 750, 500),
      token("SUMME", 100, 600), token("2,50", 750, 600),
      token("Euro", 100, 650), token("3,00", 750, 650),
      token("Rückgeld", 100, 700), token(change, 750, 700),
      token("Steuer %", 100, 750), token(footer, 100, 800),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const data = submission({ version, intakeId, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) });
    const part = form(data);
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": part.contentType }, payload: part.body });
  }
  assert.equal((await send("cash-legacy", 3)).statusCode, 422);
  assert.equal((await send("cash-conflict", 4, "0,51")).statusCode, 422);
  assert.equal((await send("cash-extra-price", 4, "0,50", "A 19,00")).statusCode, 422);
  for (const reviewedRole of ["deposit", "stock"] as const) {
    const id = "cash-review-" + reviewedRole;
    const created = await send(id, 4);
    assert.equal(created.statusCode, 200, created.body);
    const draft = created.json().draft;
    const [unknown, deposit] = draft.lines;
    assert.equal(unknown.role, "other");
    assert.equal(unknown.productId, undefined);
    assert.equal(unknown.acquisitionQuantity, undefined);
    const url = `/receipt-drafts/${encodeURIComponent(draft.id)}`;
    const edit = (lineId: string, payload: Record<string, unknown>) => app.inject({
      method: "PATCH", url: `${url}/lines/${encodeURIComponent(lineId)}`, payload: { paidMinor: 25, ...payload },
    });
    const guard = { reviewRevision: draft.reviewRevision, operationId: "resolve-" + id };
    assert.equal((await edit(unknown.id, {})).statusCode, 409);
    assert.equal((await edit(unknown.id, guard)).statusCode, 409);
    assert.equal((await edit(unknown.id, { reviewedRole })).statusCode, 409);
    assert.equal((await edit(deposit.id, { ...guard, reviewedRole })).statusCode, 409);
    assert.equal((await edit(unknown.id, { ...guard, reviewedRole: "discount" })).statusCode, 400);
    assert.equal((await edit(unknown.id, { ...guard, reviewedRole, reviewRevision: draft.reviewRevision + 1 })).statusCode, 409);
    const result = await edit(unknown.id, { ...guard, reviewedRole });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual((await edit(unknown.id, { ...guard, reviewedRole })).json(), result.json());
    const changed = reviewedRole === "deposit" ? "stock" : "deposit";
    assert.equal((await edit(unknown.id, { ...guard, reviewedRole: changed })).statusCode, 409);
    const restored = (await send(id, 4)).json().draft;
    assert.equal(restored.lines[0].role, reviewedRole);
    assert.equal((await edit(unknown.id, { operationId: "second-" + id, reviewRevision: restored.reviewRevision,
      reviewedRole: changed })).statusCode, 409);
    assert.equal(restored.productMatchRevision, draft.productMatchRevision + 1);
    assert.equal(restored.lines[0].productId, undefined);
    assert.equal(restored.lines[0].acquisitionQuantity, undefined);
    if (reviewedRole === "stock") {
      const unsafe = await app.inject({ method: "POST", url: `${url}/confirm`, payload: {
        operationId: "unsafe-cash-stock", reviewRevision: restored.reviewRevision,
        productMatchRevision: restored.productMatchRevision, lineIds: [unknown.id],
      } });
      assert.equal(unsafe.statusCode, 409);
    }
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("v5 independently verifies a tilted card total and keeps the clipped reference out of stock", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-tilted-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  await app.ready();

  type Lines = ReturnType<typeof submission>["lines"];
  function box(text: string, x: number, y: number, h = 50): Lines[number] {
    const left = x - 50, top = y - h / 2, right = x + 50, bottom = y + h / 2;
    return {
      id: `test-${x}-${y}`, text, confidence: 0.5, elements: [], bounds: { left, top, right, bottom },
      corners: [{ x: left, y: top + 10 }, { x: right, y: top }, { x: right, y: bottom - 10 }, { x: left, y: bottom }],
    };
  }
  const lines: Lines = [
    box("Kaufland", 200, 80), box("Preis EUR", 800, 200),
    box("Milch", 200, 420), box("1, 50 A", 800, 360),
    box("Pfandartikel", 200, 500), box("0,25 A", 800, 440),
    box("Pfardartikel", 200, 580), box("0,25 A", 800, 520),
    box("Sume", 200, 660), box("2,00", 800, 600, 80),
    box("Kartenzahlung", 200, 720), box("2,00", 800, 660),
    box("Steuer", 200, 790),
    { id: "reference", text: "TA-Nr 123456", bounds: null, confidence: null, elements: [
      { id: "tag", text: "TA-Nr", confidence: null, bounds: null },
      { id: "number", text: "123456", confidence: null, bounds: { left: 300, top: 880, right: 450, bottom: 950 } },
    ] },
  ];
  async function send(intakeId: string, version: 4 | 5, input = lines) {
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines: input,
    });
    const data = submission({ version, intakeId, lines: input, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) });
    const part = form(data);
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": part.contentType }, payload: part.body });
  }
  assert.equal((await send("tilt-legacy", 4)).statusCode, 422);
  const mismatch = structuredClone(lines);
  mismatch[11]!.text = "3,00";
  assert.equal((await send("tilt-mismatch", 5, mismatch)).statusCode, 422);
  const extra = { ...box("1,50", 700, 900), bounds: null, corners: null };
  assert.equal((await send("tilt-missing", 5, [...lines, extra])).statusCode, 422);
  assert.equal((await send("tilt-duplicate", 5, [...lines, box("2,00", 795, 607)])).statusCode, 422);
  const response = await send("tilt-review", 5);
  assert.equal(response.statusCode, 200, response.body);
  const { draft } = response.json();
  assert.equal(draft.parser.version, "android-tilted-review-v9");
  assert.equal(draft.lines[2].sourceRegion.x, 0.15);
  assert.equal(draft.lines[2].sourceRegion.price.x, 0.75);
  assert.equal(draft.lines[2].sourceRegion.price.y, 1 - (1000 - 545) / 1000 - 0.05);
  assert.equal(draft.printedTotal.minor, 200);
  assert.equal(draft.lines.length, 3);
  assert.equal(draft.lines[2].role, "other");
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}`;
  const blocked = await app.inject({ method: "POST", url: `${url}/confirm`, payload: {
    operationId: "tilt-confirm", reviewRevision: draft.reviewRevision, productMatchRevision: draft.productMatchRevision,
  } });
  assert.equal(blocked.statusCode, 409);
  const edit = await app.inject({ method: "PATCH", url: `${url}/lines/${encodeURIComponent(draft.lines[2].id)}`,
    payload: { operationId: "tilt-deposit", reviewRevision: draft.reviewRevision, paidMinor: 25, reviewedRole: "deposit" } });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.equal((await send("tilt-review", 5)).json().draft.lines[2].role, "deposit");
  const saved = await db.query("SELECT result_json->'submission'->'lines' AS evidence FROM receipt_extraction_attempts WHERE state='completed'");
  assert.deepEqual(saved.rows, [{ evidence: lines }]);
});

test("repeated price verification is scoped, atomic, replayable and never supplies a quantity or purchase", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-repeated-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  function token(text: string, left: number, top: number) {
    return { id: `row-${left}-${top}`, text, confidence: 1, elements: [],
      bounds: { left, top, right: left + 110, bottom: top + 36 } };
  }
  const lines = [
    token("EDEKA", 100, 40), token("EUR", 750, 150),
    token("Brot", 100, 220), token("1,00", 750, 220),
    token("Pfand", 100, 300), token("1,00", 750, 300),
    token("Apfel", 100, 380), token("1,00", 750, 380),
    token("Milch", 100, 460), token("2,00", 750, 460),
    token("Brot", 100, 540), token("1,00", 750, 540),
    token("SUMMEe", 100, 680), token("6,00", 750, 680),
    token("Visa", 100, 750), token("6,00", 750, 750),
  ];
  const { result, issues } = normalizeNativeReceiptOcr({
    coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
  });
  const part = form(submission({ version: 5, intakeId: "group-receipt", lines, issues,
    normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
    observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
  const created = await app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
    headers: { "content-type": part.contentType }, payload: part.body });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  const [first, deposit, skipped, different, last] = draft.lines;
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}`;
  const request = { operationId: "repeated-price-operation", reviewRevision: draft.reviewRevision,
    lineIds: [first.id, last.id], paidMinor: 100, role: "stock" };
  const save = (patch: Record<string, unknown> = {}) => app.inject({
    method: "PATCH", url: url + "/verified-prices", payload: { ...request, ...patch },
  });
  for (const ids of [[first.id], [first.id, first.id], Array.from({ length: 7 }, (_, i) => String(i))]) {
    assert.equal((await save({ lineIds: ids })).statusCode, 400);
  }
  for (const line of [deposit.id, different.id, "foreign-row"]) {
    assert.equal((await save({ lineIds: [first.id, line] })).statusCode, 409);
  }
  assert.equal((await save({ paidMinor: 200 })).statusCode, 409);
  assert.equal((await save({ reviewRevision: draft.reviewRevision + 1 })).statusCode, 409);
  assert.deepEqual((await app.inject({ method: "GET", url })).json().draft, draft);
  await db.query("INSERT INTO households(id,display_name) VALUES('household:foreign-prices','Foreign')");
  await db.query("INSERT INTO members(id,display_name) VALUES('member:foreign-prices','Foreign')");
  await db.query("INSERT INTO household_memberships(household_id,member_id) VALUES('household:foreign-prices','member:foreign-prices')");
  const foreign = () => app.inject({ method: "PATCH", url: url + "/verified-prices", payload: request,
    headers: { "x-groceries-household-id": "household:foreign-prices", "x-groceries-member-id": "member:foreign-prices" } });
  assert.equal((await foreign()).statusCode, 404);
  const [saved, concurrent] = await Promise.all([save(), save()]);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(concurrent.json(), saved.json());
  assert.equal((await foreign()).statusCode, 404);
  const updated = saved.json().draft;
  assert.equal(updated.reviewRevision, draft.reviewRevision + 1);
  assert.equal(updated.productMatchRevision, draft.productMatchRevision);
  assert.deepEqual(updated.lines, draft.lines.map((l: { id: string }) =>
    request.lineIds.includes(l.id) ? { ...l, confidence: 1 } : l));
  assert.deepEqual((await save()).json(), saved.json());
  assert.equal((await app.inject({ method: "GET", url })).json().draft.reviewRevision, updated.reviewRevision);
  assert.equal((await save({ lineIds: [first.id, skipped.id], operationId: "stale-price-check" })).statusCode, 409);
  assert.equal((await save({ lineIds: [first.id, skipped.id] })).statusCode, 409);
  assert.equal((await save({ operationId: "another-price-check", reviewRevision: updated.reviewRevision })).statusCode, 409);
  const confirm = await app.inject({ method: "POST", url: url + "/confirm", payload: {
    operationId: "missing-quantity", reviewRevision: updated.reviewRevision,
    productMatchRevision: updated.productMatchRevision, lineIds: [first.id, last.id],
  } });
  assert.equal(confirm.statusCode, 409);
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

function calculationToken(text: string, top: number, left: number) {
  const id = "row-" + top + "-" + left;
  const elements = text.split(" ").map((word, i) => ({
    id: id + "-" + i, text: word, confidence: 1,
    bounds: { left: left + 40 * i, right: left + 40 * i + 34, top, bottom: top + 36 },
  }));
  return { id, text, confidence: 1, elements, bounds: { left, top, right: elements.at(-1)!.bounds.right, bottom: top + 36 } };
}

test("v6 checks a Stk unit calculation against the preceding stock row without approving any amount", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-pieces-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  async function send(intakeId: string, options: { version?: 5 | 6; formula?: string; top?: number; label?: string; sum?: string; duplicate?: boolean } = {}) {
    const lines = [
      calculationToken("EUR", 150, 750),
      calculationToken(options.label ?? "Quark", 230, 100), calculationToken("4, 76 B", 238, 750),
      calculationToken(options.formula ?? "4 Stk x 1, 19", options.top ?? 270, 130),
      ...(options.duplicate ? [calculationToken("4 Stk x 1,19", 278, 130)] : []),
      calculationToken("Brot", 320, 100), calculationToken("1,30 B", 328, 750),
      calculationToken("Tee", 405, 100), calculationToken("1,49 B", 413, 750),
      calculationToken("SUMME", 510, 100), calculationToken(options.sum ?? "7,55", 518, 750),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const part = form(submission({ version: options.version ?? 6, intakeId, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": part.contentType }, payload: part.body });
  }
  for (const [id, options] of Object.entries({
    old: { version: 5 as const }, mismatch: { formula: "4 Stk x 1,20" },
    neighbour: { formula: "2 Stk x 0,65" }, misplaced: { top: 360 },
    duplicate: { duplicate: true }, incomplete: { formula: "4 Stk x" },
    deposit: { label: "Pfand" }, total: { sum: "7,56" }, single: { formula: "1 Stk x 4,76" },
  })) {
    const rejected = await send("pieces-" + id, options);
    assert.equal(rejected.statusCode, 422, id + rejected.body);
  }
  const created = await send("pieces-ok");
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.equal(draft.parser.version, "android-column-review-v7");
  assert.deepEqual(draft.lines.map((l: { paidAmount: { minor: number }; acquisitionQuantity?: unknown }) =>
    [l.paidAmount.minor, l.acquisitionQuantity]), [[476, { value: 4, unit: "piece" }], [130, undefined], [149, undefined]]);
  assert.ok(draft.lines[0].sourceRegion.price.x >= 0.75);
  assert.deepEqual((await send("pieces-ok")).json().draft, draft);
  for (const lineIds of [undefined, [draft.lines[0].id]]) {
    const response = await app.inject({ method: "POST", url: "/receipt-drafts/" + encodeURIComponent(draft.id) + "/confirm",
      payload: { operationId: "pieces-confirm-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision, lineIds } });
    assert.equal(response.statusCode, 409);
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("v7 verifies a weighed purchase, retains its mass and blocks unreviewed confirmation", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-weight-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  async function send(id: string, options: {
    version?: 6 | 7; formula?: string; label?: string; top?: number; sum?: string; footer?: string; deposit?: string;
  } = {}) {
    const lines = [
      calculationToken("EUR", 150, 750),
      calculationToken("Soda 0,33L. DS", 230, 100), calculationToken("1,00 A", 235, 750),
      calculationToken("EV-Pfand 0,25 EUR", 315, 100), calculationToken(options.deposit ?? "0,25*A", 320, 750),
      calculationToken(options.label ?? "Melon", 400, 100), calculationToken("6,58 B", 405, 750),
      calculationToken(options.formula ?? "4.418 kg x 1,49 EUR/Kg", options.top ?? 440, 130),
      calculationToken(options.footer ?? "SUNNE [2]", 530, 100), calculationToken(options.sum ?? "7,83", 534, 750),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const part = form(submission({ version: options.version ?? 7, intakeId: "weight-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": part.contentType }, payload: part.body });
  }
  for (const [id, options] of Object.entries({
    old: { version: 6 as const }, changed: { formula: "4.418 kg x 1,50 EUR/Kg" },
    foreign: { formula: "4.418 kg x 1,49 DKK/kg" }, missing: { formula: "4.418 kg x 1,49" },
    package: { label: "Melon 1kg" }, malformedPack: { label: "Melon 850G0G" }, misplaced: { top: 350 }, other: { label: "Pfand" },
    wrongCount: { footer: "SUNNE [3]" }, wrongTotal: { sum: "7,82" },
    wrongDeposit: { deposit: "0,24*A", sum: "7,82" },
  })) {
    const rejected = await send(id, options);
    assert.equal(rejected.statusCode, 422, id + rejected.body);
  }
  const created = await send("ok");
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.deepEqual((await send("ok")).json().draft, draft);
  const [bottle, deposit, melon] = draft.lines;
  assert.equal(draft.lines.length, 3);
  assert.equal(bottle.acquisitionQuantity, undefined);
  assert.equal(deposit.role, "deposit");
  assert.deepEqual(melon.acquisitionQuantity, { value: 4.418, unit: "kg" });
  assert.equal(melon.packageQuantity, undefined);
  assert.equal(melon.paidAmount.minor, 658);
  assert.deepEqual(melon.priceBasis, { kind: "mass", paid: melon.paidAmount, quantity: melon.acquisitionQuantity });
  const url = "/receipt-drafts/" + encodeURIComponent(draft.id);
  const replace = await app.inject({ method: "PATCH", url: url + "/lines/" + encodeURIComponent(melon.id) + "/quantity",
    payload: { operationId: "weight-to-single", reviewRevision: draft.reviewRevision, verifiedPaidMinor: 658,
      acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null } });
  assert.equal(replace.statusCode, 409);
  for (const lineIds of [undefined, [melon.id]]) {
    const blocked = await app.inject({ method: "POST", url: url + "/confirm", payload: {
      operationId: "weight-confirm-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision, lineIds,
    } });
    assert.equal(blocked.statusCode, 409);
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });

  const reviewed = await app.inject({ method: "PATCH", url: url + "/lines/" + encodeURIComponent(melon.id),
    payload: { operationId: "weight-review", reviewRevision: draft.reviewRevision, paidMinor: 658 } });
  assert.equal(reviewed.statusCode, 200, reviewed.body);
  const approve = () => app.inject({ method: "POST", url: url + "/confirm", payload: {
    operationId: "weight-explicit-approval", reviewRevision: reviewed.json().draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision, lineIds: [melon.id],
  } });
  const approved = await approve();
  assert.equal(approved.statusCode, 200, approved.body);
  assert.deepEqual((await approve()).json(), approved.json());
  const lots = await db.query(`SELECT acquired_quantity::int AS grams, normalized_unit, p.paid_minor, p.basis_json
    FROM stock_lots l JOIN price_observations p ON p.purchase_line_id=l.purchase_line_id`);
  assert.deepEqual(lots.rows, [{ grams: 4418, normalized_unit: "g", paid_minor: 658, basis_json: melon.priceBasis }]);
});

test("v8 reconciles a euro Total and EFT without trusting a total hint or approving stock", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-euro-total-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));

  async function send(id: string, version: 7 | 8 | 9 | 10, label = "Total:", paid = "€7.23", price = "€0.64", split = false) {
    const lines = [
      calculationToken("VAT: AB123", 160, 100),
      calculationToken("Eggs", 250, 100), calculationToken("€6.59", 250, 790),
      calculationToken("Hummus", 310, 100), calculationToken(price, 310, 790),
      calculationToken(label, 410, 100), calculationToken(split ? "€7.23" : "E7.23", 400, 790),
      ...(split ? [calculationToken("VAT", 482, 100), calculationToken("ANALYSIS", 480, 166)]
        : [calculationToken("VAT ANALYSIS", 480, 100)]),
      calculationToken("7.23", 560, 430),
      calculationToken("Paid by:", 650, 100), calculationToken("EFT", 650, 400), calculationToken(paid, 650, 790),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const part = form(submission({ version, intakeId: "euro-layout-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": part.contentType }, payload: part.body });
  }
  assert.equal((await send("old", 7)).statusCode, 422);
  assert.equal((await send("foreign", 8, "SUMA PLN")).statusCode, 422);
  assert.equal((await send("tax", 8, "Total TVA")).statusCode, 422);
  assert.equal((await send("wrong-tender", 8, "Total:", "€7.24")).statusCode, 422);
  assert.equal((await send("wrong-items", 8, "Total:", "€7.23", "€0.65")).statusCode, 422);
  const created = await send("ok", 8);
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.deepEqual((await send("ok", 8)).json().draft, draft);
  assert.equal(draft.parser.version, "android-column-review-v7");
  assert.equal(draft.printedTotal.minor, 723);
  assert.deepEqual(draft.lines.map((l: { paidAmount: { minor: number }; acquisitionQuantity?: unknown }) =>
    [l.paidAmount.minor, l.acquisitionQuantity]), [[659, undefined], [64, undefined]]);
  assert.equal(draft.lines[0].sourceRegion.price.x, 0.79);
  const url = "/receipt-drafts/" + encodeURIComponent(draft.id);
  for (const lineIds of [undefined, [draft.lines[0].id]]) {
    const blocked = await app.inject({ method: "POST", url: url + "/confirm", payload: {
      operationId: "euro-confirm-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision, lineIds,
    } });
    assert.equal(blocked.statusCode, 409);
  }
  assert.equal((await send("split-old", 9, "Total:", "€7.23", "€0.64", true)).statusCode, 422);
  assert.equal((await send("split-conflict", 10, "Total:", "€7.24", "€0.64", true)).statusCode, 422);
  const split = await send("split", 10, "Total:", "€7.23", "€0.64", true);
  assert.equal(split.statusCode, 200, split.body);
  const recovered = split.json().draft;
  assert.equal(recovered.printedTotal.minor, 723);
  assert.equal(recovered.lines.length, 2);
  for (const row of recovered.lines) {
    assert.equal(row.acquisitionQuantity, undefined);
    assert.ok(row.confidence <= 0.2);
  }
  assert.deepEqual((await send("split", 10, "Total:", "€7.23", "€0.64", true)).json().draft, recovered);
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("v9 recovers separate tagged charges without using the sum to decide row ownership", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-tagged-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  async function send(id: string, version: 8 | 9, payment = "3,75", secondTop = 300) {
    const lines = [
      calculationToken("EUR", 150, 750),
      calculationToken("Milk", 220, 100), calculationToken("1, 25 A", 221, 750),
      calculationToken("Tea", 300, 100), calculationToken("2, 50 B", secondTop, 750),
      calculationToken("SUMME", 420, 100), calculationToken("EUR", 420, 550), calculationToken("3,75", 420, 750),
      calculationToken("Geg. VISA", 480, 100), calculationToken("EUR", 480, 550), calculationToken(payment, 480, 750),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const data = form(submission({ version, intakeId: "tagged-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": data.contentType }, payload: data.body });
  }
  const legacy = await send("previous", 8);
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.json().draft.parser.version, "android-ordered-columns-v6");
  assert.equal((await send("competing", 9, "3,75", 228)).statusCode, 422);
  assert.equal((await send("payment", 9, "3,76")).statusCode, 422);
  const created = await send("ok", 9);
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.deepEqual((await send("ok", 9)).json().draft, draft);
  assert.equal(draft.lines.length, 2);
  assert.equal(draft.lines[0].rawText, "Milk");
  assert.equal(draft.lines[0].paidAmount.minor, 125);
  assert.equal(draft.lines[1].rawText, "Tea");
  assert.equal(draft.lines[1].paidAmount.minor, 250);
  for (const row of draft.lines) {
    assert.equal(row.acquisitionQuantity, undefined);
    assert.ok(row.confidence <= 0.2);
    assert.equal(row.sourceRegion.price.x, 0.75);
  }
  for (const lineIds of [undefined, [draft.lines[0].id], draft.lines.map((l: { id: string }) => l.id)]) {
    const response = await app.inject({ method: "POST", url: "/receipt-drafts/" + encodeURIComponent(draft.id) + "/confirm",
      payload: { operationId: "tagged-blocked-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision, lineIds } });
    assert.equal(response.statusCode, 409);
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("v11 counted EUR purchases replay as held drafts and cannot confirm by selecting every row", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-counted-eur-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  async function send(id: string, version: 10 | 11, payment = "5,80 EUR", secondTop = 280, count = 3) {
    const lines = [
      calculationToken("Shop", 40, 100),
      calculationToken("Oil", 210, 100), calculationToken("2,44 EUR A", 212, 740),
      calculationToken("Spread", 280, 100), calculationToken("2,07 EUR B", secondTop, 740),
      calculationToken("Fruit", 350, 100), calculationToken("1,29 EUR A", 352, 740),
      calculationToken("MONTANT DU", 450, 100), calculationToken("5,80 EUR", 452, 765),
      calculationToken("CB SANS CONTACT", 510, 100), calculationToken(payment, 512, 765),
      calculationToken("Nombre d'articles vendus= " + count, 580, 100),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const data = form(submission({ version, intakeId: "counted-eur-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": data.contentType }, payload: data.body });
  }
  assert.equal((await send("previous", 10)).statusCode, 422);
  assert.equal((await send("payment", 11, "5,81 EUR")).statusCode, 422);
  assert.equal((await send("shift", 11, "5,80 EUR", 213)).statusCode, 422);
  assert.equal((await send("count", 11, "5,80 EUR", 280, 4)).statusCode, 422);
  const created = await send("ok", 11);
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.deepEqual((await send("ok", 11)).json().draft, draft);
  assert.equal(draft.parser.version, "android-column-review-v7");
  assert.equal(draft.storeName, "Unknown store");
  assert.equal(draft.printedTotal.minor, 580);
  assert.deepEqual(draft.lines.map((l: { rawText: string; paidAmount: { minor: number } }) =>
    [l.rawText, l.paidAmount.minor]), [["Oil", 244], ["Spread", 207], ["Fruit", 129]]);
  for (const row of draft.lines) {
    assert.equal(row.acquisitionQuantity, undefined);
    assert.ok(row.confidence <= 0.2);
    assert.notEqual(row.confirmationState, "confirmed");
    assert.equal(row.sourceRegion.price.x, 0.74);
  }
  for (const lineIds of [undefined, [draft.lines[0].id], draft.lines.map((l: { id: string }) => l.id)]) {
    const response = await app.inject({ method: "POST", url: "/receipt-drafts/" + encodeURIComponent(draft.id) + "/confirm",
      payload: { operationId: "counted-not-reviewed-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision, lineIds } });
    assert.equal(response.statusCode, 409);
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("v12 checks split piece calculations against the card payment and tax table before review", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-split-pieces-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  async function send(id: string, version: 11 | 12, unit = "1,79", paid = "8,16", secondTop = 365) {
    const row = (top: number, ...cells: string[]) =>
      cells.map((text, i) => calculationToken(text, top, [90, 320, 520, 750][i]!));
    const lines = [
      calculationToken("EUR", 140, 750),
      calculationToken("Dark chocolate", 200, 90), calculationToken("3,58 B", 202, 750),
      calculationToken("2 Stk x", 245, 160), calculationToken(unit, 244, 340),
      calculationToken("Milk chocolate", 320, 90), calculationToken("3,58 B", 322, 750),
      calculationToken("2 Stk x", secondTop, 160), calculationToken("1,79", 365, 340),
      calculationToken("Oats", 425, 90), calculationToken("1,00 B", 427, 750),
      calculationToken("SUMME", 510, 90), calculationToken("EUR", 510, 520), calculationToken("8,16", 510, 750),
      calculationToken("Geg. VISA", 590, 90), calculationToken("EUR", 590, 520), calculationToken(paid, 590, 750),
      ...row(680, "Steuer %", "Netto", "Steuer", "Brutto"),
      ...row(750, "B= 7,0%", "7,63", "0,53", "8,16"),
      ...row(820, "Gesamtbetrag", "7,63", "0,53", "8,16"),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const data = form(submission({ version, intakeId: "split-pieces-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": data.contentType }, payload: data.body });
  }
  assert.equal((await send("previous", 11)).statusCode, 422);
  assert.equal((await send("wrong-unit", 12, "1,78")).statusCode, 422);
  assert.equal((await send("wrong-card", 12, "1,79", "8,15")).statusCode, 422);
  assert.equal((await send("shift", 12, "1,79", "8,16", 246)).statusCode, 422);
  const created = await send("ok", 12);
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.deepEqual((await send("ok", 12)).json().draft, draft);
  assert.equal(draft.printedTotal.minor, 816);
  assert.equal(draft.storeName, "Unknown store");
  assert.deepEqual(draft.lines.map((l: { rawText: string; acquisitionQuantity?: { value: number }; paidAmount: { minor: number } }) =>
    [l.rawText, l.acquisitionQuantity?.value, l.paidAmount.minor]),
  [["Dark chocolate", 2, 358], ["Milk chocolate", 2, 358], ["Oats", undefined, 100]]);
  for (const line of draft.lines) {
    assert.equal(line.sourceRegion.price.x, 0.75);
    assert.ok(line.confidence <= 0.2);
    assert.notEqual(line.confirmationState, "confirmed");
  }
  for (const lineIds of [undefined, [draft.lines[0].id], draft.lines.map((l: { id: string }) => l.id)]) {
    const response = await app.inject({ method: "POST", url: "/receipt-drafts/" + encodeURIComponent(draft.id) + "/confirm",
      payload: { operationId: "split-not-reviewed-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision, lineIds } });
    assert.equal(response.statusCode, 409);
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("international tables hold item prices and keep a basket reduction out of stock", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-euro-table-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));
  async function send(id: string, version: 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20, rows: string[][]) {
    const imageHeight = rows.length > 12 ? 1600 : 1000;
    const lines = rows.flatMap((cells, i) => cells.map((text, j) => {
      // Align the tagged item charges with their respective payment columns.
      const tagged = (rows[0]?.[0] === "DESCRIZIONE" && /^\d+,\d{2} [CD]$/.test(text))
        || (rows[0]?.[0] === "MARCHE U" && /^\d+\.\d{2} [e€] \d+$/.test(text));
      const priceLeft = tagged ? 700 : 740;
      const left = cells.length === 4 ? [100, 300, 540, 740][j]! : j === 0 ? 100 : j === cells.length - 1 ? priceLeft : 460;
      const factor = /^0[.]\d+ X/.test(text);
      return calculationToken(text, imageHeight * 0.15 + i * (rows.some(row => row[0] === "0.500 X") ? 60 : 65),
        factor ? 300 : left);
    }));
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight, rotationDegrees: 0, lines,
    });
    const data = form(submission({ version, imageHeight, intakeId: "euro-table-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) }));
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": data.contentType }, payload: data.body });
  }
  const french = [
    ["Designation", "MONTANT €"], ["Vendeur 2 GERANT"], ["#Milk", "1.95"], ["#Milk", "1.95"],
    ["AVANTAGE PRIX D'AMI 3%", "-0.12"], ["TOTAL", "3.78"], ["CARTE CREDIT", "3.78"],
    ["Tva 1 5.50%", "3.58", "0.20"], ["Total Tva", "0.20"],
  ];
  const italian = [
    ["DESCRIZIONE", "PREZZO IVA"], ["++Chocolate", "1,65 C"], ["Latte", "0,79 D"], ["Cola", "1,49 D"],
    ["ARTICOLI", "3"], ["TOTALE COWPLESSIVO €", "3,93"], ["DI CUI IVA", "056"],
    ["PAGAMENTO ELETTRONICO", "3,93"], ["RESTO", "0,00"], ["IMPORTO PAGATO", "3,93"],
    ["C: IVA 10,00%"], ["D: IVA 22,00%"],
  ];
  const dutch = [
    ["LIDL"], ["OMSCHRIJVING", "EUR"], ["Pears", "10,00 B"], ["Lidl Plus korting", "-0,80"],
    ["Juice", "5,99 C"], ["Oil", "10,35 B"], ["Aantal", "3 art."], ["Totaal", "25,54"],
    ["Bankpas", "25,54"], ["Kopie Kaarthouder"], ["Kaartbetaling", "Totaal EUR 25,54"],
    ["Betaling gelukt"], ["Bedr.Excl", "BTW", "Bedr.Incl"], ["B9", "17,94", "1,61", "19,55"],
    ["C 21", "4,95", "1,04", "5,99"], ["Jouw totale besparing is"], ["0,80 EUR"],
  ];
  const departments = [
    ["MONOPRIX"], ["OPERATION: VENTE"], ["FRUITS/LEGUMES..."], ["T Apples", "3.00 EUR"],
    ["T Pears", "4.00 EUR"], ["T Oranges", "3.12 EUR"], ["TOTAL HORS PROMOTION:", "10.12 EUR"],
    ["NOMBRE D'ARTICLES", "3"], ["RESTE A PAYER", "10.12 EUR"], ["PAIEMENT"], ["CARTE", "10.12 EUR"],
    ["NOMBRE D'ARTICLES : 3"], ["VENTILATION PAR TAUX TVA"], ["CODE TAUX TOT.HT", "T.V.A T.T.C"],
    ["6", "5.50%", "9.5924 0.5276 10.12"], ["TOTAL TVA", "9.5924 0.5276 10.12"],
  ];
  const promotion = [
    ["Designation", "MONTANT €"], ["Vendeur 6 GERANT"],
    ["#Granola", "4.99"], ["#Tomatoes", "1.25"], ["#Chocolate", "4.39"],
    ["#*Milk", "1.79"], ["(Prix Promotion)"], ["AVANTAGE PRIX D'AMI 3%", "-0.32"],
    ["TOTAL", "12.10"], ["CARTE CREDIT", "12.10"],
    ["Tva 1 5.50%", "11.47", "0.63"], ["Total Tva", "0.63"],
  ];
  const multibuy = [
    ["TESCO"], ["SPREAD", "EUR1.50"], ["BEANS", "EURO.62"], ["BEANS", "EURO.62"],
    ["TOTAL", "EUR2.74"], ["MULTIBUY SAVINGS"], ["TOTAL SAVINGS", "-0.25"],
    ["CC Spread", "-0.25"], ["TOTAL TO PAY", "2.49"], ["Debit Mastercard", "2.49"],
    ["CHANGE DUE", "EUR0.00"], ["Qualifying Spend", "2.49"],
  ];
  await db.query("INSERT INTO products(id,kind,display_name) VALUES('saved-beans','packaged','Beans')");
  await db.query(`INSERT INTO product_aliases(id, household_scope, household_id, store_name,
    normalized_store_name, raw_label, normalized_label, product_id, confirmed_at, package_signature)
    VALUES('saved-beans-alias','household:legacy','household:legacy','Tesco',
      'tesco','BEANS','beans','saved-beans',now(),'')`);
  const codes = [
    ["MARCHE U"], ["Apples", "1.05 € 11"], ["Pears", "1.06 e 1"], ["Soap", "1.20 € 13"],
    ["TOTAL", "3 Article(s)", "3.31 e"], ["CB SANS CONTACT VX", "EUR", "3.31 €"],
    ["11 / 5.50", "2.00 €", "0.11 €", "2.11 €"], ["13 / 20.00", "1.00 €", "0.20 €", "1.20 €"],
    ["TOTAL TVA", "3.00 €", "0.31 €", "3.31 €"], ["Nbre de lignes de vente ticket: 3"],
  ];
  const balance = [
    ["NATURALIA"], ["Vous avez été servi(e) par Marie"], ["Beer", "2,80€"], ["Juice", "2,69€"],
    ["Chips", "2,45€"], ["Biscuits", "2, 15#"], ["TOTAL HORS AVANTAGES", "10,09€"],
    ["NOMBRE D' ARTICLES:", "4"], ["Total", "10,09€"], ["RESTE A PAYER", "10,09€"], ["PAIEMENT"],
    ["CB EMV", "10,09e"], ["Rendu (ESPECES)", "0,00€"], ["Vente à emporter"], ["TVA", "H.T. T.V.A."],
    ["TVA 5.50 5,5%", "9,56", "0,53", "10,09"], ["Total TVA", "9,56 0,53", "10,09"], ["4 Article(s)"],
  ];
  const decimal = [
    ...french.slice(0, 2), ["#Pears"], ["0.500 X", "2.00", "1.00"], ["#Apples"], ["0.58 X 5.00", "2.90"],
    ...french.slice(4),
  ];
  const mixed = [...decimal.slice(0, 4), ["#Apples", "2.90"], ...french.slice(4)];
  const previous = { 13: 12, 14: 13, 16: 15, 17: 16, 18: 17, 19: 18, 20: 19 } as const;
  for (const [id, rows, expected, version, payment, total] of [
    ["fr", french, [195, 195, -12], 13, 6, 378], ["it", italian, [165, 79, 149], 13, 7, 393],
    ["nl", dutch, [1000, -80, 599, 1035], 14, 8, 2554],
    ["departments", departments, [300, 400, 312], 14, 10, 1012],
    ["promotion", promotion, [499, 125, 439, 179, -32], 16, 9, 1210],
    ["multibuy", multibuy, [150, 62, 62, -25], 17, 9, 249],
    ["codes", codes, [105, 106, 120], 18, 5, 331],
    ["mixed", mixed, [100, 290, -12], 20, 7, 378],
    ["decimal", decimal, [100, 290, -12], 19, 8, 378],
    ["balance", balance, [280, 269, 245, 215], 18, 11, 1009],
  ] as const) {
    assert.equal((await send(id + "-old", previous[version], rows)).statusCode, 422);
    const wrongPayment = structuredClone(rows);
    const tender = wrongPayment[payment]!;
    tender[tender.length - 1] = id === "codes" ? "3.30 €" : id === "balance" ? "10,08e" : "3.77";
    assert.equal((await send(id + "-mismatch", version, wrongPayment)).statusCode, 422);
    const created = await send(id, version, rows);
    assert.equal(created.statusCode, 200, created.body);
    const draft = created.json().draft;
    assert.deepEqual((await send(id, version, rows)).json().draft, draft);
    assert.equal(draft.lines.length, expected.length);
    if (id === "multibuy") {
      for (const line of draft.lines.slice(1, 3)) {
        assert.equal(line.productId, "saved-beans");
        assert.equal(line.confidence, 0);
        assert.equal(line.acquisitionQuantity, undefined);
      }
    }
    assert.equal(draft.printedTotal.minor, total);
    for (const [index, item] of draft.lines.entries()) {
      assert.equal(item.paidAmount.minor, expected[index]);
      assert.equal(item.role, expected[index]! < 0 ? "discount" : "stock");
      if (item.role === "discount") assert.equal(item.productId, undefined);
      assert.equal(item.acquisitionQuantity, undefined);
      assert.equal(item.sourceRegion.price.x, id === "it" || id === "codes" ? 0.70 : 0.74);
      assert.ok(item.confidence <= 0.2);
      assert.notEqual(item.confirmationState, "confirmed");
    }
    for (const lineIds of [undefined, [draft.lines[0].id], draft.lines.map((l: { id: string }) => l.id)]) {
      const response = await app.inject({ method: "POST", url: "/receipt-drafts/" + encodeURIComponent(draft.id) + "/confirm",
        payload: { operationId: "held-" + id + "-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
          productMatchRevision: draft.productMatchRevision, lineIds } });
      assert.equal(response.statusCode, 409);
    }
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});

test("v15 derives unit counts on the server and still blocks every unreviewed selection", async (t) => {
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "groceries-unit-column-"));
  const app = Fastify();
  t.after(async () => { await app.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(multipart);
  registerP1Routes(app, db, createNodeP1RouteDependencies({ receiptMediaStore: createLocalReceiptMediaStore(root) }, {}, "linux"));

  async function send(id: string, version: 14 | 15, count = "2", paid = "2,48", forged = false) {
    const row = (y: number, cells: [number, string][]) =>
      cells.map(([x, text]) => calculationToken(text, y, x));
    const lines = [
      ...row(150, [[100, "Article"], [460, "P.U.EUR Qté"], [820, "EUR"]]),
      ...row(220, [[100, "Milk 500 g"], [460, "0,99"], [500, count], [740, "1,98 A T"]]),
      ...row(290, [[100, "Tea"], [460, "0,50"], [500, "1"], [740, "0,50 A T"]]),
      ...row(360, [[100, "Nombre de lignes: 2"]]),
      ...row(430, [[100, "A payer"], [820, "2,48"]]),
      ...row(500, [[740, "2,35 HT"]]),
      ...row(570, [[100, "Total éligible TR (T):"], [820, "2,48"]]),
      ...row(640, [[100, "Carte"], [820, paid]]),
      ...row(710, [[100, "TVA Taux MONT.TTC MONT.TVA"], [740, "TOTAL HT"]]),
      ...row(780, [[100, "A 5,5%"], [460, "2,48 0,13"], [820, "2,35"]]),
    ];
    const { result, issues } = normalizeNativeReceiptOcr({
      coordinateSystem: "mlkit-image-pixels", imageWidth: 1000, imageHeight: 1000, rotationDegrees: 0, lines,
    });
    const data = submission({ version, intakeId: "unit-column-" + id, lines, issues,
      normalized: { ...result, provider: "android-mlkit-latin", capturedAt: undefined },
      observationSha256: sha(Buffer.from(canonicalNormalizedReceiptOcrJson(result))) });
    if (forged) Object.assign(data.normalized.observations[3]!, { unitColumn: { count: 99, unitMinor: 2, priceY: 0.5 } });
    const part = form(data);
    return app.inject({ method: "POST", url: "/receipt-drafts/from-observations",
      headers: { "content-type": part.contentType }, payload: part.body });
  }
  assert.equal((await send("old", 14)).statusCode, 422);
  assert.equal((await send("count", 15, "3")).statusCode, 422);
  assert.equal((await send("payment", 15, "2", "2,47")).statusCode, 422);
  assert.equal((await send("forged", 15, "2", "2,48", true)).statusCode, 400);
  const created = await send("ok", 15);
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json().draft;
  assert.deepEqual((await send("ok", 15)).json().draft, draft);
  assert.deepEqual(draft.lines.map((l: { acquisitionQuantity: { value: number }; paidAmount: { minor: number } }) =>
    [l.acquisitionQuantity.value, l.paidAmount.minor]), [[2, 198], [1, 50]]);
  for (const item of draft.lines) {
    assert.equal(item.sourceRegion.price.x, 0.74);
    assert.ok(item.confidence <= 0.2);
    assert.notEqual(item.confirmationState, "confirmed");
  }
  for (const lineIds of [undefined, [draft.lines[0].id], draft.lines.map((l: { id: string }) => l.id)]) {
    const response = await app.inject({ method: "POST", url: "/receipt-drafts/" + encodeURIComponent(draft.id) + "/confirm",
      payload: { operationId: "unit-check-" + (lineIds?.length ?? 0), reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision, lineIds } });
    assert.equal(response.statusCode, 409);
  }
  const effects = await db.query("SELECT (SELECT count(*)::int FROM purchases) purchases, (SELECT count(*)::int FROM stock_lots) lots");
  assert.deepEqual(effects.rows[0], { purchases: 0, lots: 0 });
});
