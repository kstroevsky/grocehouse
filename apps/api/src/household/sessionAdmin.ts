import { openDatabase } from "../db/client.js";
import { issueHouseholdSession } from "./sessionAccess.js";

function usage(): never {
  throw new Error("Usage: pnpm --filter @groceries/api session:issue -- <household-id> <member-id> <ttl-hours>");
}

const [command, separatorOrHouseholdId, ...remainingArgs] = process.argv.slice(2);
const [householdId, memberId, ttlHoursRaw] = separatorOrHouseholdId === "--"
  ? remainingArgs
  : [separatorOrHouseholdId, ...remainingArgs];
if (command !== "issue" || !householdId || !memberId || !ttlHoursRaw) usage();
const ttlHours = Number(ttlHoursRaw);
if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 720) {
  throw new Error("Session TTL must be an integer from 1 to 720 hours");
}

const db = await openDatabase();
try {
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
  const session = await issueHouseholdSession(db, { householdId, memberId }, expiresAt);
  process.stdout.write(`${JSON.stringify({ householdId, memberId, ...session })}\n`);
} finally {
  await db.close();
}
