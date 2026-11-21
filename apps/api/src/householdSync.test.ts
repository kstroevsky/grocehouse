import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "./db/client.js";
import { householdPantryRevision } from "./householdSync.js";
import { createTestServer } from "./testServer.js";

const householdOne = "household:sync-one";
const householdTwo = "household:sync-two";
const memberOne = "member:sync-one";
const memberTwo = "member:sync-two";
const memberOther = "member:sync-other";
const postgresDatabaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;

function headers(householdId: string, memberId: string) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    `INSERT INTO households(id, display_name)
     VALUES($1,'Sync household one'),($2,'Sync household two')`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO members(id, display_name)
     VALUES($1,'Sync member one'),($2,'Sync member two'),($3,'Sync member other')`,
    [memberOne, memberTwo, memberOther],
  );
  await db.query(
    `INSERT INTO household_memberships(household_id, member_id)
     VALUES($1,$2),($1,$3),($4,$5)`,
    [householdOne, memberOne, memberTwo, householdTwo, memberOther],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES('product:sync-one','generic','Milk',$1),
           ('product:sync-two','generic','Milk',$2)`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, acquired_quantity, remaining_quantity, normalized_unit, created_at
     ) VALUES('lot:sync-one',$1,'product:sync-one',5,5,'piece','2026-11-21T10:00:00Z'),
             ('lot:sync-two',$2,'product:sync-two',5,5,'piece','2026-11-21T10:00:00Z')`,
    [householdOne, householdTwo],
  );
}

interface SyncResponse {
  kind: "groceries.household.pantry-sync";
  formatVersion: 1;
  revision: string;
  changed: boolean;
  pantry?: Array<{ lotId: string; remaining: number }>;
}

test("household sync revisions are stable across object key order", () => {
  const first = householdPantryRevision(householdOne, [
    { lotId: "lot:one", remaining: 3, nested: { unit: "piece", acquired: 5 } },
  ]);
  const reordered = householdPantryRevision(householdOne, [
    { nested: { acquired: 5, unit: "piece" }, remaining: 3, lotId: "lot:one" },
  ]);
  assert.equal(first, reordered);
});

test("household sync revisions let two members converge after a stale read", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const first = await app.inject({
    method: "GET",
    url: "/household/sync",
    headers: headers(householdOne, memberOne),
  });
  assert.equal(first.statusCode, 200, first.body);
  const firstSync = first.json<{ sync: SyncResponse }>().sync;
  assert.equal(firstSync.kind, "groceries.household.pantry-sync");
  assert.equal(firstSync.formatVersion, 1);
  assert.equal(firstSync.changed, true);
  assert.match(firstSync.revision, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(firstSync.pantry?.map((item) => item.lotId), ["lot:sync-one"]);
  assert.equal(firstSync.pantry?.[0]?.remaining, 5);

  const sameState = await app.inject({
    method: "GET",
    url: `/household/sync?revision=${encodeURIComponent(firstSync.revision)}`,
    headers: headers(householdOne, memberTwo),
  });
  assert.equal(sameState.statusCode, 200, sameState.body);
  const sameSync = sameState.json<{ sync: SyncResponse }>().sync;
  assert.equal(sameSync.changed, false);
  assert.equal(sameSync.revision, firstSync.revision);
  assert.equal("pantry" in sameSync, false);

  const changed = await app.inject({
    method: "POST",
    url: "/lots/lot%3Async-one/action",
    headers: headers(householdOne, memberOne),
    payload: {
      operationId: "sync-consume-1",
      kind: "consume",
      expectedRemaining: 5,
      quantity: 2,
      unit: "piece",
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const staleWrite = await app.inject({
    method: "POST",
    url: "/lots/lot%3Async-one/action",
    headers: headers(householdOne, memberTwo),
    payload: {
      operationId: "sync-stale-consume-2",
      kind: "consume",
      expectedRemaining: 5,
      quantity: 1,
      unit: "piece",
    },
  });
  assert.equal(staleWrite.statusCode, 409, staleWrite.body);
  assert.match(staleWrite.body, /changed from expected/i);

  const staleRefresh = await app.inject({
    method: "GET",
    url: `/household/sync?revision=${encodeURIComponent(firstSync.revision)}`,
    headers: headers(householdOne, memberTwo),
  });
  assert.equal(staleRefresh.statusCode, 200, staleRefresh.body);
  const refreshedSync = staleRefresh.json<{ sync: SyncResponse }>().sync;
  assert.equal(refreshedSync.changed, true);
  assert.notEqual(refreshedSync.revision, firstSync.revision);
  assert.equal(refreshedSync.pantry?.[0]?.remaining, 3);

  const converged = await app.inject({
    method: "GET",
    url: `/household/sync?revision=${encodeURIComponent(refreshedSync.revision)}`,
    headers: headers(householdOne, memberTwo),
  });
  assert.equal(converged.statusCode, 200, converged.body);
  assert.equal(converged.json<{ sync: SyncResponse }>().sync.changed, false);
});

test("household sync is isolated and revisions are household scoped", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const [one, two] = await Promise.all([
    app.inject({ method: "GET", url: "/household/sync", headers: headers(householdOne, memberOne) }),
    app.inject({ method: "GET", url: "/household/sync", headers: headers(householdTwo, memberOther) }),
  ]);
  assert.equal(one.statusCode, 200, one.body);
  assert.equal(two.statusCode, 200, two.body);
  const oneSync = one.json<{ sync: SyncResponse }>().sync;
  const twoSync = two.json<{ sync: SyncResponse }>().sync;
  assert.deepEqual(oneSync.pantry?.map((item) => item.lotId), ["lot:sync-one"]);
  assert.deepEqual(twoSync.pantry?.map((item) => item.lotId), ["lot:sync-two"]);
  assert.notEqual(oneSync.revision, twoSync.revision);
});

test(
  "two PostgreSQL API instances reject competing stale writes and converge on one household revision",
  { skip: !postgresDatabaseUrl },
  async (context) => {
    const primary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
    context.after(() => primary.app.close());
    await seed(primary.db);
    const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl! });
    context.after(() => secondary.app.close());

    const initialResponse = await primary.app.inject({
      method: "GET",
      url: "/household/sync",
      headers: headers(householdOne, memberOne),
    });
    assert.equal(initialResponse.statusCode, 200, initialResponse.body);
    const initial = initialResponse.json<{ sync: SyncResponse }>().sync;

    const [firstWrite, secondWrite] = await Promise.all([
      primary.app.inject({
        method: "POST",
        url: "/lots/lot%3Async-one/action",
        headers: headers(householdOne, memberOne),
        payload: {
          operationId: "postgres-sync-consume-1",
          kind: "consume",
          expectedRemaining: 5,
          quantity: 2,
          unit: "piece",
        },
      }),
      secondary.app.inject({
        method: "POST",
        url: "/lots/lot%3Async-one/action",
        headers: headers(householdOne, memberTwo),
        payload: {
          operationId: "postgres-sync-consume-2",
          kind: "consume",
          expectedRemaining: 5,
          quantity: 1,
          unit: "piece",
        },
      }),
    ]);
    assert.deepEqual([firstWrite.statusCode, secondWrite.statusCode].sort((a, b) => a - b), [200, 409]);

    const [firstRefresh, secondRefresh] = await Promise.all([
      primary.app.inject({
        method: "GET",
        url: `/household/sync?revision=${encodeURIComponent(initial.revision)}`,
        headers: headers(householdOne, memberOne),
      }),
      secondary.app.inject({
        method: "GET",
        url: `/household/sync?revision=${encodeURIComponent(initial.revision)}`,
        headers: headers(householdOne, memberTwo),
      }),
    ]);
    assert.equal(firstRefresh.statusCode, 200, firstRefresh.body);
    assert.equal(secondRefresh.statusCode, 200, secondRefresh.body);
    const firstSync = firstRefresh.json<{ sync: SyncResponse }>().sync;
    const secondSync = secondRefresh.json<{ sync: SyncResponse }>().sync;
    assert.equal(firstSync.changed, true);
    assert.equal(secondSync.changed, true);
    assert.equal(firstSync.revision, secondSync.revision);
    assert.equal(firstSync.pantry?.[0]?.remaining, secondSync.pantry?.[0]?.remaining);
    assert.ok(firstSync.pantry?.[0]?.remaining === 3 || firstSync.pantry?.[0]?.remaining === 4);

    const converged = await secondary.app.inject({
      method: "GET",
      url: `/household/sync?revision=${encodeURIComponent(firstSync.revision)}`,
      headers: headers(householdOne, memberTwo),
    });
    assert.equal(converged.statusCode, 200, converged.body);
    assert.equal(converged.json<{ sync: SyncResponse }>().sync.changed, false);
  },
);
