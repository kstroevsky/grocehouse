import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";
import { cancelInvitation, issueInvitation } from "../invitations.js";
import { issueHouseholdSession } from "../sessionAccess.js";
import { registerHouseholdMember, revokeMemberSessions, setHouseholdOwner } from "../memberAdmin.js";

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
    const abandon = (claim: string) => app.inject({
      method: "DELETE", url: "/session/join", headers: { authorization: `Bearer ${claim}` },
    });
    const retry = await issueInvitation(db, access, 1);
    assert.equal((await abandon(retry.code)).statusCode, 401);
    const pending = (await preview(retry.code)).json().token;
    assert.equal((await abandon(pending)).statusCode, 200);
    assert.equal((await accept(pending)).statusCode, 401);
    const replacement = (await preview(retry.code)).json().token;
    assert.equal((await abandon(pending)).statusCode, 200);
    assert.equal((await accept(replacement)).statusCode, 200);
    assert.equal((await abandon(replacement)).statusCode, 200);
    assert.equal((await request("/session", replacement)).statusCode, 401);
    const racingCode = await issueInvitation(db, access, 1);
    const racing = (await preview(racingCode.code)).json().token;
    const [joining, cancelling] = await Promise.all([accept(racing), abandon(racing)]);
    assert.ok([200, 401].includes(joining.statusCode));
    assert.deepEqual(cancelling.json(), { cancelled: true });
    assert.equal((await accept(racing)).statusCode, 401);
    assert.equal((await request("/session", racing)).statusCode, 401);
    assert.equal((await request("/session", token)).statusCode, 200);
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

test("owner invitations create one fresh identity on acceptance and cannot delegate ownership", async t => {
  const databaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;
  const { app, db } = await createTestServer({ databaseUrl, resetDatabase: Boolean(databaseUrl) });
  t.after(() => app.close());
  const owner = { householdId: "home", memberId: "alex" };
  const peer = { householdId: "home", memberId: "sam" };
  const foreign = { householdId: "away", memberId: "pat" };
  await registerHouseholdMember(db, owner, "Alex", "Home");
  await registerHouseholdMember(db, peer, "Sam");
  await registerHouseholdMember(db, foreign, "Pat", "Away");
  const login = async (access: typeof owner) => ({
    authorization: "Bearer " + (await issueHouseholdSession(db, access, new Date(Date.now() + 300000))).token,
  });
  const a = await login(owner);
  const b = await login(peer);
  const c = await login(foreign);
  const url = "/household/invitations";
  const invite = (headers: Record<string, string>, displayName = "Jo") =>
    app.inject({ method: "POST", url, headers, payload: { displayName } });
  const cancel = (headers: typeof a, id: string) => app.inject({ method: "DELETE", url: url + "/" + id, headers });
  const roster = async (headers: typeof a) =>
    (await app.inject({ method: "GET", url: "/household/members", headers })).json().members;
  const preview = (code: string) => app.inject({ method: "POST", url: "/session/invitation", headers: { authorization: "Bearer " + code } });
  const accept = (token: string) => app.inject({ method: "POST", url: "/session/join", headers: { authorization: "Bearer " + token } });
  assert.equal((await invite({ "x-groceries-household-id": "home", "x-groceries-member-id": "alex" })).statusCode, 401);
  assert.equal((await invite(b)).statusCode, 403);
  assert.equal((await invite(a, " sam ")).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url, headers: a, payload: { displayName: "Jo", memberId: "alex" } })).statusCode, 400);
  const responses = await Promise.all([invite(a), invite(a)]);
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 409]);
  const pending = responses.find(r => r.statusCode === 200)!.json();
  assert.equal((await roster(a)).length, 2);
  assert.equal((await roster(a))[0].pendingInvitation.id, pending.id);
  assert.ok(!JSON.stringify(await roster(a)).includes(pending.code));
  assert.ok(!JSON.stringify(await roster(b)).includes(pending.id));
  assert.equal((await cancel(b, pending.id)).statusCode, 404);
  assert.equal((await cancel(c, pending.id)).statusCode, 404);
  assert.equal((await cancel(a, pending.id)).statusCode, 200);
  assert.equal((await preview(pending.code)).statusCode, 401);
  const next = (await invite(a)).json();
  assert.equal((await cancel(a, pending.id)).statusCode, 404);
  const claim = (await preview(next.code)).json();
  assert.equal(claim.memberName, "Jo");
  assert.deepEqual((await Promise.all([accept(claim.token), accept(claim.token)])).map(r => r.statusCode).sort(), [200, 401]);
  const joined = { authorization: "Bearer " + claim.token };
  assert.equal((await roster(joined)).length, 3);
  assert.equal((await invite(joined, "Another")).statusCode, 403);
  assert.equal((await cancel(a, next.id)).statusCode, 404);
  const stale = (await invite(a, "Kim")).json();
  await assert.rejects(setHouseholdOwner(db, { ...owner, memberId: foreign.memberId }));
  const prior = (await preview(stale.code)).json();
  await setHouseholdOwner(db, peer);
  assert.equal((await accept(prior.token)).statusCode, 401);
  assert.equal((await invite(a, "Lee")).statusCode, 403);
  assert.equal((await invite(b, "Lee")).statusCode, 200);
});
