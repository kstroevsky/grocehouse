import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseCursor } from "../database.js";
import { openHyperdrivePostgresDatabase } from "../hyperdrivePostgresDatabase.js";

const postgresDatabaseUrl = process.env.GROCERIES_TRANSACTION_POSTGRES_URL;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 2_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

test("Hyperdrive retains its connection until every holdable cursor closes", {
  skip: !postgresDatabaseUrl,
}, async (context) => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());
  await db.exec("CREATE TEMP TABLE hyperdrive_cursor_probe (id integer PRIMARY KEY)");
  await db.exec("INSERT INTO hyperdrive_cursor_probe(id) VALUES(1),(2),(3)");

  const cursors = await db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    const first = await tx.openCursor<{ id: number }>(
      "SELECT id FROM hyperdrive_cursor_probe ORDER BY id",
      [],
      { batchSize: 1, hold: true },
    );
    const second = await tx.openCursor<{ id: number }>(
      "SELECT id FROM hyperdrive_cursor_probe ORDER BY id DESC",
      [],
      { batchSize: 1, hold: true },
    );
    return [first, second];
  });

  let rootQuerySettled = false;
  const rootQuery = db.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM hyperdrive_cursor_probe",
  ).then((result) => {
    rootQuerySettled = true;
    return result;
  });
  await delay(15);
  assert.equal(rootQuerySettled, false);

  const firstRows: number[] = [];
  for await (const row of cursors[0]!) firstRows.push(row.id);
  assert.deepEqual(firstRows, [1, 2, 3]);
  await delay(15);
  assert.equal(rootQuerySettled, false);

  await cursors[1]!.close();
  const result = await withTimeout(rootQuery, "Root query remained blocked after the final cursor closed");
  assert.equal(result.rows[0]?.count, "3");
});

test("Hyperdrive closes cursors when a transaction callback throws", {
  skip: !postgresDatabaseUrl,
}, async (context) => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());
  let cursor!: DatabaseCursor<{ id: number }>;

  await assert.rejects(db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    cursor = await tx.openCursor<{ id: number }>("SELECT 1 AS id", [], { hold: true });
    throw new Error("force Hyperdrive transaction rollback");
  }), /force Hyperdrive transaction rollback/);

  const rows: number[] = [];
  for await (const row of cursor) rows.push(row.id);
  assert.deepEqual(rows, []);
  assert.deepEqual((await db.query<{ value: number }>("SELECT 7 AS value")).rows, [{ value: 7 }]);
});

test("Hyperdrive rejects a cursor that would outlive its transaction without holdability", {
  skip: !postgresDatabaseUrl,
}, async (context) => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());
  let cursor!: DatabaseCursor<{ id: number }>;

  await assert.rejects(db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    cursor = await tx.openCursor<{ id: number }>("SELECT 1 AS id");
  }), /Database cursors that outlive a transaction must use hold: true/);

  const rows: number[] = [];
  for await (const row of cursor) rows.push(row.id);
  assert.deepEqual(rows, []);
  assert.deepEqual((await db.query<{ value: number }>("SELECT 8 AS value")).rows, [{ value: 8 }]);
});

test("Hyperdrive closes a cursor when its consumer cancels iteration", {
  skip: !postgresDatabaseUrl,
}, async (context) => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());

  const cursor = await db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    return tx.openCursor<{ id: number }>(
      "SELECT generate_series(1, 5) AS id",
      [],
      { batchSize: 1, hold: true },
    );
  });

  const consumed: number[] = [];
  for await (const row of cursor) {
    consumed.push(row.id);
    break;
  }
  assert.deepEqual(consumed, [1]);
  assert.deepEqual((await db.query<{ value: number }>("SELECT 9 AS value")).rows, [{ value: 9 }]);
});

test("Hyperdrive disposes the connection when cursor iteration and cleanup both fail", {
  skip: !postgresDatabaseUrl,
}, async (context) => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());
  let cursor!: DatabaseCursor<{ id: number }>;

  await db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    cursor = await tx.openCursor<{ id: number }>("SELECT 1 AS id", [], { hold: true });
    const opened = await tx.query<{ name: string }>(
      "SELECT name FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
    );
    assert.equal(opened.rows.length, 1);
    await tx.exec(`CLOSE "${opened.rows[0]!.name}"`);
  });

  await assert.rejects(async () => {
    for await (const row of cursor) void row;
  }, /Database cursor iteration and cleanup failed/);
  await assert.rejects(db.query("SELECT 1"), /Hyperdrive database connection is unavailable/);
  await db.close();
});

test("Hyperdrive close releases outstanding holdable cursors", {
  skip: !postgresDatabaseUrl,
}, async (context) => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());

  const cursors = await db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    const first = await tx.openCursor<{ id: number }>("SELECT generate_series(1, 3) AS id", [], { hold: true });
    const second = await tx.openCursor<{ id: number }>("SELECT generate_series(4, 6) AS id", [], { hold: true });
    return [first, second];
  });

  await withTimeout(Promise.all([db.close(), db.close()]).then(() => undefined), "Hyperdrive shutdown remained blocked by open cursors");
  for (const cursor of cursors) {
    const rows: number[] = [];
    for await (const row of cursor) rows.push(row.id);
    assert.deepEqual(rows, []);
  }
  await assert.rejects(db.query("SELECT 1"), /Hyperdrive database connection is closing or closed/);
});

test("Hyperdrive shutdown waits for active transactions and rejects their pending work", {
  skip: !postgresDatabaseUrl,
}, async () => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  const transactionEntered = deferred();
  const finishTransaction = deferred();
  const transaction = db.transaction(async (tx) => {
    transactionEntered.resolve();
    await finishTransaction.promise;
    await tx.query("SELECT 1");
  });

  await transactionEntered.promise;
  const closing = db.close();
  finishTransaction.resolve();

  await assert.rejects(transaction, /Hyperdrive database connection is closing or closed/);
  await withTimeout(closing, "Hyperdrive shutdown remained blocked behind an active transaction");
  await assert.rejects(db.query("SELECT 1"), /Hyperdrive database connection is closing or closed/);
});

test("Hyperdrive shutdown reports cursor cleanup failures and still ends the connection", {
  skip: !postgresDatabaseUrl,
}, async () => {
  const db = await openHyperdrivePostgresDatabase(postgresDatabaseUrl!);
  let cursor!: DatabaseCursor<{ id: number }>;

  await db.transaction(async (tx) => {
    assert.ok(tx.openCursor);
    cursor = await tx.openCursor<{ id: number }>("SELECT 1 AS id", [], { hold: true });
    const opened = await tx.query<{ name: string }>(
      "SELECT name FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
    );
    assert.equal(opened.rows.length, 1);
    await tx.exec(`CLOSE "${opened.rows[0]!.name}"`);
  });

  await assert.rejects(db.close(), /cursor.*does not exist/i);
  await assert.rejects(db.query("SELECT 1"), /Hyperdrive database connection is unavailable|closing or closed/);
  const rows: number[] = [];
  for await (const row of cursor) rows.push(row.id);
  assert.deepEqual(rows, []);
});
