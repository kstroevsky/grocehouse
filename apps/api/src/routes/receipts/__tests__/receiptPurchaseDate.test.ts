import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { canonicalJson } from "../../../canonicalJson.js";
import { createHouseholdTransferPendingState, decodeHouseholdTransferPendingState } from "../../../household/householdTransferPendingState.js";
import { createTestServer } from "../../../testing/testServer.js";

const originalDate = "2026-12-03T08:30:00.000Z";
const correctedDate = "2026-07-14T20:45:00.000Z";
const postgresDatabaseUrl = process.env.GROCERIES_TRANSACTION_POSTGRES_URL;

test("purchase date edits preserve evidence, guard revisions and replay, and enforce household access", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/receipt-drafts/manual",
    payload: {
      operationId: "purchase-date-fixture-create-001",
      storeName: "Purchase date test market",
      purchasedAt: originalDate,
      printedTotalMinor: 399,
      lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 399 }],
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const original = created.json<{ draft: ReceiptDraft }>().draft;
  const url = `/receipt-drafts/${encodeURIComponent(original.id)}/purchased-at`;
  const edit = (operationId: string, purchasedAt: string, reviewRevision: number, headers?: Record<string, string>) =>
    app.inject({ method: "PATCH", url, headers, payload: { operationId, purchasedAt, reviewRevision, eventAt: originalDate } });

  const first = await edit("purchase-date-change-001", correctedDate, original.reviewRevision!);
  assert.equal(first.statusCode, 200, first.body);
  const updated = first.json<{ draft: ReceiptDraft }>().draft;
  assert.equal(updated.purchasedAt, correctedDate);
  assert.equal(updated.reviewRevision, original.reviewRevision! + 1);
  assert.equal(updated.productMatchRevision, original.productMatchRevision);
  assert.deepEqual(updated.lines, original.lines);
  assert.deepEqual(updated.printedTotal, original.printedTotal);
  assert.deepEqual(updated.parser, original.parser);
  const stored = await db.query<{ purchased_at: string | Date }>(
    "SELECT purchased_at FROM receipt_drafts WHERE id=$1", [original.id],
  );
  assert.equal(new Date(stored.rows[0]!.purchased_at).toISOString(), correctedDate);

  const replay = await edit("purchase-date-change-001", correctedDate, original.reviewRevision!);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), first.json());
  const conflictingReplay = await edit("purchase-date-change-001", originalDate, original.reviewRevision!);
  assert.equal(conflictingReplay.statusCode, 409, conflictingReplay.body);
  const stale = await edit("purchase-date-stale-001", originalDate, original.reviewRevision!);
  assert.equal(stale.statusCode, 409, stale.body);

  const unchanged = await edit("purchase-date-unchanged-001", correctedDate, updated.reviewRevision!);
  assert.equal(unchanged.statusCode, 200, unchanged.body);
  assert.deepEqual(unchanged.json<{ draft: ReceiptDraft }>().draft, updated);
  assert.deepEqual((await edit("purchase-date-unchanged-001", correctedDate, updated.reviewRevision!)).json(), unchanged.json());

  for (const invalid of ["yesterday", "2026-02-30T12:00:00.000Z", "2026-07-14", "2026-07-14T20:45:00+02:00"]) {
    const response = await edit("purchase-date-invalid-001", invalid, updated.reviewRevision!);
    assert.equal(response.statusCode, 400, `${invalid}: ${response.body}`);
  }
  const withoutRevision = await app.inject({ method: "PATCH", url, payload: { operationId: "purchase-date-no-revision-001", purchasedAt: correctedDate } });
  assert.equal(withoutRevision.statusCode, 400);

  await db.query("INSERT INTO households(id,display_name) VALUES('household:foreign-date','Foreign')");
  await db.query("INSERT INTO members(id,display_name) VALUES('member:foreign-date','Foreign')");
  await db.query("INSERT INTO household_memberships(household_id,member_id) VALUES('household:foreign-date','member:foreign-date')");
  const foreign = await edit("purchase-date-foreign-001", originalDate, updated.reviewRevision!, {
    "x-groceries-household-id": "household:foreign-date",
    "x-groceries-member-id": "member:foreign-date",
  });
  assert.equal(foreign.statusCode, 404, foreign.body);

  const confirmed = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(original.id)}/confirm`,
    payload: {
      operationId: "purchase-date-confirm-operation-001",
      reviewRevision: updated.reviewRevision,
      productMatchRevision: updated.productMatchRevision,
    },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const purchase = await db.query<{ purchased_at: string | Date }>(
    "SELECT purchased_at FROM purchases WHERE receipt_draft_id=$1", [original.id],
  );
  assert.equal(new Date(purchase.rows[0]!.purchased_at).toISOString(), correctedDate);
  const afterConfirmation = await edit("purchase-date-confirmed-001", originalDate, updated.reviewRevision!);
  assert.equal(afterConfirmation.statusCode, 409, afterConfirmation.body);
  const last = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(original.id)}` });
  assert.equal(last.json<{ draft: ReceiptDraft }>().draft.purchasedAt, correctedDate);
});

