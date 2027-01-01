import type { Database } from "./db/database.js";

export function apiHealthStatus(database: Database["kind"]) {
  return { status: "ok" as const, service: "groceries-api" as const, phase: "P2" as const, database };
}

export function apiUnavailableStatus(database: Database["kind"]) {
  return {
    statusCode: 503,
    body: { status: "unavailable", service: "groceries-api", database },
  } as const;
}

export async function apiReadinessStatus(
  db: Database,
  requiredMigrationNames: readonly string[],
): Promise<{
  statusCode: 200 | 503;
  body:
    | { status: "ready"; service: "groceries-api"; database: Database["kind"] }
    | { status: "unavailable"; service: "groceries-api"; database: Database["kind"] };
}> {
  try {
    const applied = await db.query<{ count: number | string }>(
      "SELECT count(*)::int AS count FROM schema_migrations WHERE name=ANY($1::text[])",
      [requiredMigrationNames],
    );
    if (Number(applied.rows[0]?.count) !== requiredMigrationNames.length) {
      return apiUnavailableStatus(db.kind);
    }
    return {
      statusCode: 200,
      body: { status: "ready", service: "groceries-api", database: db.kind },
    };
  } catch {
    return apiUnavailableStatus(db.kind);
  }
}
