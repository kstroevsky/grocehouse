import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";
import { createLocalReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { issueHouseholdSession, resolveHouseholdSession } from "../sessionAccess.js";
import { registerHouseholdMember, setHouseholdOwner } from "../memberAdmin.js";
import { issueInvitation, prepareInvitation, acceptInvitation } from "../invitations.js";
import { createHouseholdTransferPendingState } from "../householdTransferPendingState.js";
import { decodeHouseholdTransferBackup, streamHouseholdTransferBackup, exportHouseholdTransferBackup } from "../householdTransferBackup.js";
import { importHouseholdTransferBackup, HouseholdBackupImportConflictError } from "../householdBackupImport.js";

test("owner removal and voluntary departure end only scoped access, including outstanding invitations", async t => {
  const databaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;
  const { db, app } = await createTestServer({ databaseUrl, resetDatabase: Boolean(databaseUrl) });
  t.after(() => app.close());
  const home = { householdId: "home", memberId: "alex" };
  const peer = { ...home, memberId: "sam" };
  const leaver = { ...home, memberId: "lee" };
  const away = { householdId: "away", memberId: "pat" };
  await registerHouseholdMember(db, home, "Alex", "Home");
  await registerHouseholdMember(db, peer, "Sam");
  await registerHouseholdMember(db, leaver, "Lee");
  await registerHouseholdMember(db, away, "Pat", "Away");
  await db.exec("INSERT INTO household_memberships(household_id,member_id) VALUES('away','sam')");
  const issue = async (access: typeof peer) => (await issueHouseholdSession(db, access, new Date(Date.now()+120000))).token;
  const owner = await issue(home), sam = await issue(peer), second = await issue(peer), lee = await issue(leaver);
  const remote = await issue({ ...away, memberId: "sam" });
  const claim = await prepareInvitation(db, (await issueInvitation(db, peer, 24)).code);
  const remove = (token: string, id: string) => app.inject({ method: "DELETE", url: "/household/members/" + id,
    headers: { authorization: "Bearer " + token } });
  assert.equal((await remove(owner, "alex")).statusCode, 409);
  assert.equal((await remove(sam, "lee")).statusCode, 403);
  assert.equal((await remove(owner, "pat")).statusCode, 404);
  const legacy = { "x-groceries-household-id": "home", "x-groceries-member-id": "alex" };
  assert.equal((await app.inject({ method: "DELETE", url: "/household/members/sam", headers: legacy })).statusCode, 401);
  assert.equal((await remove(owner, "sam")).statusCode, 200);
  assert.equal((await remove(owner, "sam")).statusCode, 404);
  assert.equal((await remove(lee, "lee")).statusCode, 200);
  for (const token of [sam, second, lee]) assert.equal(await resolveHouseholdSession(db, token), undefined);
  assert.ok(await resolveHouseholdSession(db, remote));
  assert.equal(await acceptInvitation(db, claim!.token), false);
  await assert.rejects(issue(peer));
  await assert.rejects(issueInvitation(db, peer, 24));
  await assert.rejects(setHouseholdOwner(db, peer));
  const roster = await app.inject({ method: "GET", url: "/household/members", headers: { authorization: "Bearer " + owner } });
  assert.deepEqual(roster.json().members, [{ memberId: "alex", displayName: "Alex", owner: true, canInvite: true }]);
  assert.equal((await app.inject({ method: "GET", url: "/household/members", headers: {
    ...legacy, "x-groceries-member-id": "sam",
  } })).statusCode, 404);

  const logical = await app.inject({ method: "GET", url: "/household/backup", headers: { authorization: "Bearer " + owner } });
  assert.equal(logical.statusCode, 409);
  const media = createLocalReceiptMediaStore();
  const state = createHouseholdTransferPendingState("alex", []);
  const backup = await exportHouseholdTransferBackup(db, media, "home", state);
  assert.deepEqual(backup.departedMemberIds, ["lee", "sam"]);
  assert.equal(backup.tables.members.length, 3);
  const chunks = [];
  for await (const chunk of streamHouseholdTransferBackup(db, media, "home", state, new Date(backup.exportedAt))) chunks.push(chunk);
  const archive = JSON.parse(Buffer.concat(chunks).toString());
  assert.deepEqual(archive, backup);
  for (const bad of [["sam","sam"], ["alex"], ["foreign"], null]) {
    assert.throws(() => decodeHouseholdTransferBackup({ ...archive, departedMemberIds: bad }), /departed/i);
  }
  const target = await createTestServer();
  t.after(() => target.app.close());
  const decoded = decodeHouseholdTransferBackup(archive, "home");
  await importHouseholdTransferBackup(target.db, media, decoded);
  assert.equal((await importHouseholdTransferBackup(target.db, media, decoded)).insertedRecords, 0);
  await assert.rejects(issueHouseholdSession(target.db, peer, new Date(Date.now()+60000)));
  const { departedMemberIds: _departed, ...v6Fields } = archive;
  const old = { ...v6Fields, formatVersion: 6 };
  await importHouseholdTransferBackup(target.db, media, decodeHouseholdTransferBackup(old));
  await assert.rejects(issueInvitation(target.db, peer, 24));
  const conflict = await createTestServer();
  t.after(() => conflict.app.close());
  await importHouseholdTransferBackup(conflict.db, media, decodeHouseholdTransferBackup(old));
  await assert.rejects(importHouseholdTransferBackup(conflict.db, media, decoded), HouseholdBackupImportConflictError);
  await issueInvitation(conflict.db, peer, 24);
});
