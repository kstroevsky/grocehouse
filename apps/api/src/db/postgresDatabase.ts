import pg from "pg";
import type { Database, DatabaseCursor, DatabaseCursorOptions, DatabaseSession } from "./database.js";
import { openDatabaseCursor, trackDatabaseCursor } from "./databaseCursor.js";

export function openPostgresDatabase(url: string): Database {
  const pool = new pg.Pool({ connectionString: url });
  let closeRequested = false;
  let closePromise: Promise<void> | undefined;
  const openCursors = new Set<DatabaseCursor<Record<string, unknown>>>();

  function assertAvailable(): void {
    if (closeRequested) throw new Error("PostgreSQL database is closing or closed");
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

  return {
    kind: "postgres",
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      assertAvailable();
      const result = await pool.query<T>(sql, params);
      return { rows: result.rows };
    },
    async exec(sql: string) {
      assertAvailable();
      await pool.query(sql);
    },
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>) {
      assertAvailable();
      const client = await pool.connect();
      if (closeRequested) {
        client.release();
        assertAvailable();
      }
      let transactionOpen = false;
      let transactionFinished = false;
      let sessionActive = true;
      const assertSessionActive = () => {
        if (!sessionActive) throw new Error("Database transaction session is no longer active");
        assertAvailable();
      };
      let connectionReleased = false;
      let connectionError: Error | undefined;
      const cursors = new Set<DatabaseCursor<Record<string, unknown>>>();
      const cursorHolds = new Map<DatabaseCursor<Record<string, unknown>>, boolean>();
      const releaseWhenIdle = () => {
        if (!transactionFinished || cursors.size > 0 || connectionReleased) return;
        connectionReleased = true;
        client.release(connectionError);
      };
      const asError = (error: unknown) => error instanceof Error
        ? error
        : new Error("Database cursor cleanup failed", { cause: error });
      const assertConnectionHealthy = () => {
        if (connectionError) {
          throw new Error("PostgreSQL database connection is unavailable after cursor cleanup failed", {
            cause: connectionError,
          });
        }
      };
      try {
        await client.query("BEGIN");
        transactionOpen = true;
        const query = async <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => {
          assertConnectionHealthy();
          const result = await client.query<R>(sql, params);
          return { rows: result.rows };
        };
        const session: DatabaseSession = {
          kind: "postgres",
          async query<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
            assertSessionActive();
            return query<R>(sql, params);
          },
          async exec(sql: string) {
            assertSessionActive();
            assertConnectionHealthy();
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
            tracked = trackDatabaseCursor(cursor, (closeError) => {
              const key = tracked as DatabaseCursor<Record<string, unknown>>;
              cursors.delete(key);
              openCursors.delete(key);
              cursorHolds.delete(key);
              if (closeError !== undefined) connectionError = asError(closeError);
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
                throw new AggregateError([error, closeError], "PostgreSQL cursor could not be closed during shutdown");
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
            assertConnectionHealthy();
            await client.query("COMMIT");
            transactionOpen = false;
          },
        };
        assertAvailable();
        const result = await work(session);
        sessionActive = false;
        assertAvailable();
        assertConnectionHealthy();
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
        const failures = [error, ...await closeCursors(cursors)];
        if (transactionOpen) {
          try {
            await client.query("ROLLBACK");
            transactionOpen = false;
          } catch (rollbackError) {
            connectionError = asError(rollbackError);
            failures.push(rollbackError);
          }
        }
        transactionFinished = true;
        releaseWhenIdle();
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
        const failures = await closeCursors(openCursors);
        try {
          await pool.end();
        } catch (error) {
          failures.push(error);
        }

        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(failures, "PostgreSQL database could not be closed cleanly");
        }
      })();
      return closePromise;
    },
  };
}
