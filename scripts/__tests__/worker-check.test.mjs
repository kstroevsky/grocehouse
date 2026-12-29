import assert from "node:assert/strict";
import test from "node:test";
import { checkPilot } from "../worker-check.mjs";

const origin = "https://pilot.example";
const tokens = ["a", "b", "c"].map(letter => letter.repeat(43));

function pilot(change = () => {}) {
  const calls = [];
  function request(url, init) {
    const path = new URL(url).pathname;
    const token = init.headers.authorization?.slice(7);
    const member = tokens.indexOf(token);
    const householdId = member === 2 ? "another" : "shared";
    calls.push({ path, token, init });
    const data = { status: 200, cache: "no-store" };
    if (path === "/health" || path === "/ready") {
      data.body = { service: "groceries-api", database: "postgres", status: path === "/health" ? "ok" : "ready" };
    } else if (member === -1) {
      data.status = 401;
      data.body = { message: "Unauthorized" };
    } else if (path === "/session") {
      data.body = { memberId: String(member), householdId, expiresAt: new Date(Date.now() + 60000).toISOString() };
    } else {
      data.body = { members: (member === 2 ? ["2"] : ["0", "1"]).map(memberId => ({ memberId })) };
    }
    change(data, path, member);
    return Response.json(data.body, { status: data.status, headers: { "cache-control": data.cache } });
  }
  return { calls, request };
}

test("pilot checks use only GET and stop after public checks when no sessions were supplied", async () => {
  const { calls, request } = pilot();
  assert.match(await checkPilot(origin, [], request), /not run/);
  assert.deepEqual(calls.map(c => c.path), ["/health", "/ready", "/session", "/household/members"]);
  assert.ok(calls.every(c => !c.token));
  await checkPilot(origin, tokens, request);
  assert.ok(calls.every(({ init }) => init.method === "GET" && init.redirect === "error" && init.signal instanceof AbortSignal));
});

test("rejects unsafe configuration before any network call", async () => {
  const { calls, request } = pilot();
  for (const unsafe of ["http://pilot.example", origin + "/path", origin + "/path/..", origin + "?x=y",
    origin + "#", "https://secret@pilot.example", undefined]) {
    await assert.rejects(checkPilot(unsafe, tokens, request), /HTTPS/);
  }
  await assert.rejects(checkPilot(origin, tokens.slice(1), request), /three distinct/);
  await assert.rejects(checkPilot(origin, tokens.map(() => tokens[0]), request), /three distinct/);
  assert.equal(calls.length, 0);
});

test("rejects cacheable responses, invalid access, stale identity and mixed rosters without printing secrets", async () => {
  for (const change of [
    (data, path) => { if (path === "/ready") data.cache = "public"; },
    (data, path, m) => { if (path === "/household/members" && m < 0) data.status = 200; },
    (data, path, m) => { if (path === "/session" && m === 1) data.body.expiresAt = "2020-01-01"; },
    (data, path, m) => { if (path === "/household/members" && m === 1) data.body.members.shift(); },
    (data, path, m) => { if (path === "/household/members" && m === 2) data.body.members.push({ memberId: "2" }); },
    (data, path, m) => { if (path === "/household/members" && m === 2) data.body.members.push({ memberId: "0" }); },
    (data, path, m) => { if (path === "/session" && m === 0) data.body = { token: tokens[0] }; },
    () => { throw new Error(tokens[0]); },
  ]) {
    await assert.rejects(checkPilot(origin, tokens, pilot(change).request), error => !error.message.includes(tokens[0]));
  }
});
