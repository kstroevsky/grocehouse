import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { householdPantryRevision, householdSnapshotRevision } from "../householdSync.js";
import { createTestServer } from "../../testing/testServer.js";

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

test("household revisions hash the JSON wire representation", () => {
  const timestamp = new Date("2026-11-24T01:00:00.000Z");
  const pantryWithDate = [{ lotId: "lot:wire-date", observedAt: timestamp }];
  const pantryFromWire = JSON.parse(JSON.stringify(pantryWithDate)) as unknown[];
  assert.equal(
    householdPantryRevision(householdOne, pantryWithDate),
    householdPantryRevision(householdOne, pantryFromWire),
  );

  const snapshotWithDate = { pantry: pantryWithDate, movements: [{ occurredAt: timestamp }] };
  const snapshotFromWire = JSON.parse(JSON.stringify(snapshotWithDate)) as unknown;
  assert.equal(
    householdSnapshotRevision(householdOne, snapshotWithDate),
    householdSnapshotRevision(householdOne, snapshotFromWire),
  );
});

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

interface SnapshotSyncResponse {
  kind: "groceries.household.read-snapshot";
  formatVersion: 1;
  revision: string;
  changed: boolean;
  snapshot?: {
    pantry: Array<{ lotId: string; remaining: number }>;
    stocktake: unknown | null;
    movements: Array<{ lotId: string; quantity: number }>;
    purchases: unknown[];
    prices: unknown[];
    products: Array<{ id: string }>;
    matchingMetrics: { sessions: number };
  };
}

