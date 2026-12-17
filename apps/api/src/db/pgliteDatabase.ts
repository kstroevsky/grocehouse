import { PGlite } from "@electric-sql/pglite";
import type { Database, DatabaseCursor, DatabaseCursorOptions, DatabaseSession } from "./database.js";
import { openDatabaseCursor, trackDatabaseCursor } from "./databaseCursor.js";

export async function openPGliteDatabase(path?: string): Promise<Database> {
  const db = new PGlite(path);
  await db.waitReady;
  let operationTail: Promise<void> = Promise.resolve();
  let closeRequested = false;
  let closePromise: Promise<void> | undefined;
  let activeTransactionDone: Promise<void> | undefined;
  const openCursors = new Set<DatabaseCursor<Record<string, unknown>>>();

  function assertAvailable(): void {
    if (closeRequested) throw new Error("PGlite database is closing or closed");
  }

  async function closeCursors(
    cursorsToClose: Set<DatabaseCursor<Record<string, unknown>>>,
  ): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const cursor of [...cursorsToClose]) {
      try {
        await cursor.close();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  async function acquireExclusiveAccess(allowClosing = false): Promise<() => void> {
    if (!allowClosing) assertAvailable();
    const previous = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    if (!allowClosing) {
      try {
        assertAvailable();
      } catch (error) {
        release();
        throw error;
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  async function withExclusiveAccess<T>(work: () => Promise<T>): Promise<T> {
    const release = await acquireExclusiveAccess();
    try {
      assertAvailable();
      return await work();
    } finally {
      release();
    }
  }

  return {
    kind: "pglite",
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      return withExclusiveAccess(async () => {
        const result = await db.query<T>(sql, params);
        return { rows: result.rows };
      });
    },
    async exec(sql: string) {
      await withExclusiveAccess(() => db.exec(sql));
    },
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>) {
      const releaseAccess = await acquireExclusiveAccess();
      let finishTransactionSignal!: () => void;
      const transactionDone = new Promise<void>((resolve) => {
        finishTransactionSignal = resolve;
      });
      activeTransactionDone = transactionDone;
      let transactionOpen = false;
      let transactionFinished = false;
      let sessionActive = true;
      let cursorFailure: Error | undefined;
      const assertTransactionHealthy = () => {
        if (cursorFailure) throw cursorFailure;
      };
      const assertSessionActive = () => {
        if (!sessionActive) throw new Error("Database transaction session is no longer active");
        assertAvailable();
        assertTransactionHealthy();
      };
      let accessReleased = false;
      const cursors = new Set<DatabaseCursor<Record<string, unknown>>>();
      const cursorHolds = new Map<DatabaseCursor<Record<string, unknown>>, boolean>();
      const releaseWhenIdle = () => {
        if (!transactionFinished || cursors.size > 0 || accessReleased) return;
        accessReleased = true;
        releaseAccess();
      };
      const finishTransaction = () => {
        transactionFinished = true;
        if (activeTransactionDone === transactionDone) activeTransactionDone = undefined;
        releaseWhenIdle();
        finishTransactionSignal();
      };

      try {
        assertAvailable();
        await db.exec("BEGIN");
        transactionOpen = true;
        const query = async <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => {
          const result = await db.query<R>(sql, params);
          return { rows: result.rows };
        };
        const session: DatabaseSession = {
          kind: "pglite",
          async query<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
            assertSessionActive();
            return query<R>(sql, params);
          },
          async exec(sql: string) {
            assertSessionActive();
            await db.exec(sql);
          },
          async openCursor<R extends Record<string, unknown>>(
            sql: string,
            params: unknown[] = [],
            options: DatabaseCursorOptions = {},
          ) {
            assertSessionActive();
            if (!transactionOpen) throw new Error("Database cursor requires an open transaction");
            const cursor = await openDatabaseCursor<R>(query, sql, params, options);
            let tracked!: DatabaseCursor<R>;
            tracked = trackDatabaseCursor(cursor, (closeError) => {
              const key = tracked as DatabaseCursor<Record<string, unknown>>;
              cursors.delete(key);
              openCursors.delete(key);
              cursorHolds.delete(key);
              if (closeError !== undefined) {
                cursorFailure ??= new Error("PGlite cursor cleanup failed", { cause: closeError });
                if (!transactionOpen) closeRequested = true;
              }
              releaseWhenIdle();
            });
            const key = tracked as DatabaseCursor<Record<string, unknown>>;
            cursors.add(key);
            openCursors.add(key);
            cursorHolds.set(key, options.hold === true);
            try {
              assertSessionActive();
            } catch (error) {
              try {
                await tracked.close();
              } catch (closeError) {
                throw new AggregateError([error, closeError], "PGlite cursor could not be closed during shutdown");
              }
              throw error;
            }
            return tracked;
          },
          async commit() {
            assertSessionActive();
            if (!transactionOpen) return;
            if ([...cursorHolds.values()].some((hold) => !hold)) {
              throw new Error("Database cursors that outlive a transaction must use hold: true");
            }
            await db.exec("COMMIT");
            transactionOpen = false;
          },
        };
        assertAvailable();
        const result = await work(session);
        sessionActive = false;
        assertAvailable();
        assertTransactionHealthy();
        if ([...cursorHolds.values()].some((hold) => !hold)) {
          throw new Error("Database cursors that outlive a transaction must use hold: true");
        }
        if (transactionOpen) {
          await db.exec("COMMIT");
          transactionOpen = false;
        }
        finishTransaction();
        return result;
      } catch (error) {
        sessionActive = false;
        const failures = [error, ...await closeCursors(cursors)];
        if (transactionOpen) {
          try {
            await db.exec("ROLLBACK");
            transactionOpen = false;
          } catch (rollbackError) {
            closeRequested = true;
            failures.push(rollbackError);
          }
        }
        finishTransaction();
        if (failures.length > 1) {
          throw new AggregateError(failures, "Database transaction failed and cursor cleanup was incomplete");
        }
        throw error;
      }
    },
    close() {
      if (closePromise) return closePromise;
      closeRequested = true;
      closePromise = (async () => {
        const failures: unknown[] = [];
        const transactionDone = activeTransactionDone;
        if (transactionDone) await transactionDone;
        failures.push(...await closeCursors(openCursors));

        const release = await acquireExclusiveAccess(true);
        try {
          await db.close();
        } catch (error) {
          failures.push(error);
        } finally {
          release();
        }

        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(failures, "PGlite database could not be closed cleanly");
        }
      })();
      return closePromise;
    },
  };
}
