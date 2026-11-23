import assert from "node:assert/strict";
import test from "node:test";
import { edekaReceipt, kauflandReceipt } from "@groceries/testing";
import { householdScopedId, type AccessContext } from "../../household/accessContext.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import { createDeterministicFixtureDraft } from "../receiptDraftPersistence.js";

const fixtureReceipts = {
  edeka: edekaReceipt,
  kaufland: kauflandReceipt,
};

async function addHousehold(
  db: Awaited<ReturnType<typeof createTestDatabase>>,
  access: AccessContext,
  displayName: string,
): Promise<void> {
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [access.householdId, displayName]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [access.memberId, `${displayName} member`]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    [access.householdId, access.memberId],
  );
}

test("receipt draft persistence preserves idempotency, duplicate scope, and household-scoped provisional products", async () => {
  const db = await createTestDatabase();
  const householdA: AccessContext = {
    householdId: "household:draft-persistence-a",
    memberId: "member:draft-persistence-a",
  };
  const householdB: AccessContext = {
    householdId: "household:draft-persistence-b",
    memberId: "member:draft-persistence-b",
  };

  try {
    await addHousehold(db, householdA, "Draft persistence A");
    await addHousehold(db, householdB, "Draft persistence B");

    const first = await createDeterministicFixtureDraft(db, householdA, fixtureReceipts, {
      intakeId: "fixture-intake-001",
      fixtureId: "edeka",
      originalName: "first.jpg",
    });
    assert.equal(first.id, householdScopedId("draft", householdA.householdId, "fixture-intake-001"));
    assert.equal(first.duplicateReview?.state, "clear");
    assert.equal(
      first.lines.find((line) => line.rawText === "FLEISCH KG ERM.")?.productId,
      householdScopedId("fixture", householdA.householdId, "fleisch-unknown"),
    );

    const repeatedSameIntake = await createDeterministicFixtureDraft(db, householdA, fixtureReceipts, {
      intakeId: "fixture-intake-001",
      fixtureId: "edeka",
      originalName: "first.jpg",
    });
    assert.equal(repeatedSameIntake.id, first.id);

    const duplicate = await createDeterministicFixtureDraft(db, householdA, fixtureReceipts, {
      intakeId: "fixture-intake-002",
      fixtureId: "edeka",
      originalName: "second.jpg",
    });
    assert.equal(duplicate.duplicateReview?.state, "needs_review");
    assert.equal(duplicate.duplicateReview?.matchedDraftId, first.id);
    assert.equal(duplicate.duplicateReview?.reason, "content_fingerprint");

    const otherHousehold = await createDeterministicFixtureDraft(db, householdB, fixtureReceipts, {
      intakeId: "fixture-intake-001",
      fixtureId: "edeka",
      originalName: "first.jpg",
    });
    assert.notEqual(otherHousehold.id, first.id);
    assert.equal(otherHousehold.duplicateReview?.state, "clear");
    assert.equal(
      otherHousehold.lines.find((line) => line.rawText === "FLEISCH KG ERM.")?.productId,
      householdScopedId("fixture", householdB.householdId, "fleisch-unknown"),
    );

    const firstDraftCounts = await db.query<{
      identity_count: number | string;
      metrics_count: number | string;
    } & Record<string, unknown>>(
      `SELECT
         (SELECT count(*) FROM receipt_import_identities WHERE draft_id=$1) AS identity_count,
         (SELECT count(*) FROM matching_session_metrics WHERE receipt_draft_id=$1) AS metrics_count`,
      [first.id],
    );
    assert.equal(Number(firstDraftCounts.rows[0]?.identity_count), 1);
    assert.equal(Number(firstDraftCounts.rows[0]?.metrics_count), 1);
  } finally {
    await db.close();
  }
});