test("corrected dates refresh duplicate identity and duplicate review in the same transaction", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const makeDraft = async (operationId: string, purchasedAt: string) => {
    const response = await app.inject({
      method: "POST", url: "/receipt-drafts/manual",
      payload: {
        operationId,
        storeName: "Date identity market",
        purchasedAt,
        printedTotalMinor: 399,
        lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 399 }],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReceiptDraft }>().draft;
  };

  const first = await makeDraft("purchase-date-identity-first-001", originalDate);
  const second = await makeDraft("purchase-date-identity-second-001", correctedDate);
  assert.equal(first.duplicateReview?.state, "clear");
  assert.equal(second.duplicateReview?.state, "clear");

  const originalIdentity = await db.query<{ retailer_identity_key: string; content_fingerprint: string }>(
    "SELECT retailer_identity_key, content_fingerprint FROM receipt_import_identities WHERE draft_id=$1",
    [first.id],
  );
  const url = `/receipt-drafts/${encodeURIComponent(first.id)}/purchased-at`;
  const edit = (operationId: string, purchasedAt: string, reviewRevision: number) => app.inject({
    method: "PATCH", url, payload: { operationId, purchasedAt, reviewRevision },
  });
  const changed = await edit("purchase-date-identity-change-001", correctedDate, first.reviewRevision!);
  assert.equal(changed.statusCode, 200, changed.body);
  const changedDraft = changed.json<{ draft: ReceiptDraft }>().draft;
  assert.equal(changedDraft.duplicateReview?.state, "needs_review");
  assert.equal(changedDraft.duplicateReview?.matchedDraftId, second.id);
  const correctedIdentity = await db.query<{ retailer_identity_key: string; content_fingerprint: string }>(
    "SELECT retailer_identity_key, content_fingerprint FROM receipt_import_identities WHERE draft_id=$1",
    [first.id],
  );
  assert.notDeepEqual(correctedIdentity.rows[0], originalIdentity.rows[0]);

  const reverted = await edit("purchase-date-identity-revert-001", originalDate, changedDraft.reviewRevision!);
  assert.equal(reverted.statusCode, 200, reverted.body);
  assert.equal(reverted.json<{ draft: ReceiptDraft }>().draft.duplicateReview?.state, "clear");
  const restoredIdentity = await db.query<{ retailer_identity_key: string; content_fingerprint: string }>(
    "SELECT retailer_identity_key, content_fingerprint FROM receipt_import_identities WHERE draft_id=$1",
    [first.id],
  );
  assert.deepEqual(restoredIdentity.rows[0], originalIdentity.rows[0]);
});

