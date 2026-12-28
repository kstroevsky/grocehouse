import { cancelInvitation, issueInvitation } from "./invitations.js";
import { openDatabase } from "../db/client.js";
import { registerHouseholdMember, revokeMemberSessions, setHouseholdOwner } from "./memberAdmin.js";
import { issueHouseholdSession } from "./sessionAccess.js";

const [command, ...args] = process.argv.slice(2);
if (args[0] === "--") args.shift();
const [householdId, memberId, value, fourth] = args;
const arity = new Map([
  ["create", 4], ["prepare-restore", 4], ["add", 3], ["issue", 3], ["invite", 3],
  ["owner", 2], ["revoke", 2], ["cancel", 2],
]);
if (!householdId || !memberId || !command || arity.get(command) !== args.length) {
  throw new Error([
    "household:prepare-restore -- <household-id> <exporting-member-id> <archive-path> <expected-sha256>",
    "household:create -- <household-id> <member-id> <member-name> <household-name>",
    "household:set-owner -- <household-id> <member-id>",
    "household:add-member -- <household-id> <member-id> <member-name>",
    "household:invite -- <household-id> <member-id> <session-hours>",
    "household:cancel-invite -- <household-id> <member-id>",
    "session:issue -- <household-id> <member-id> <ttl-hours>",
    "session:revoke-member -- <household-id> <member-id>",
  ].join("\n"));
}
const access = { householdId, memberId };
const db = await openDatabase();
try {
  if (command === "prepare-restore") {
    const { prepareHouseholdRestore } = await import("./prepareRestore.js");
    await prepareHouseholdRestore(db, access, value!, fourth!);
    console.log("Restored the exporting member identity only. Issue access, then import the same archive in the app.");
  } else if (command === "issue" || command === "invite") {
    const hours = Number(value);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      throw new Error("Session TTL must be an integer from 1 to 720 hours");
    }
    const session = command === "invite" ? await issueInvitation(db, access, hours)
      : await issueHouseholdSession(db, access, new Date(Date.now() + hours * 3_600_000));
    console.log(JSON.stringify({ ...access, ...session }));
  } else if (command === "owner") {
    await setHouseholdOwner(db, access);
    console.log(JSON.stringify(access));
  } else if (command === "cancel") {
    console.log(JSON.stringify({ ...access, cancelled: await cancelInvitation(db, access) }));
  } else if (command === "revoke") {
    console.log(JSON.stringify({ ...access, revoked: await revokeMemberSessions(db, access) }));
  } else {
    await registerHouseholdMember(db, access, value!, fourth);
    console.log(JSON.stringify(access));
  }
} finally {
  await db.close();
}
