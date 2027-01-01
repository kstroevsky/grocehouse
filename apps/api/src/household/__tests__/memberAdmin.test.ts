import assert from "node:assert/strict";
import test from "node:test";
import { createTestDatabase } from "../../db/testDatabase.js";
import { registerHouseholdMember, revokeMemberSessions } from "../memberAdmin.js";
import { issueHouseholdSession, resolveHouseholdSession } from "../sessionAccess.js";

test("operator enrollment is atomic and lost-phone recovery stays within the member and household", async t => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const one = { householdId: "home", memberId: "one" };
  const two = { ...one, memberId: "two" };
  const other = { ...one, householdId: "elsewhere" };
  await registerHouseholdMember(db, one, "One", "Home");
  await registerHouseholdMember(db, two, "Two");
  await assert.rejects(registerHouseholdMember(db, other, "Imposter", "Elsewhere"));
  assert.equal((await db.query("SELECT id FROM households WHERE id='elsewhere'")).rows.length, 0);
  await assert.rejects(registerHouseholdMember(db, { ...other, memberId: "orphan" }, "Orphan"));
  assert.equal((await db.query("SELECT id FROM members WHERE id='orphan'")).rows.length, 0);
  await db.exec("INSERT INTO households(id,display_name) VALUES('elsewhere','Elsewhere'); INSERT INTO household_memberships(household_id,member_id) VALUES('elsewhere','one')");
  const issue = async (access: typeof one) => (await issueHouseholdSession(db, access, new Date(Date.now() + 60000))).token;
  const tokens = await Promise.all([one, one, two, other].map(issue));
  assert.equal(await revokeMemberSessions(db, one), 2);
  assert.equal(await revokeMemberSessions(db, one), 0);
  for (const token of tokens.slice(0, 2)) assert.equal(await resolveHouseholdSession(db, token), undefined);
  for (const token of tokens.slice(2)) assert.ok(await resolveHouseholdSession(db, token));
  assert.ok(await resolveHouseholdSession(db, await issue(one)));
});