test("date correction reopens resolved duplicate review even when the matched source is unchanged", async (context) => {
  const { app } = await createTestServer();
  context.after(() => app.close());

  const makeDraft = async (operationId: string) => {
    const response = await app.inject({
      method: "POST", url: "/receipt-drafts/manual",
      payload: {
        operationId,
        storeName: "Repeated source market",
        purchasedAt: originalDate,
        printedTotalMinor: 399,
        lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 399 }],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReceiptDraft }>().draft;
  };

  const first = await makeDraft("purchase-date-source-first-001");
  const second = await makeDraft("purchase-date-source-second-001");
  assert.equal(second.duplicateReview?.matchedDraftId, first.id);
  assert.equal(second.duplicateReview?.reason, "source_hash");

  const resolved = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(second.id)}/duplicate-review`,
    payload: {
      operationId: "purchase-date-resolve-001",
      reviewRevision: second.reviewRevision,
      action: "distinct_purchase",
    },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const resolvedDraft = resolved.json<{ draft: ReceiptDraft }>().draft;
  assert.equal(resolvedDraft.duplicateReview?.state, "distinct_purchase");

  const changed = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(second.id)}/purchased-at`,
    payload: {
      operationId: "purchase-date-source-change-001",
      reviewRevision: resolvedDraft.reviewRevision,
      purchasedAt: correctedDate,
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  const changedDraft = changed.json<{ draft: ReceiptDraft }>().draft;
  assert.equal(changedDraft.duplicateReview?.state, "needs_review");
  assert.equal(changedDraft.duplicateReview?.matchedDraftId, first.id);
  assert.equal(changedDraft.duplicateReview?.reason, "source_hash");
});

