import { databaseUrl, openDatabase } from "../apps/api/src/db/client.ts";
import { inspectRestoredAccess, invalidateRestoredAccess, recoveryTarget } from "../apps/api/src/db/restoredAccess.ts";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--invalidate")) {
  throw new Error("Usage: pnpm db:recovery:access [--invalidate]");
}
const target = await recoveryTarget(process.env.RECOVERY_DATABASE_URL, databaseUrl);
const db = await openDatabase(target);
try {
  const apply = args[0] === "--invalidate";
  const counts = apply ? await invalidateRestoredAccess(db) : await inspectRestoredAccess(db);
  console.log(JSON.stringify({ mode: apply ? "invalidated" : "inspection", ...counts }));
} finally {
  await db.close();
}
