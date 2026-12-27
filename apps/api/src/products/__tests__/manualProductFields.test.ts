import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";

const postgresUrl = process.env.GROCERIES_MANUAL_FIELD_POSTGRES_URL;
for (const [engine, databaseUrl] of [["PGlite", undefined], ["PostgreSQL", postgresUrl]] as const) {
  test(`${engine} serializes two household writers and retries the winning edit`, {
    skip: engine === "PostgreSQL" && !databaseUrl ? "requires GROCERIES_MANUAL_FIELD_POSTGRES_URL" : false,
  }, async context => {
    const { app, db } = await createTestServer(databaseUrl ? { databaseUrl, resetDatabase: true } : {});
    context.after(() => app.close());
    await db.exec(`INSERT INTO products(id,kind,display_name) VALUES('peas','generic','Peas');
      INSERT INTO members(id,display_name) VALUES('other','Other member');
      INSERT INTO household_memberships(household_id,member_id) VALUES('household:legacy','other')`);
    const url = "/products/peas";
    const detail = async () => (await app.inject({ method: "GET", url })).json().detail;
    const initial = await detail();
    const update = (index: number) => app.inject({
      method: "PUT", url: url + "/manual-field",
      headers: index === 0 ? {} : { "x-groceries-household-id": "household:legacy", "x-groceries-member-id": "other" },
      payload: { expectedRevision: initial.manualRevisions.ingredients, fieldName: "ingredients",
        value: "Ingredients " + index, operationId: "writer-edit-" + index, eventAt: "2026-11-29T04:00:00Z" },
    });
    const results = await Promise.all([update(0), update(1)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
    const winner = results.findIndex(r => r.statusCode === 200);
    const receipt = results[winner]!.json().receipt;
    assert.equal(receipt.memberId, winner === 0 ? "member:legacy" : "other");
    assert.equal((await detail()).fields[0].value, "Ingredients " + winner);
    const remove = { operationId: "remove-ingredients", fieldName: "ingredients", value: null,
      expectedRevision: receipt.revision, eventAt: "2026-11-29T04:00:01Z" };
    const clear = () => app.inject({ method: "PUT", url: url + "/manual-field", payload: remove });
    const cleared = await Promise.all([clear(), clear()]);
    assert.deepEqual(cleared.map(r => r.statusCode), [200, 200]);
    assert.deepEqual(cleared[0]!.json().receipt, cleared[1]!.json().receipt);
    assert.deepEqual((await update(winner)).json().receipt, receipt);
    const after = await detail();
    assert.deepEqual(after.fields, []);
    assert.notEqual(after.manualRevisions.ingredients, initial.manualRevisions.ingredients);
    const intents = await db.query("SELECT original_event_at FROM operation_intents WHERE kind='product_manual_field' ORDER BY original_event_at");
    assert.deepEqual(intents.rows.map(row => new Date(String(row.original_event_at)).toISOString()),
      ["2026-11-29T04:00:00.000Z", "2026-11-29T04:00:01.000Z"]);
  });
}