test("date correction refreshes other drafts that matched the previous receipt date", async (context) => {
  const { app } = await createTestServer();
  context.after(() => app.close());

  const makeDraft = async (operationId: string, label: string) => {
    const response = await app.inject({
      method: "POST", url: "/receipt-drafts/manual",
      payload: {
        operationId,
        storeName: "Shared retailer and date",
        purchasedAt: originalDate,
        printedTotalMinor: 399,
        lines: [{ label, quantity: { value: 1, unit: "piece" }, paidMinor: 399 }],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReceiptDraft }>().draft;
  };

  const first = await makeDraft("purchase-date-referenced-first-001", "Apples");
  const second = await makeDraft("purchase-date-referenced-second-001", "Oranges");
  assert.equal(second.duplicateReview?.matchedDraftId, first.id);
  assert.equal(second.duplicateReview?.reason, "retailer_time_total");

  const resolved = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(second.id)}/duplicate-review`,
    payload: {
      operationId: "purchase-date-referenced-resolve-001",
      reviewRevision: second.reviewRevision,
      action: "distinct_purchase",
    },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const resolvedRevision = resolved.json<{ draft: ReceiptDraft }>().draft.reviewRevision!;

  const changed = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(first.id)}/purchased-at`,
    payload: {
      operationId: "purchase-date-referenced-change-001",
      reviewRevision: first.reviewRevision,
      purchasedAt: correctedDate,
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const refreshed = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(second.id)}` });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const secondAfterEdit = refreshed.json<{ draft: ReceiptDraft }>().draft;
  assert.deepEqual(secondAfterEdit.duplicateReview, { state: "clear" });
  assert.equal(secondAfterEdit.reviewRevision, resolvedRevision + 1);

  const staleDecision = await app.inject({
    method: "PATCH", url: `/receipt-drafts/${encodeURIComponent(second.id)}/duplicate-review`,
    payload: {
      operationId: "purchase-date-referenced-stale-001",
      reviewRevision: resolvedRevision,
      action: "distinct_purchase",
    },
  });
  assert.equal(staleDecision.statusCode, 409, staleDecision.body);
});

test("date correction updates an existing partially confirmed purchase", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  const created = await app.inject({
    method: "POST", url: "/receipt-drafts/from-fixture",
    payload: { intakeId: "purchase-date-partial-001", fixtureId: "edeka", originalName: "partial-date-test.png" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{ draft: ReceiptDraft }>().draft;
  const firstLine = draft.lines.find((line) => line.role === "stock");
  assert.ok(firstLine);
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}`;

  const partial = await app.inject({
    method: "POST", url: `${url}/confirm`,
    payload: {
      operationId: "purchase-date-partial-confirm-001", reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision, lineIds: [firstLine.id],
    },
  });
  assert.equal(partial.statusCode, 200, partial.body);
  const confirmation = partial.json<{ confirmation: { purchaseId: string; fullyConfirmed: boolean } }>().confirmation;
  assert.equal(confirmation.fullyConfirmed, false);

  const edit = await app.inject({
    method: "PATCH", url: `${url}/purchased-at`,
    payload: {
      operationId: "purchase-date-partial-correct-001", reviewRevision: draft.reviewRevision,
      purchasedAt: correctedDate,
    },
  });
  assert.equal(edit.statusCode, 200, edit.body);
  const corrected = edit.json<{ draft: ReceiptDraft }>().draft;
  assert.equal(corrected.lines.find((line) => line.id === firstLine.id)?.confirmationState, "confirmed");
  const purchase = await db.query<{ id: string; purchased_at: string | Date }>(
    "SELECT id, purchased_at FROM purchases WHERE receipt_draft_id=$1", [draft.id],
  );
  assert.equal(purchase.rows[0]?.id, confirmation.purchaseId);
  assert.equal(new Date(purchase.rows[0]!.purchased_at).toISOString(), correctedDate);

  const final = await app.inject({
    method: "POST", url: `${url}/confirm`,
    payload: {
      operationId: "purchase-date-partial-finish-001", reviewRevision: corrected.reviewRevision,
      productMatchRevision: corrected.productMatchRevision,
      lineIds: corrected.lines.filter((line) => line.confirmationState !== "confirmed").map((line) => line.id),
    },
  });
  assert.equal(final.statusCode, 200, final.body);
  const finished = await app.inject({ method: "GET", url });
  const finishedDraft = finished.json<{ draft: ReceiptDraft & { status: string } }>().draft;
  assert.equal(finishedDraft.status, "confirmed");
  assert.equal(finishedDraft.purchasedAt, correctedDate);
});

test("pending purchase date edits retain their payload through household transfer validation", () => {
  const payloadJson = canonicalJson({ draftId: "draft-date-001", purchasedAt: correctedDate, reviewRevision: 3 });
  const digest = (value: string) => {
    let hash = 0x811c9dc5;
    for (const character of value) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193);
    }
    return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
  };
  const operation = {
    operationId: "receipt-purchase-date-001",
    kind: "receipt_purchase_date",
    payloadJson,
    payloadHash: digest(payloadJson),
    eventAt: originalDate,
    state: "pending" as const,
    attempts: 0,
    lastError: null,
    createdAt: originalDate,
  };
  const state = createHouseholdTransferPendingState("member:legacy", [operation]);
  assert.deepEqual(decodeHouseholdTransferPendingState(JSON.parse(JSON.stringify(state)), "member:legacy"), state);
  const invalidJson = canonicalJson({ draftId: "draft-date-001", purchasedAt: correctedDate, reviewRevision: -1 });
  assert.throws(() => createHouseholdTransferPendingState("member:legacy", [
    { ...operation, payloadJson: invalidJson, payloadHash: digest(invalidJson) },
  ]), /invalid receipt purchase date data/);
});

