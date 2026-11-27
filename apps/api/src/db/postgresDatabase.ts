import pg from "pg";
import type { Database, DatabaseSession } from "./database.js";

export function openPostgresDatabase(url: string): Database {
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
