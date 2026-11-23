import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../client.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

const postgresDatabaseUrl = process.env.GROCERIES_TRANSACTION_POSTGRES_URL;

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
