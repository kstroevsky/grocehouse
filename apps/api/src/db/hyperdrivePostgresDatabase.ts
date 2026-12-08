import pg from "pg";
import type { Database, DatabaseCursor, DatabaseCursorOptions, DatabaseSession } from "./database.js";
import { openDatabaseCursor, trackDatabaseCursor } from "./databaseCursor.js";

export async function openHyperdrivePostgresDatabase(connectionString: string): Promise<Database> {
  const client = new pg.Client({ connectionString });
  await client.connect();

  let operationTail: Promise<void> = Promise.resolve();
  let closeRequested = false;
  let connectionFailure: Error | undefined;
  let clientEndPromise: Promise<void> | undefined;
  let databaseClosePromise: Promise<void> | undefined;
  const openCursors = new Set<DatabaseCursor<Record<string, unknown>>>();

  const asError = (error: unknown) => error instanceof Error
    ? error
    : new Error("Database cursor cleanup failed", { cause: error });

  function assertAvailable(): void {
    if (connectionFailure) {
      throw new Error("Hyperdrive database connection is unavailable after cursor cleanup failed", {
        cause: connectionFailure,
      });
    }
    if (closeRequested) throw new Error("Hyperdrive database connection is closing or closed");
  }

  function assertConnectionHealthy(): void {
    if (connectionFailure) {
      throw new Error("Hyperdrive database connection is unavailable after cursor cleanup failed", {
        cause: connectionFailure,
      });
    }
  }

  async function acquireExclusiveAccess(allowClosing = false): Promise<() => void> {
    if (!allowClosing) assertAvailable();
    const previous = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    let released = false;
    const releaseAccess = () => {
      if (released) return;
      released = true;
      release();
    };

    if (!allowClosing) {
      try {
        assertAvailable();
      } catch (error) {
        releaseAccess();
        throw error;
      }
    }
    return releaseAccess;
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

  function endClient(): Promise<void> {
    clientEndPromise ??= client.end();
    return clientEndPromise;
  }

  const session: DatabaseSession = {
    kind: "postgres",
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      return withExclusiveAccess(async () => {
        const result = await client.query<T>(sql, params);
        return { rows: result.rows };
      });
    },
    async exec(sql: string) {
      await withExclusiveAccess(() => client.query(sql).then(() => undefined));
    },
  };

  return {
    ...session,
    async transaction<T>(work: (tx: DatabaseSession) => Promise<T>) {
      const releaseAccess = await acquireExclusiveAccess();
      let transactionOpen = false;
      let transactionFinished = false;
      let sessionActive = true;
      const assertSessionActive = () => {
        if (!sessionActive) throw new Error("Database transaction session is no longer active");
        assertAvailable();
      };
      let accessReleased = false;
      const cursors = new Set<DatabaseCursor<Record<string, unknown>>>();
      const cursorHolds = new Map<DatabaseCursor<Record<string, unknown>>, boolean>();
      const releaseWhenIdle = () => {
        if (!transactionFinished || (cursors.size > 0 && !connectionFailure) || accessReleased) return;
        accessReleased = true;
        releaseAccess();
      };
      const closeOpenCursors = async (): Promise<unknown[]> => {
        const failures: unknown[] = [];
        for (const cursor of [...cursors]) {
          try {
            await cursor.close();
          } catch (error) {
            failures.push(error);
          }
        }
        return failures;
      };

      try {
        await client.query("BEGIN");
        transactionOpen = true;
      } catch (error) {
        connectionFailure = asError(error);
        closeRequested = true;
        transactionFinished = true;
        releaseWhenIdle();
        await endClient();
        throw error;
      }

      const query = async <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        assertConnectionHealthy();
        const result = await client.query<R>(sql, params);
        return { rows: result.rows };
      };
      const tx: DatabaseSession = {
        kind: "postgres",
        async query<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
          assertSessionActive();
          return query<R>(sql, params);
        },
        async exec(sql: string) {
          assertSessionActive();
          await client.query(sql);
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
          tracked = trackDatabaseCursor(cursor, async (closeError) => {
            const key = tracked as DatabaseCursor<Record<string, unknown>>;
            cursors.delete(key);
            openCursors.delete(key);
            cursorHolds.delete(key);
            if (closeError !== undefined) {
              connectionFailure = asError(closeError);
              closeRequested = true;
            }
            releaseWhenIdle();
            if (closeError !== undefined && transactionFinished) await endClient();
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
              throw new AggregateError([error, closeError], "Hyperdrive cursor could not be closed during shutdown");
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
          await client.query("COMMIT");
          transactionOpen = false;
        },
      };

      try {
        assertAvailable();
        const result = await work(tx);
        sessionActive = false;
        assertAvailable();
        if ([...cursorHolds.values()].some((hold) => !hold)) {
          throw new Error("Database cursors that outlive a transaction must use hold: true");
        }
        if (transactionOpen) {
          await client.query("COMMIT");
          transactionOpen = false;
        }
        transactionFinished = true;
        releaseWhenIdle();
        return result;
      } catch (error) {
        sessionActive = false;
        const failures = [error, ...await closeOpenCursors()];
        if (transactionOpen) {
          try {
            await client.query("ROLLBACK");
            transactionOpen = false;
          } catch (rollbackError) {
            connectionFailure = asError(rollbackError);
            closeRequested = true;
            failures.push(rollbackError);
          }
        }
        transactionFinished = true;
        releaseWhenIdle();
        if (connectionFailure) {
          try {
            await endClient();
          } catch (closeError) {
            failures.push(closeError);
          }
        }
        if (failures.length > 1) {
          throw new AggregateError(failures, "Database transaction failed and cursor cleanup was incomplete");
        }
        throw error;
      }
    },
    async close() {
      if (databaseClosePromise) return databaseClosePromise;
      closeRequested = true;
      databaseClosePromise = (async () => {
        const failures: unknown[] = [];
        for (const cursor of [...openCursors]) {
          try {
            await cursor.close();
          } catch (error) {
            failures.push(error);
          }
        }

        const release = await acquireExclusiveAccess(true);
        try {
          await endClient();
        } catch (error) {
          failures.push(error);
        } finally {
          release();
        }

        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(failures, "Hyperdrive database connection could not be closed cleanly");
        }
      })();
      return databaseClosePromise;
    },
  };
}
