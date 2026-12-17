import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseCursor, DatabaseSession } from "../database.js";
import { openDatabase } from "../client.js";
import { openHyperdrivePostgresDatabase } from "../hyperdrivePostgresDatabase.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 3_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

test("overlapping PGlite transactions keep a rolled-back write isolated", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());
  await db.exec("CREATE TABLE transaction_probe (id integer PRIMARY KEY)");

  const firstEntered = deferred();
  const releaseFirst = deferred();
  const first = db.transaction(async (tx) => {
    await tx.query("INSERT INTO transaction_probe(id) VALUES(1)");
    firstEntered.resolve();
    await releaseFirst.promise;
    throw new Error("rollback first transaction");
  });

  await firstEntered.promise;
  let secondEntered = false;
  const second = db.transaction(async (tx) => {
    secondEntered = true;
    await tx.query("INSERT INTO transaction_probe(id) VALUES(2)");
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  const enteredBeforeRollback = secondEntered;
  releaseFirst.resolve();
  await assert.rejects(first, /rollback first transaction/);
  await second;

  const rows = await db.query<{ id: number }>("SELECT id FROM transaction_probe ORDER BY id");
  assert.equal(enteredBeforeRollback, false);
  assert.deepEqual(rows.rows.map((row) => row.id), [2]);
});

test("PGlite holdable cursors keep the repeatable-read result after an early commit", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());
  await db.exec("CREATE TABLE cursor_probe (id integer PRIMARY KEY)");
  await db.query("INSERT INTO cursor_probe(id) VALUES(1),(2),(3)");

  await db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    assert.ok(tx.openCursor);
    assert.ok(tx.commit);
    const cursor = await tx.openCursor<{ id: number }>(
      "SELECT id FROM cursor_probe ORDER BY id",
      [],
      { batchSize: 2, hold: true },
    );

    await tx.commit();
    await tx.query("INSERT INTO cursor_probe(id) VALUES(4)");

    const ids: number[] = [];
    for await (const row of cursor) ids.push(row.id);
    assert.deepEqual(ids, [1, 2, 3]);
  });

  const rows = await db.query<{ id: number }>("SELECT id FROM cursor_probe ORDER BY id");
  assert.deepEqual(rows.rows.map((row) => row.id), [1, 2, 3, 4]);
});

const postgresDatabaseUrl = process.env.GROCERIES_TRANSACTION_POSTGRES_URL;

for (const backend of [
  { name: "PGlite", open: () => openDatabase("pglite:") },
  { name: "PostgreSQL", open: () => openDatabase(postgresDatabaseUrl!), skip: !postgresDatabaseUrl },
  { name: "Hyperdrive", open: () => openHyperdrivePostgresDatabase(postgresDatabaseUrl!), skip: !postgresDatabaseUrl },
]) {
  test(`${backend.name} rejects expired transaction sessions and retains holdable cursors`, {
    skip: backend.skip,
  }, async (context) => {
    const db = await backend.open();
    context.after(() => db.close());
    let session!: DatabaseSession;
    const cursor = await db.transaction(async (tx) => {
      session = tx;
      assert.ok(tx.openCursor);
      return tx.openCursor<{ id: number }>("SELECT 1 AS id", [], { hold: true });
    });

    try {
      await assert.rejects(session.query("SELECT 1"), /transaction session is no longer active/i);
      await assert.rejects(session.exec("SELECT 1"), /transaction session is no longer active/i);
      await assert.rejects(session.openCursor!("SELECT 1", [], { hold: true }), /transaction session is no longer active/i);
      await assert.rejects(session.commit!(), /transaction session is no longer active/i);
      const rows: number[] = [];
      for await (const row of cursor) rows.push(row.id);
      assert.deepEqual(rows, [1]);
    } finally {
      await cursor.close();
    }
    assert.deepEqual((await db.query<{ id: number }>("SELECT 2 AS id")).rows, [{ id: 2 }]);
  });

  test(`${backend.name} refuses early commit with an open non-holdable cursor`, {
    skip: backend.skip,
  }, async (context) => {
    const db = await backend.open();
    context.after(() => db.close());
    await db.transaction(async (tx) => {
      assert.ok(tx.openCursor);
      assert.ok(tx.commit);
      const cursor = await tx.openCursor<{ id: number }>("SELECT 1 AS id");
      await assert.rejects(tx.commit(), /must use hold: true/);
      const rows: number[] = [];
      for await (const row of cursor) rows.push(row.id);
      assert.deepEqual(rows, [1]);
      await tx.commit();
      await assert.rejects(tx.openCursor("SELECT 1"), /cursor requires an open transaction/i);
    });
    assert.deepEqual((await db.query<{ id: number }>("SELECT 2 AS id")).rows, [{ id: 2 }]);
  });
}

