import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";
import { registerHouseholdMember } from "../memberAdmin.js";
import { householdSessionTokenHash, issueHouseholdSession, resolveHouseholdSession, revokeHouseholdSession } from "../sessionAccess.js";

for (const engine of ["PGlite", "PostgreSQL"]) {
  const databaseUrl = engine === "PostgreSQL" ? process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL : undefined;
  const skip = engine === "PostgreSQL" && !databaseUrl ? "requires GROCERIES_HOUSEHOLD_POSTGRES_URL" : false;
  test(`${engine} signs out only the reviewed sessions of this household member`, { skip }, async t => {
    const { app, db } = await createTestServer({ databaseUrl, resetDatabase: Boolean(databaseUrl) });
    t.after(() => app.close());
    const home = { householdId: "home", memberId: "alex" };
    const peer = { ...home, memberId: "sam" };
    const away = { ...home, householdId: "other" };
    await registerHouseholdMember(db, home, "Alex", "Home");
    await registerHouseholdMember(db, peer, "Sam");
    await db.exec("INSERT INTO households(id,display_name) VALUES('other','Other'); INSERT INTO household_memberships(household_id,member_id) VALUES('other','alex')");
    const issue = async (access = home) => (await issueHouseholdSession(db, access, new Date(Date.now() + 120000))).token;
    const first = await issue(), second = await issue(), third = await issue();
    const expired = await issue(), otherMember = await issue(peer), otherHome = await issue(away);
    await db.query("UPDATE household_sessions SET expires_at=now() - interval '1 minute' WHERE token_hash=$1",
      [householdSessionTokenHash(expired)]);
    const request = (token?: string, tag?: string) => app.inject({
      method: tag === undefined ? "GET" : "DELETE", url: "/session/others",
      headers: {
        "x-groceries-household-id": "home", "x-groceries-member-id": "sam",
        ...(token && { authorization: `Bearer ${token}` }), ...(tag && { "if-match": tag }),
      },
    });
    assert.equal((await request()).statusCode, 401);
    const review = await request(first);
    assert.equal(review.statusCode, 200, review.body);
    assert.equal(review.headers["cache-control"], "no-store");
    assert.equal(review.json().count, 2);
    assert.deepEqual(Object.keys(review.json()).sort(), ["count", "revision"]);
    const tag = String(review.headers.etag);
    assert.equal(tag, `"${review.json().revision}"`);
    for (const token of [first, second, third]) {
      assert.ok(!review.body.includes(token) && !review.body.includes(householdSessionTokenHash(token)));
    }
    assert.equal((await request(undefined, tag)).statusCode, 401);
    assert.equal((await request(expired, tag)).statusCode, 401);
    assert.equal((await request(first, "")).statusCode, 428);
    assert.equal((await request(second, tag)).statusCode, 412);
    await revokeHouseholdSession(db, third);
    const replacement = await issue();
    assert.equal((await request(first, tag)).statusCode, 412);
    assert.ok(await resolveHouseholdSession(db, replacement));
    const updated = String((await request(first)).headers.etag);
    const result = await request(first, updated);
    assert.deepEqual(result.json(), { revoked: 2 });
    assert.equal((await request(first, updated)).statusCode, 412);
    for (const token of [first, otherHome, otherMember]) assert.ok(await resolveHouseholdSession(db, token));
    for (const token of [second, replacement]) assert.equal(await resolveHouseholdSession(db, token), undefined);
    assert.equal((await request(first)).json().count, 0);

    const rival = await issue();
    const a = String((await request(first)).headers.etag);
    const b = String((await request(rival)).headers.etag);
    const results = await Promise.all([request(first, a), request(rival, b)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 401]);
    assert.notEqual(Boolean(await resolveHouseholdSession(db, first)), Boolean(await resolveHouseholdSession(db, rival)));
  });
}
