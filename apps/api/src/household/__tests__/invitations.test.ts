import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";
import { cancelInvitation, issueInvitation } from "../invitations.js";
import { registerHouseholdMember, revokeMemberSessions } from "../memberAdmin.js";

for (const engine of ["PGlite", "PostgreSQL"]) {
  const databaseUrl = engine === "PostgreSQL" ? process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL : undefined;
  const skip = engine === "PostgreSQL" && !databaseUrl ? "requires GROCERIES_HOUSEHOLD_POSTGRES_URL" : false;
  test(`${engine} invitations activate one scoped session and support revocation`, { skip }, async t => {
    const { app, db } = await createTestServer({ databaseUrl, resetDatabase: Boolean(databaseUrl),
      routeDependencies: { requireAuthenticatedSession: true, allowLegacyAccess: false } });
    t.after(() => app.close());
    const access = { householdId: "home", memberId: "sam" };
    await registerHouseholdMember(db, access, "Sam", "Home");
    const request = (url: string, token: string) => app.inject({
      method: url === "/session" ? "GET" : "POST", url,
      headers: { authorization: `Bearer ${token}`, "x-groceries-household-id": "foreign", "x-groceries-member-id": "outsider" },
    });
    const preview = (code: string) => request("/session/invitation", code);
    const accept = (claim: string) => request("/session/join", claim);
    await assert.rejects(issueInvitation(db, { ...access, memberId: "unknown" }, 24));
    const old = await issueInvitation(db, access, 1);
    const { code } = await issueInvitation(db, access, 24);
    assert.equal((await preview(old.code)).statusCode, 401);
    assert.equal((await request("/session", code)).statusCode, 401);
    const first = await preview(code);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.headers["cache-control"], "no-store");
    const second = await preview(code);
    const { token, householdName, memberName } = second.json();
    assert.equal(householdName, "Home");
    assert.equal(memberName, "Sam");
    assert.equal((await accept(first.json().token)).statusCode, 401);
    assert.equal((await request("/session", token)).statusCode, 401);
    const saved = await db.query("SELECT * FROM household_invitations");
    assert.ok(!JSON.stringify(saved.rows).includes(token) && !JSON.stringify(saved.rows).includes(code));
    const results = await Promise.all([accept(token), accept(token)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 401]);
    assert.equal((await preview(code)).statusCode, 401);
    const session = (await request("/session", token)).json();
    assert.deepEqual({ householdId: session.householdId, memberId: session.memberId }, access);
    assert.ok(Math.abs(Date.parse(session.expiresAt) - Date.now() - 86400000) < 60000);
    assert.equal((await db.query("SELECT 1 FROM household_sessions")).rows.length, 1);
    const withdrawn = await issueInvitation(db, access, 1);
    const cancelled = (await preview(withdrawn.code)).json().token;
    assert.equal(await cancelInvitation(db, access), true);
    assert.equal(await cancelInvitation(db, access), false);
    assert.equal((await accept(cancelled)).statusCode, 401);
    assert.equal((await request("/session", token)).statusCode, 200);
    const lost = await issueInvitation(db, access, 1);
    const prepared = (await preview(lost.code)).json().token;
    assert.equal(await revokeMemberSessions(db, access), 1);
    assert.equal((await accept(prepared)).statusCode, 401);
    assert.equal((await request("/session", token)).statusCode, 401);
    const expired = await issueInvitation(db, access, 1);
    const stale = (await preview(expired.code)).json().token;
    await db.exec("UPDATE household_invitations SET expires_at=now() - interval '1 minute'");
    assert.equal((await preview(expired.code)).statusCode, 401);
    assert.equal((await accept(stale)).statusCode, 401);
  });
}
