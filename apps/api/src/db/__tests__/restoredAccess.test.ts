import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { issueHouseholdSession, resolveHouseholdSession } from "../../household/sessionAccess.js";
import { acceptInvitation, issueInvitation, prepareInvitation } from "../../household/invitations.js";
import { registerHouseholdMember } from "../../household/memberAdmin.js";
import { createTestDatabase } from "../testDatabase.js";
import { inspectRestoredAccess, invalidateRestoredAccess, recoveryTarget } from "../restoredAccess.js";

test("recovery requires a separate target even with alternate paths and PostgreSQL credentials", async t => {
  const root = await mkdtemp(join(tmpdir(), "grocehouse-recovery-target-"));
  const link = join(root, "alias");
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "PG_VERSION"), "18");
  await symlink(root, link);
  const local = "pglite:" + root;
  await assert.rejects(recoveryTarget(undefined, local));
  await assert.rejects(recoveryTarget(local, local));
  await assert.rejects(recoveryTarget("pglite:" + link, local));
  await assert.rejects(recoveryTarget("pglite:relative", local));
  await assert.rejects(recoveryTarget("pglite:" + join(root, "missing"), local));
  const live = "postgres://app@localhost/household";
  for (const target of [
    "postgresql://admin@127.0.0.1:5432/household?sslmode=require",
    "postgres://operator@LOCALHOST/%68ousehold",
    "postgres://operator@other/restored?host=localhost",
    "postgres://operator@other",
  ]) await assert.rejects(recoveryTarget(target, live));
  const separate = "postgres://admin@localhost/restored";
  assert.equal(await recoveryTarget(separate, live), separate);
  assert.equal(await recoveryTarget(local, live), "pglite:" + await realpath(root));
});

test("restored access cleanup rolls back on error, preserves owners and allows subsequent session issuance", async t => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const access = { householdId: "home", memberId: "one" };
  await registerHouseholdMember(db, access, "One", "Home");
  const issue = () => issueHouseholdSession(db, access, new Date(Date.now() + 60000));
  const session = await issue();
  const invitation = await issueInvitation(db, access, 1);
  const claim = await prepareInvitation(db, invitation.code);
  assert.ok(claim);
  const before = { sessions: 1, invitations: 1, owners: 1 };
  assert.deepEqual(await inspectRestoredAccess(db), before);
  await db.exec("ALTER TABLE household_sessions ADD CONSTRAINT refuse_revocation CHECK (revoked_at IS NULL)");
  await assert.rejects(invalidateRestoredAccess(db), /refuse_revocation/);
  assert.deepEqual(await inspectRestoredAccess(db), before);
  assert.ok(await resolveHouseholdSession(db, session.token));
  await db.exec("ALTER TABLE household_sessions DROP CONSTRAINT refuse_revocation");
  const after = { sessions: 0, invitations: 0, owners: 1 };
  assert.deepEqual(await invalidateRestoredAccess(db), after);
  const revoked = await db.query("SELECT revoked_at FROM household_sessions");
  assert.deepEqual(await invalidateRestoredAccess(db), after);
  assert.deepEqual((await db.query("SELECT revoked_at FROM household_sessions")).rows, revoked.rows);
  assert.equal(await resolveHouseholdSession(db, session.token), undefined);
  assert.equal(await acceptInvitation(db, claim.token), false);
  assert.equal(await prepareInvitation(db, invitation.code), undefined);
  assert.ok(await resolveHouseholdSession(db, (await issue()).token));
});