test("concurrent PostgreSQL date corrections of mutually related drafts serialize and preserve replay", {
  skip: !postgresDatabaseUrl,
  timeout: 20_000,
}, async () => {
  const { openDatabase } = await import("../../../db/client.js");
  const first = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  const second = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
  const blocker = await openDatabase(postgresDatabaseUrl!);

  try {
    const makeDraft = async (operationId: string) => {
      const response = await first.app.inject({
        method: "POST",
        url: "/receipt-drafts/manual",
        payload: {
          operationId,
          storeName: "Concurrent purchase date market",
          purchasedAt: originalDate,
          printedTotalMinor: 399,
          lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 399 }],
        },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<{ draft: ReceiptDraft }>().draft;
    };
    const draftA = await makeDraft("concurrent-date-draft-a");
    const draftB = await makeDraft("concurrent-date-draft-b");
    assert.equal(draftB.duplicateReview?.matchedDraftId, draftA.id);

    const urlA = `/receipt-drafts/${encodeURIComponent(draftA.id)}/purchased-at`;
    const urlB = `/receipt-drafts/${encodeURIComponent(draftB.id)}/purchased-at`;
    const initialEdit = await first.app.inject({
      method: "PATCH",
      url: urlA,
      payload: { operationId: "concurrent-date-setup", purchasedAt: correctedDate, reviewRevision: draftA.reviewRevision },
    });
    assert.equal(initialEdit.statusCode, 200, initialEdit.body);
    assert.equal(initialEdit.json<{ draft: ReceiptDraft }>().draft.duplicateReview?.matchedDraftId, draftB.id);

    const currentB = await first.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftB.id)}` });
    const revisionB = currentB.json<{ draft: ReceiptDraft }>().draft.reviewRevision!;
    const editA = { operationId: "concurrent-date-update-a", purchasedAt: "2026-08-01T10:00:00.000Z",
      reviewRevision: initialEdit.json<{ draft: ReceiptDraft }>().draft.reviewRevision };
    const editB = { operationId: "concurrent-date-update-b", purchasedAt: "2026-08-02T10:00:00.000Z",
      reviewRevision: revisionB };

    let releaseBlocker = () => {};
    let reportLocked = () => {};
    const locked = new Promise<void>((resolve) => { reportLocked = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseBlocker = resolve; });
    const heldIdentity = blocker.transaction(async (tx) => {
      await tx.query("SELECT draft_id FROM receipt_import_identities WHERE draft_id=$1 FOR UPDATE", [draftA.id]);
      reportLocked();
      await blocked;
    });
    await locked;

    const waitForBlockedTransactions = async (expected: number) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await blocker.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname=current_database() AND wait_event_type='Lock'
               AND query ~ 'receipt_import_identities|pg_advisory_xact_lock|receipt_drafts'`,
        );
        if (result.rows[0]!.waiting >= expected) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Expected ${expected} overlapping PostgreSQL lock waits`);
    };

    const firstRequest = first.app.inject({ method: "PATCH", url: urlA, payload: editA });
    try {
      await waitForBlockedTransactions(1);
      const secondRequest = second.app.inject({ method: "PATCH", url: urlB, payload: editB });
      try {
        await waitForBlockedTransactions(2);
      } finally {
        releaseBlocker();
        await heldIdentity;
      }

      const [responseA, responseB] = await Promise.all([firstRequest, secondRequest]);
      assert.equal(responseA.statusCode, 200, responseA.body);
      assert.equal(responseB.statusCode, 409, responseB.body);

      const latestB = await first.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftB.id)}` });
      const updatedRevisionB = latestB.json<{ draft: ReceiptDraft }>().draft.reviewRevision!;
      assert.equal(updatedRevisionB, revisionB + 1);
      const retryB = await second.app.inject({
        method: "PATCH", url: urlB, payload: { ...editB, reviewRevision: updatedRevisionB },
      });
      assert.equal(retryB.statusCode, 200, retryB.body);
      const committedA = await first.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftA.id)}` });
      const committedB = await second.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftB.id)}` });
      assert.equal(committedA.json<{ draft: ReceiptDraft }>().draft.purchasedAt, editA.purchasedAt);
      assert.equal(committedB.json<{ draft: ReceiptDraft }>().draft.purchasedAt, editB.purchasedAt);

      const committedIntents = await first.db.query<{ client_operation_id: string; state: string }>(
        `SELECT client_operation_id, state FROM operation_intents
           WHERE client_operation_id IN ($1, $2) ORDER BY client_operation_id`,
        [editA.operationId, editB.operationId],
      );
      assert.deepEqual(committedIntents.rows, [
        { client_operation_id: editA.operationId, state: "committed" },
        { client_operation_id: editB.operationId, state: "committed" },
      ]);

      const replayA = await first.app.inject({ method: "PATCH", url: urlA, payload: editA });
      assert.deepEqual(replayA.json(), responseA.json());
      assert.equal(replayA.statusCode, 200);
      const replayB = await second.app.inject({
        method: "PATCH", url: urlB, payload: { ...editB, reviewRevision: updatedRevisionB },
      });
      assert.equal(replayB.statusCode, 200, replayB.body);
      assert.deepEqual(replayB.json(), retryB.json());
    } finally {
      releaseBlocker();
      await heldIdentity;
    }
  } finally {
    await Promise.all([first.app.close(), second.app.close(), blocker.close()]);
  }
});

