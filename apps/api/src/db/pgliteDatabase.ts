import { PGlite } from "@electric-sql/pglite";
import type { Database, DatabaseSession } from "./database.js";

export async function openPGliteDatabase(path?: string): Promise<Database> {
  const db = new PGlite(path);
  await db.waitReady;
  let operationTail: Promise<void> = Promise.resolve();

  async function withExclusiveAccess<T>(work: () => Promise<T>): Promise<T> {
    const previous = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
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
      return withExclusiveAccess(async () => {
        let transactionOpen = false;
        try {
          await db.exec("BEGIN");
          transactionOpen = true;
          const session: DatabaseSession = {
            kind: "pglite",
            async query<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
              const result = await db.query<R>(sql, params);
              return { rows: result.rows };
            },
            async exec(sql: string) {
              await db.exec(sql);
            },
          };
          const result = await work(session);
          await db.exec("COMMIT");
          transactionOpen = false;
          return result;
        } catch (error) {
          if (transactionOpen) {
            try {
              await db.exec("ROLLBACK");
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], "Transaction failed and rollback also failed");
            }
          }
          throw error;
        }
      });
    },
    async close() {
      await db.close();
    },
  };
}
