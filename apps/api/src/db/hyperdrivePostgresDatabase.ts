import pg from "pg";
import type { Database, DatabaseSession } from "./database.js";

export async function openHyperdrivePostgresDatabase(connectionString: string): Promise<Database> {
  const client = new pg.Client({ connectionString });
  await client.connect();

  const session: DatabaseSession = {
    kind: "postgres",
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const result = await client.query<T>(sql, params);
      return { rows: result.rows };
    },
    async exec(sql: string) {
      await client.query(sql);
    },
  };

  return {
    ...session,
    async transaction<T>(work: (tx: DatabaseSession) => Promise<T>) {
      await client.query("BEGIN");
      try {
        const result = await work(session);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
    async close() {
      await client.end();
    },
  };
}