test("PostgreSQL receipt review and date edits serialize a shared operation key before draft locking", {
  skip: !postgresDatabaseUrl,
  timeout: 20_000,
}, async () => {
  const { openDatabase } = await import("../../../db/client.js");
  const first = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  const second = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
  const blocker = await openDatabase(postgresDatabaseUrl!);

  let releaseDraft = () => {};
  let reportDraftLocked = () => {};
  const draftLocked = new Promise<void>((resolve) => { reportDraftLocked = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseDraft = resolve; });
  let heldDraftLock: Promise<void> | undefined;
  let reviewRequest: Promise<Awaited<ReturnType<typeof first.app.inject>>> | undefined;
  let dateRequest: Promise<Awaited<ReturnType<typeof second.app.inject>>> | undefined;

  try {
    const created = await first.app.inject({
      method: "POST",
      url: "/receipt-drafts/manual",
      payload: {
        operationId: "receipt-lock-order-draft-001",
        storeName: "Receipt operation lock market",
        purchasedAt: originalDate,
        printedTotalMinor: 399,
        lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 399 }],
      },
    });
    assert.equal(created.statusCode, 200, created.body);
    const draft = created.json<{ draft: ReceiptDraft }>().draft;
    const line = draft.lines[0];
    assert.ok(line);

    heldDraftLock = blocker.transaction(async (tx) => {
      await tx.query("SELECT id FROM receipt_drafts WHERE id=$1 FOR UPDATE", [draft.id]);
      reportDraftLocked();
      await blocked;
    });
    await draftLocked;

    const operationId = "receipt-shared-operation-lock-001";
    reviewRequest = first.app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`,
      payload: {
        operationId,
        paidMinor: 450,
        reviewRevision: draft.reviewRevision,
        eventAt: originalDate,
      },
    });

    const waitForBlockedTransactions = async (expected: number) => {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const result = await blocker.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname=current_database() AND wait_event_type='Lock'
               AND query ~ 'pg_advisory_xact_lock|receipt_drafts'`,
        );
        if (result.rows[0]!.waiting >= expected) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Expected ${expected} overlapping PostgreSQL lock waits`);
    };

    await waitForBlockedTransactions(1);
    dateRequest = second.app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/purchased-at`,
      payload: {
        operationId,
        purchasedAt: correctedDate,
        reviewRevision: draft.reviewRevision,
        eventAt: originalDate,
      },
    });
    await waitForBlockedTransactions(2);

    releaseDraft();
    await heldDraftLock;
    const [reviewResponse, dateResponse] = await Promise.all([reviewRequest, dateRequest]);
    assert.equal(reviewResponse.statusCode, 200, reviewResponse.body);
    assert.equal(dateResponse.statusCode, 409, dateResponse.body);
    assert.match(dateResponse.json<{ message: string }>().message, /already used with a different payload/);

    const stored = await first.db.query<{ paid_minor: number | string; purchased_at: string | Date }>(
      `SELECT line.paid_minor, draft.purchased_at
         FROM receipt_line_candidates line
         JOIN receipt_drafts draft ON draft.id=line.draft_id
        WHERE line.id=$1 AND draft.id=$2`,
      [line.id, draft.id],
    );
    assert.equal(Number(stored.rows[0]?.paid_minor), 450);
    assert.equal(new Date(stored.rows[0]!.purchased_at).toISOString(), originalDate);

    const intents = await first.db.query<{ kind: string; state: string }>(
      "SELECT kind, state FROM operation_intents WHERE client_operation_id=$1",
      [operationId],
    );
    assert.deepEqual(intents.rows, [{ kind: "receipt_line_amount", state: "committed" }]);
  } finally {
    releaseDraft();
    await heldDraftLock?.catch(() => undefined);
    await Promise.all([
      reviewRequest?.catch(() => undefined),
      dateRequest?.catch(() => undefined),
    ]);
    await Promise.all([first.app.close(), second.app.close(), blocker.close()]);
  }
});