async function waitForBlockedStocktakeRead(db: Database): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const result = await db.query<{ blocked: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM pg_stat_activity
          WHERE datname=current_database()
            AND pid <> pg_backend_pid()
            AND state='active'
            AND wait_event_type='Lock'
            AND query LIKE '%FROM stocktake_sessions%'
       ) AS blocked`,
    );
    if (result.rows[0]?.blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Household snapshot did not block on the stocktake read");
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

test("household snapshot revisions are stable across object key order", () => {
  const first = householdSnapshotRevision(householdOne, {
    pantry: [{ lotId: "lot:one", remaining: 3 }],
    matchingMetrics: { sessions: 1, corrections: 2 },
  });
  const reordered = householdSnapshotRevision(householdOne, {
    matchingMetrics: { corrections: 2, sessions: 1 },
    pantry: [{ remaining: 3, lotId: "lot:one" }],
  });
  assert.equal(first, reordered);
});

test("household snapshot returns one revisioned read model and converges across members", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const first = await app.inject({
    method: "GET",
    url: "/household/snapshot",
    headers: headers(householdOne, memberOne),
  });
  assert.equal(first.statusCode, 200, first.body);
  const initial = first.json<{ sync: SnapshotSyncResponse }>().sync;
  assert.equal(initial.kind, "groceries.household.read-snapshot");
  assert.equal(initial.formatVersion, 1);
  assert.equal(initial.changed, true);
  assert.match(initial.revision, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(initial.snapshot?.pantry.map((item) => item.lotId), ["lot:sync-one"]);
  assert.equal(initial.snapshot?.stocktake, null);
  assert.deepEqual(initial.snapshot?.movements, []);
  assert.deepEqual(initial.snapshot?.purchases, []);
  assert.deepEqual(initial.snapshot?.prices, []);
  assert.deepEqual(initial.snapshot?.products.map((product) => product.id), ["product:sync-one"]);
  assert.equal(initial.snapshot?.matchingMetrics.sessions, 0);

  const unchanged = await app.inject({
    method: "GET",
    url: `/household/snapshot?revision=${encodeURIComponent(initial.revision)}`,
    headers: headers(householdOne, memberTwo),
  });
  assert.equal(unchanged.statusCode, 200, unchanged.body);
  const unchangedSync = unchanged.json<{ sync: SnapshotSyncResponse }>().sync;
  assert.equal(unchangedSync.changed, false);
  assert.equal("snapshot" in unchangedSync, false);

  const changed = await app.inject({
    method: "POST",
    url: "/lots/lot%3Async-one/action",
    headers: headers(householdOne, memberOne),
    payload: {
      operationId: "snapshot-consume-1",
      kind: "consume",
      expectedRemaining: 5,
      quantity: 2,
      unit: "piece",
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const refreshed = await app.inject({
    method: "GET",
    url: `/household/snapshot?revision=${encodeURIComponent(initial.revision)}`,
    headers: headers(householdOne, memberTwo),
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const refreshedSync = refreshed.json<{ sync: SnapshotSyncResponse }>().sync;
  assert.equal(refreshedSync.changed, true);
  assert.notEqual(refreshedSync.revision, initial.revision);
  assert.equal(refreshedSync.snapshot?.pantry[0]?.remaining, 3);
  assert.equal(refreshedSync.snapshot?.movements[0]?.lotId, "lot:sync-one");
  assert.equal(refreshedSync.snapshot?.movements[0]?.quantity, 2);

  const otherHousehold = await app.inject({
    method: "GET",
    url: "/household/snapshot",
    headers: headers(householdTwo, memberOther),
  });
  assert.equal(otherHousehold.statusCode, 200, otherHousehold.body);
  const otherSync = otherHousehold.json<{ sync: SnapshotSyncResponse }>().sync;
  assert.notEqual(otherSync.revision, refreshedSync.revision);
  assert.deepEqual(otherSync.snapshot?.pantry.map((item) => item.lotId), ["lot:sync-two"]);
  assert.deepEqual(otherSync.snapshot?.products.map((product) => product.id), ["product:sync-two"]);
  assert.deepEqual(otherSync.snapshot?.movements, []);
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

test("household sync and snapshot reject revisions longer than 200 characters", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const revision = "r".repeat(201);
  const cases = [
    { url: `/household/sync?revision=${revision}`, message: "Household sync revision is too long" },
    { url: `/household/snapshot?revision=${revision}`, message: "Household snapshot revision is too long" },
  ];

  for (const route of cases) {
    const response = await app.inject({
      method: "GET",
      url: route.url,
      headers: headers(householdOne, memberOne),
    });
    assert.equal(response.statusCode, 400, response.body);
    assert.ok(response.body.includes(route.message), response.body);
  }
});

test(
  "two PostgreSQL API instances reject competing stale writes and converge on one household revision",
  { skip: !postgresDatabaseUrl },
  async (context) => {
    const primary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
    context.after(() => primary.app.close());
    await seed(primary.db);
    const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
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

test(
  "PostgreSQL household snapshot stays coherent when a lot write commits between component reads",
  { skip: !postgresDatabaseUrl },
  async (context) => {
    const primary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
    context.after(() => primary.app.close());
    await seed(primary.db);
    const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
    context.after(() => secondary.app.close());

    const initialResponse = await primary.app.inject({
      method: "GET",
      url: "/household/snapshot",
      headers: headers(householdOne, memberOne),
    });
    assert.equal(initialResponse.statusCode, 200, initialResponse.body);
    const initial = initialResponse.json<{ sync: SnapshotSyncResponse }>().sync;
    assert.ok(initial.snapshot);
    assert.equal(initial.revision, householdSnapshotRevision(householdOne, initial.snapshot));

    let releaseStocktakeLock!: () => void;
    let markStocktakeLockHeld!: () => void;
    const stocktakeLockRelease = new Promise<void>((resolve) => {
      releaseStocktakeLock = resolve;
    });
    const stocktakeLockHeld = new Promise<void>((resolve) => {
      markStocktakeLockHeld = resolve;
    });
    const blockingTransaction = primary.db.transaction(async (tx) => {
      await tx.exec("LOCK TABLE stocktake_sessions IN ACCESS EXCLUSIVE MODE");
      markStocktakeLockHeld();
      await stocktakeLockRelease;
    });
    await stocktakeLockHeld;

    const pausedSnapshot = secondary.app.inject({
      method: "GET",
      url: "/household/snapshot",
      headers: headers(householdOne, memberTwo),
    });

    try {
      await waitForBlockedStocktakeRead(primary.db);
      const changed = await primary.app.inject({
        method: "POST",
        url: "/lots/lot%3Async-one/action",
        headers: headers(householdOne, memberOne),
        payload: {
          operationId: "postgres-snapshot-consume-1",
          kind: "consume",
          expectedRemaining: 5,
          quantity: 1,
          unit: "piece",
        },
      });
      assert.equal(changed.statusCode, 200, changed.body);
    } finally {
      releaseStocktakeLock();
      await blockingTransaction;
    }

    const pausedResponse = await pausedSnapshot;
    assert.equal(pausedResponse.statusCode, 200, pausedResponse.body);
    const paused = pausedResponse.json<{ sync: SnapshotSyncResponse }>().sync;
    assert.ok(paused.snapshot);
    assert.deepEqual(paused.snapshot, initial.snapshot);
    assert.equal(paused.revision, initial.revision);
    assert.equal(paused.revision, householdSnapshotRevision(householdOne, paused.snapshot));

    const refreshedResponse = await primary.app.inject({
      method: "GET",
      url: `/household/snapshot?revision=${encodeURIComponent(initial.revision)}`,
      headers: headers(householdOne, memberOne),
    });
    assert.equal(refreshedResponse.statusCode, 200, refreshedResponse.body);
    const refreshed = refreshedResponse.json<{ sync: SnapshotSyncResponse }>().sync;
    assert.equal(refreshed.changed, true);
    assert.ok(refreshed.snapshot);
    assert.equal(refreshed.snapshot.pantry[0]?.remaining, 4);
    assert.equal(refreshed.snapshot.movements[0]?.quantity, 1);
    assert.notEqual(refreshed.revision, initial.revision);
    assert.equal(refreshed.revision, householdSnapshotRevision(householdOne, refreshed.snapshot));
  },
);
