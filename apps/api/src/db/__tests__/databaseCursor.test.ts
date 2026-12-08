import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseCursor } from "../database.js";
import { openDatabaseCursor, trackDatabaseCursor } from "../databaseCursor.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("cursor close waits for a pending fetch and discards its batch", async () => {
  const fetchStarted = deferred();
  const finishFetch = deferred();
  let closeStarted = false;

  const query = async <T extends Record<string, unknown>>(sql: string) => {
    if (sql.startsWith("FETCH")) {
      fetchStarted.resolve();
      await finishFetch.promise;
      return { rows: [{ id: 1 }, { id: 2 }] as unknown as T[] };
    }
    if (sql.startsWith("CLOSE")) {
      closeStarted = true;
    }
    return { rows: [] as T[] };
  };

  const cursor = await openDatabaseCursor<{ id: number }>(query, "SELECT id FROM probe", [], { batchSize: 2 });
  const iterator = cursor[Symbol.asyncIterator]();
  const pendingNext = iterator.next();
  await fetchStarted.promise;

  const closing = cursor.close();
  assert.equal(closeStarted, false);
  finishFetch.resolve();
  await closing;

  assert.equal(closeStarted, true);
  assert.deepEqual(await pendingNext, { done: true, value: undefined });
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
});

test("iterator cancellation during a pending fetch closes without fetching another batch", async () => {
  const fetchStarted = deferred();
  const finishFetch = deferred();
  let fetchCalls = 0;
  let closeCalls = 0;

  const query = async <T extends Record<string, unknown>>(sql: string) => {
    if (sql.startsWith("FETCH")) {
      fetchCalls += 1;
      fetchStarted.resolve();
      await finishFetch.promise;
      return { rows: [{ id: 1 }, { id: 2 }] as unknown as T[] };
    }
    if (sql.startsWith("CLOSE")) closeCalls += 1;
    return { rows: [] as T[] };
  };

  const cursor = await openDatabaseCursor<{ id: number }>(query, "SELECT id FROM probe", [], { batchSize: 2 });
  const iterator = cursor[Symbol.asyncIterator]();
  const pendingNext = iterator.next();
  await fetchStarted.promise;
  const cancellation = iterator.return!();
  finishFetch.resolve();

  assert.deepEqual(await pendingNext, { done: false, value: { id: 1 } });
  assert.deepEqual(await cancellation, { done: true, value: undefined });
  assert.equal(fetchCalls, 1);
  assert.equal(closeCalls, 1);
});

test("concurrent cursor close calls share one cleanup operation", async () => {
  const closeStarted = deferred();
  const finishClose = deferred();
  let closeCalls = 0;

  const query = async <T extends Record<string, unknown>>(sql: string) => {
    if (sql.startsWith("CLOSE")) {
      closeCalls += 1;
      closeStarted.resolve();
      await finishClose.promise;
    }
    return { rows: [] as T[] };
  };

  const cursor = await openDatabaseCursor(query, "SELECT 1");
  const firstClose = cursor.close();
  await closeStarted.promise;
  const secondClose = cursor.close();

  assert.equal(closeCalls, 1);
  finishClose.resolve();
  await Promise.all([firstClose, secondClose]);
  await cursor.close();
  assert.equal(closeCalls, 1);
});

test("consumer cancellation after a batch closes the cursor without another fetch", async () => {
  let fetchCalls = 0;
  let closeCalls = 0;
  const query = async <T extends Record<string, unknown>>(sql: string) => {
    if (sql.startsWith("FETCH")) {
      fetchCalls += 1;
      return { rows: [{ id: 1 }, { id: 2 }] as unknown as T[] };
    }
    if (sql.startsWith("CLOSE")) closeCalls += 1;
    return { rows: [] as T[] };
  };

  const cursor = await openDatabaseCursor<{ id: number }>(query, "SELECT id FROM probe", [], { batchSize: 2 });
  const rows: number[] = [];
  for await (const row of cursor) {
    rows.push(row.id);
    break;
  }

  assert.deepEqual(rows, [1]);
  assert.equal(fetchCalls, 1);
  assert.equal(closeCalls, 1);
});

test("natural exhaustion closes once and later explicit close is idempotent", async () => {
  let fetchCalls = 0;
  let closeCalls = 0;
  const query = async <T extends Record<string, unknown>>(sql: string) => {
    if (sql.startsWith("FETCH")) fetchCalls += 1;
    if (sql.startsWith("CLOSE")) closeCalls += 1;
    return { rows: [] as T[] };
  };

  const cursor = await openDatabaseCursor(query, "SELECT 1");
  for await (const row of cursor) void row;
  await cursor.close();

  assert.equal(fetchCalls, 1);
  assert.equal(closeCalls, 1);
});

test("failed cursor close can be retried", async () => {
  const closeError = new Error("transient close failure");
  let closeCalls = 0;
  const query = async <T extends Record<string, unknown>>(sql: string) => {
    if (sql.startsWith("CLOSE")) {
      closeCalls += 1;
      if (closeCalls === 1) throw closeError;
    }
    return { rows: [] as T[] };
  };

  const cursor = await openDatabaseCursor(query, "SELECT 1");
  await assert.rejects(cursor.close(), closeError);
  await cursor.close();

  assert.equal(closeCalls, 2);
});

test("tracked cursor shares close and invokes its callback exactly once", async () => {
  const closeStarted = deferred();
  const finishClose = deferred();
  let closeCalls = 0;
  let callbackCalls = 0;
  const cursor: DatabaseCursor<{ id: number }> = {
    async close() {
      closeCalls += 1;
      closeStarted.resolve();
      await finishClose.promise;
    },
    async *[Symbol.asyncIterator]() {
      yield { id: 1 };
    },
  };
  const tracked = trackDatabaseCursor(cursor, async () => {
    callbackCalls += 1;
  });

  const firstClose = tracked.close();
  await closeStarted.promise;
  const secondClose = tracked.close();
  assert.equal(closeCalls, 1);
  finishClose.resolve();
  await Promise.all([firstClose, secondClose]);
  await tracked.close();

  assert.equal(closeCalls, 1);
  assert.equal(callbackCalls, 1);
});

test("tracked cursor reports iteration and cleanup failures together", async () => {
  const iterationError = new Error("cursor fetch failed");
  const cleanupError = new Error("cursor close failed");
  let callbackError: unknown;
  const cursor: DatabaseCursor<{ id: number }> = {
    async close() {
      throw cleanupError;
    },
    async *[Symbol.asyncIterator]() {
      throw iterationError;
    },
  };
  const tracked = trackDatabaseCursor(cursor, async (error) => {
    callbackError = error;
  });

  await assert.rejects(async () => {
    for await (const row of tracked) void row;
  }, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [iterationError, cleanupError]);
    return true;
  });
  assert.equal(callbackError, cleanupError);
});

test("concurrent tracked close waits for the cleanup callback and shares its failure", async () => {
  const callbackStarted = deferred();
  const finishCallback = deferred();
  const callbackError = new Error("connection termination failed");
  const tracked = trackDatabaseCursor({
    async close() {},
    async *[Symbol.asyncIterator]() {},
  }, async () => {
    callbackStarted.resolve();
    await finishCallback.promise;
    throw callbackError;
  });

  const first = tracked.close();
  await callbackStarted.promise;
  const second = tracked.close();
  const firstRejection = assert.rejects(first, callbackError);
  const secondRejection = assert.rejects(second, callbackError);
  finishCallback.resolve();
  await Promise.all([firstRejection, secondRejection]);
});
