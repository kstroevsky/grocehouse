import { openDatabase } from "./client.js";
import { runMigrations } from "./migrationRunner.js";

const db = await openDatabase();
try {
  const applied = await runMigrations(db);
  for (const name of applied) {
    console.log(`applied ${name} via ${db.kind}`);
  }
} finally {
  await db.close();
}
