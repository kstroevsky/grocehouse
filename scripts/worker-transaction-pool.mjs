// Disposable pilot container only. Migrations and fixture setup use its direct connection.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openHyperdrivePostgresDatabase } from "../apps/api/src/db/hyperdrivePostgresDatabase.ts";

export async function startTransactionPool(container, admin) {
  const password = randomUUID();
  await admin.exec(`
    CREATE ROLE pilot_runtime LOGIN PASSWORD '${password}';
    GRANT USAGE ON SCHEMA public TO pilot_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO pilot_runtime;
    REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM pilot_runtime;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO pilot_runtime;
  `);
  execFileSync("docker", ["exec", container, "apk", "add", "--no-cache", "pgbouncer"]);
  console.log(execFileSync("docker", ["exec", container, "pgbouncer", "--version"], { encoding: "utf8" }).split("\n")[0]);
  // DISCARD ALL after every transaction exposes accidental reliance on session
  // state even when the pool happens to return the same physical connection.
  execFileSync("docker", ["exec", "-i", "-u", "postgres", container, "sh", "-eu"], {
    input: `umask 077
cd /tmp
echo '"pilot_runtime" "${password}"' > pilot-users
cat > pilot.ini <<'INI'
[databases]
postgres = host=127.0.0.1 port=5432 dbname=postgres
[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
auth_type = scram-sha-256
auth_file = /tmp/pilot-users
pool_mode = transaction
default_pool_size = 2
server_reset_query = DISCARD ALL
server_reset_query_always = 1
logfile = /tmp/pilot.log
pidfile = /tmp/pilot.pid
INI
pgbouncer -d /tmp/pilot.ini
`,
  });
  const endpoint = execFileSync("docker", ["port", container, "6432/tcp"], { encoding: "utf8" }).trim();
  assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
  const url = `postgres://pilot_runtime:${password}@${endpoint}/postgres`;
  const db = await openHyperdrivePostgresDatabase(url);
  try {
    const probe = await db.query(`SELECT current_user AS role,
      has_table_privilege('schema_migrations', 'UPDATE') AS migration_write,
      has_schema_privilege('public', 'CREATE') AS schema_create`);
    assert.deepEqual(probe.rows, [{ role: "pilot_runtime", migration_write: false, schema_create: false }]);
    // A holdable cursor survives commit on a direct connection. Confirm this
    // rehearsal actually loses it before exercising the streamed V6 export.
    await db.transaction(async tx => {
      await tx.exec("DECLARE pool_probe CURSOR WITH HOLD FOR SELECT 1 AS marker");
      assert.deepEqual((await tx.query("FETCH NEXT FROM pool_probe")).rows, [{ marker: 1 }]);
    });
    await assert.rejects(db.query("FETCH NEXT FROM pool_probe"), { code: "34000" });
    console.log("PASS restricted Worker role and transaction pool session reset");
  } finally {
    await db.close();
  }
  return url;
}