test("overlapping PostgreSQL transactions keep a rolled-back write isolated", { skip: !postgresDatabaseUrl }, async (context) => {
  const db = await openDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());
  await db.exec("DROP TABLE IF EXISTS transaction_probe");
  await db.exec("CREATE TABLE transaction_probe (id integer PRIMARY KEY)");

  const firstEntered = deferred();
  const releaseFirst = deferred();
  const secondEntered = deferred();
  const first = db.transaction(async (tx) => {
    await tx.query("INSERT INTO transaction_probe(id) VALUES(1)");
    firstEntered.resolve();
    await releaseFirst.promise;
    throw new Error("rollback first transaction");
  });

  await firstEntered.promise;
  const second = db.transaction(async (tx) => {
    await tx.query("INSERT INTO transaction_probe(id) VALUES(2)");
    secondEntered.resolve();
  });

  await Promise.race([
    secondEntered.promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("second PostgreSQL transaction did not overlap")), 1000)),
  ]);
  releaseFirst.resolve();
  await assert.rejects(first, /rollback first transaction/);
  await second;

  const rows = await db.query<{ id: number }>("SELECT id FROM transaction_probe ORDER BY id");
  assert.deepEqual(rows.rows.map((row) => row.id), [2]);
});

const cursorTestDatabases = [
  { name: "PGlite", url: "pglite:" },
  ...(postgresDatabaseUrl ? [{ name: "PostgreSQL", url: postgresDatabaseUrl }] : []),
];

