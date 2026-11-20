import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const databaseUrl = process.env.DATABASE_URL ?? `pglite:${resolve(workspaceRoot, ".pglite/p0")}`;

export interface DatabaseSession {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  kind: "postgres" | "pglite";
}

export interface Database extends DatabaseSession {
  transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function openDatabase(url = databaseUrl): Promise<Database> {
  if (url.startsWith("pglite:")) {
    const rawPath = url.slice("pglite:".length);
    const path = rawPath ? resolve(rawPath) : undefined;
    if (path) {
      await mkdir(dirname(path), { recursive: true });
    }
    const db = new PGlite(path || undefined);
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

  const pool = new pg.Pool({ connectionString: url });
  return {
    kind: "postgres",
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const result = await pool.query<T>(sql, params);
      return { rows: result.rows };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const session: DatabaseSession = {
          kind: "postgres",
          async query<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
            const result = await client.query<R>(sql, params);
            return { rows: result.rows };
          },
          async exec(sql: string) {
            await client.query(sql);
          },
        };
        const result = await work(session);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}
