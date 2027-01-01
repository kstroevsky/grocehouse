import { pathToFileURL } from "node:url";

// The same checks run against the local bundle and an explicitly chosen pilot.
// Keep secrets, origins, network errors and response bodies out of the report.
export async function checkPilot(origin, tokens = [], request = fetch) {
  let base;
  try {
    base = new URL(origin);
  } catch {
    throw new Error("Set GROCERIES_PILOT_ORIGIN to the HTTPS origin of the pilot API.");
  }
  // Reject ambiguous inputs such as a path that URL normalizes back to "/".
  if (base.protocol !== "https:" || (origin !== base.origin && origin !== base.origin + "/")) {
    throw new Error("Use an HTTPS origin without credentials, path, query or fragment.");
  }
  if (tokens.length && (tokens.length !== 3 || new Set(tokens).size !== 3 ||
    tokens.some(token => typeof token !== "string" || !/^[\w-]{43}$/.test(token)))) {
    throw new Error("Supply three distinct pilot session tokens or omit all three.");
  }
  async function get(path, token, status = 200) {
    let response;
    try {
      response = await request(base.origin + path, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: token ? { authorization: "Bearer " + token } : {},
      });
      if (response.status === status && response.headers.get("cache-control")?.split(",").some(s => s.trim() === "no-store")) {
        return await response.json();
      }
      await response.body?.cancel();
    } catch {
      throw new Error(`GET ${path} failed. Check connectivity, redirects and JSON responses.`);
    }
    throw new Error(`GET ${path} expected HTTP ${status} with no-store. Received HTTP ${response.status}.`);
  }

  for (const [path, status] of [["/health", "ok"], ["/ready", "ready"]]) {
    const body = await get(path);
    if (body?.service !== "groceries-api" || body.database !== "postgres" || body.status !== status) {
      throw new Error(`Unexpected Grocehouse response for ${path}.`);
    }
  }
  await get("/session", undefined, 401);
  await get("/household/members", undefined, 401);
  if (!tokens.length) return "Public checks passed. Authenticated checks were not run.";

  const sessions = [];
  for (const token of tokens) {
    const identity = await get("/session", token);
    if (typeof identity?.householdId !== "string" || !identity.householdId.trim() ||
        typeof identity.memberId !== "string" || !identity.memberId.trim() ||
        typeof identity.expiresAt !== "string" || !(Date.parse(identity.expiresAt) > Date.now())) {
      throw new Error("Expected an active, time-limited pilot session.");
    }
    const { members } = await get("/household/members", token) ?? {};
    const roster = Array.isArray(members) ? members.map(m => m?.memberId) : [];
    if (!roster.includes(identity.memberId) || roster.some(id => typeof id !== "string" || !id.trim()) ||
        new Set(roster).size !== roster.length) {
      throw new Error("Expected a valid roster containing the current member.");
    }
    sessions.push({ householdId: identity.householdId, memberId: identity.memberId, roster: roster.sort() });
  }
  const [first, second, outside] = sessions;
  if (first.householdId !== second.householdId || first.memberId === second.memberId ||
      first.householdId === outside.householdId || JSON.stringify(first.roster) !== JSON.stringify(second.roster) ||
      first.roster.some(id => outside.roster.includes(id))) {
    throw new Error("Expected two members of one pilot household and a separate household with a disjoint roster.");
  }
  return "Public, authenticated and household roster checks passed.";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tokens = ["FIRST", "SECOND", "OUTSIDE"].map(key => process.env[`GROCERIES_PILOT_${key}_TOKEN`]);
  try {
    console.log(await checkPilot(process.env.GROCERIES_PILOT_ORIGIN, tokens.every(t => t === undefined) ? [] : tokens));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