for (const database of cursorTestDatabases) {
  test(`${database.name} closes holdable cursors when a transaction callback throws`, async (context) => {
    const db = await openDatabase(database.url);
    context.after(() => db.close());
    let cursor!: DatabaseCursor<{ id: number }>;

    await assert.rejects(db.transaction(async (tx) => {
      assert.ok(tx.openCursor);
      cursor = await tx.openCursor<{ id: number }>("SELECT 1 AS id", [], { hold: true });
      throw new Error("force cursor transaction rollback");
    }), /force cursor transaction rollback/);

    const rows: number[] = [];
    for await (const row of cursor) rows.push(row.id);
    assert.deepEqual(rows, []);
    assert.deepEqual((await db.query<{ value: number }>("SELECT 7 AS value")).rows, [{ value: 7 }]);
  });

  test(`${database.name} rejects non-holdable cursors that outlive a transaction`, async (context) => {
    const db = await openDatabase(database.url);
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

  test(`${database.name} preserves multiple holdable cursors after commit and closes on cancellation`, async (context) => {
    const db = await openDatabase(database.url);
    context.after(() => db.close());

    const cursors = await db.transaction(async (tx) => {
      assert.ok(tx.openCursor);
      await tx.exec("CREATE TEMP TABLE cursor_lifecycle_probe (id integer PRIMARY KEY)");
      await tx.exec("INSERT INTO cursor_lifecycle_probe(id) VALUES(1),(2),(3)");
      const first = await tx.openCursor<{ id: number }>(
        "SELECT id FROM cursor_lifecycle_probe ORDER BY id",
        [],
        { batchSize: 1, hold: true },
      );
      const second = await tx.openCursor<{ id: number }>(
        "SELECT id FROM cursor_lifecycle_probe ORDER BY id DESC",
        [],
        { batchSize: 1, hold: true },
      );
      return [first, second];
    });

    const firstRows: number[] = [];
    for await (const row of cursors[0]!) {
      firstRows.push(row.id);
      break;
    }
    assert.deepEqual(firstRows, [1]);

    const secondRows: number[] = [];
    for await (const row of cursors[1]!) secondRows.push(row.id);
    assert.deepEqual(secondRows, [3, 2, 1]);
    assert.deepEqual((await db.query<{ value: number }>("SELECT 9 AS value")).rows, [{ value: 9 }]);
  });

  test(`${database.name} cleans up a cursor when iteration fails`, async (context) => {
    const db = await openDatabase(database.url);
    context.after(() => db.close());

    await assert.rejects(db.transaction(async (tx) => {
      assert.ok(tx.openCursor);
      const cursor = await tx.openCursor<{ id: number }>(
        "SELECT 1 / (id - 2) AS id FROM generate_series(1, 3) AS id ORDER BY id",
        [],
        { batchSize: 1 },
      );
      for await (const row of cursor) void row;
    }), /division by zero|Database cursor iteration and cleanup failed/);

    assert.deepEqual((await db.query<{ value: number }>("SELECT 10 AS value")).rows, [{ value: 10 }]);
  });

  test(`${database.name} closes all outstanding holdable cursors during shutdown`, async (context) => {
    const db = await openDatabase(database.url);
    context.after(() => db.close());

    const cursors = await db.transaction(async (tx) => {
      assert.ok(tx.openCursor);
      const first = await tx.openCursor<{ id: number }>("SELECT generate_series(1, 3) AS id", [], { hold: true });
      const second = await tx.openCursor<{ id: number }>("SELECT generate_series(4, 6) AS id", [], { hold: true });
      return [first, second];
    });

    await withTimeout(Promise.all([db.close(), db.close()]).then(() => undefined), "Database shutdown remained blocked by open cursors");
    for (const cursor of cursors) {
      const rows: number[] = [];
      for await (const row of cursor) rows.push(row.id);
      assert.deepEqual(rows, []);
    }
    await assert.rejects(db.query("SELECT 1"), /database is closing or closed/i);
  });

  test(`${database.name} reports cursor cleanup failures and still completes shutdown`, async () => {
    const db = await openDatabase(database.url);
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
    await assert.rejects(db.query("SELECT 1"), /database is closing or closed/i);
    const rows: number[] = [];
    for await (const row of cursor) rows.push(row.id);
    assert.deepEqual(rows, []);
  });
}

test("PGlite shutdown rejects queued operations and releases the exclusive-operation queue", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());

  const transactionEntered = deferred();
  const finishTransaction = deferred();
  const transaction = db.transaction(async (tx) => {
    transactionEntered.resolve();
    await finishTransaction.promise;
    await tx.query("SELECT 1");
  });

  await transactionEntered.promise;
  const queuedQuery = db.query("SELECT 2");
  const closing = db.close();
  finishTransaction.resolve();

  await assert.rejects(transaction, /PGlite database is closing or closed/);
  await assert.rejects(queuedQuery, /PGlite database is closing or closed/);
  await withTimeout(closing, "PGlite shutdown remained blocked behind a queued operation");
});

test("PGlite rejects later operations after cursor cleanup fails", async (context) => {
  const db = await openDatabase("pglite:");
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

  await assert.rejects(cursor.close(), /cursor.*does not exist/i);
  await assert.rejects(db.query("SELECT 1"), /PGlite database is closing or closed/i);
  await db.close();
});

test("PGlite rolls back when the transaction callback catches a cursor cleanup failure", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());
  await db.exec("CREATE TABLE cursor_failure_probe (id integer PRIMARY KEY)");

  await assert.rejects(db.transaction(async (tx) => {
    await tx.query("INSERT INTO cursor_failure_probe(id) VALUES(1)");
    assert.ok(tx.openCursor);
    const cursor = await tx.openCursor("SELECT id FROM cursor_failure_probe");
    const opened = await tx.query<{ name: string }>(
      "SELECT name FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
    );
    assert.equal(opened.rows.length, 1);
    await tx.exec(`CLOSE "${opened.rows[0]!.name}"`);
    await assert.rejects(cursor.close(), /cursor.*does not exist/i);
  }), /cursor cleanup failed/i);

  assert.deepEqual((await db.query("SELECT id FROM cursor_failure_probe")).rows, []);
});
