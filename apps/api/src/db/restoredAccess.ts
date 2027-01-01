import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Database, DatabaseSession } from "./database.js";

// Compare the database endpoint, not credentials or TLS options. Refuse URLs
// with alternate routing parameters that could override the host or database.
function postgresEndpoint(value: string) {
  try {
    const url = new URL(value);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2
      || ["host", "hostaddr", "port", "database", "dbname", "service", "connectionString"].some(key => url.searchParams.has(key))) {
      throw new Error();
    }
    const host = decodeURIComponent(url.hostname).toLowerCase().replace(/\.$/, "");
    const normalized = ["localhost", "127.0.0.1", "[::1]"].includes(host) ? "localhost" : host;
    return JSON.stringify([normalized, Number(url.port || 5432), decodeURIComponent(url.pathname.slice(1))]);
  } catch {
    // URL parsing errors can contain credentials.
    throw new Error("Use an explicit PostgreSQL host, port and database path without routing overrides");
  }
}

export async function recoveryTarget(input: string | undefined, application: string): Promise<string> {
  const target = input?.trim();
  const conflict = new Error("Set RECOVERY_DATABASE_URL to a separate restored database");
  if (!target || target === application) throw conflict;
  if (target.startsWith("pglite:")) {
    const path = target.slice(7);
    if (!isAbsolute(path) || !(await stat(join(path, "PG_VERSION"))).isFile()) {
      throw new Error("Use an existing restored PGlite database with an absolute path");
    }
    const canonical = await realpath(path);
    if (application.startsWith("pglite:") && application !== "pglite:") {
      const current = await realpath(application.slice(7)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (current === canonical) throw conflict;
    }
    return "pglite:" + canonical;
  }
  const endpoint = postgresEndpoint(target);
  if (!application.startsWith("pglite:") && endpoint === postgresEndpoint(application)) throw conflict;
  return target;
}

// A full database restore can revive sessions and invitations withdrawn after
// the snapshot. Never run this as part of normal application startup or migration.
export async function inspectRestoredAccess(db: DatabaseSession) {
  const { rows } = await db.query<{ sessions: number; invitations: number; owners: number }>(
    `SELECT (SELECT count(*)::int FROM household_sessions WHERE revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at>now())) AS sessions,
            (SELECT count(*)::int FROM household_invitations) AS invitations,
            (SELECT count(*)::int FROM household_owners) AS owners`,
  );
  return rows[0]!;
}

export async function invalidateRestoredAccess(db: Database) {
  return db.transaction(async tx => {
    await tx.exec("DELETE FROM household_invitations");
    await tx.exec("UPDATE household_sessions SET revoked_at=now() WHERE revoked_at IS NULL");
    const result = await inspectRestoredAccess(tx);
    if (result.sessions || result.invitations) throw new Error("Restored credentials remain active");
    return result;
  });
}
