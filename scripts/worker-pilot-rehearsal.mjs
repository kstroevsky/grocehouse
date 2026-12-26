// Exercise Wrangler's actual bundle. No cloud account, configured DB or live media.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../apps/api/src/db/client.ts";
import { runMigrations } from "../apps/api/src/db/migrationRunner.ts";
import { issueHouseholdSession, revokeHouseholdSession } from "../apps/api/src/household/sessionAccess.ts";
import { nativeReceiptBytes, nativeReceiptSubmission } from "../apps/api/src/testing/nativeReceiptFixture.ts";

const api = fileURLToPath(new URL("../apps/api/", import.meta.url));
const requireApi = createRequire(join(api, "package.json"));
const { Miniflare, convertV4MiniflareOptions } = createRequire(requireApi.resolve("wrangler/package.json"))("miniflare");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const root = await mkdtemp(join(tmpdir(), "grocehouse-pilot-"));
const password = randomUUID();
let container, db, runtime;
try {
  execFileSync("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--outdir", root], {
    cwd: api, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "inherit",
  });
  const config = JSON.parse(await readFile(join(api, "wrangler.jsonc"), "utf8"));
  const script = await readFile(join(root, "workerEntry.js"), "utf8");
  container = docker("run", "--rm", "-d", "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=" + password, "postgres:18-alpine");
  const endpoint = docker("port", container, "5432/tcp");
  assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
  const port = endpoint.split(":").at(-1);
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  for (let i = 0; i < 60; i++) {
    try {
      docker("exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
      break;
    } catch (error) {
      if (i === 59) throw error;
      await sleep(250);
    }
  }
  db = await openDatabase(url);
  await runMigrations(db);
  await db.exec(`INSERT INTO households(id,display_name) VALUES('other','Other');
    INSERT INTO members(id,display_name) VALUES('second','Second'),('outside','Outside');
    INSERT INTO household_memberships(household_id,member_id) VALUES('household:legacy','second'),('other','outside')`);
  async function session(memberId, householdId = "household:legacy") {
    return (await issueHouseholdSession(db, { householdId, memberId }, new Date(Date.now() + 300000))).token;
  }
  const first = await session("member:legacy");
  const second = await session("second");
  const outside = await session("outside", "other");
  const start = () => new Miniflare(convertV4MiniflareOptions({
    modules: true, script, compatibilityFlags: config.compatibility_flags,
    // Same ceiling as the R2 rehearsal with the pinned workerd binary.
    compatibilityDate: "2026-11-17",
    hyperdrives: { HYPERDRIVE: url },
    r2Buckets: Object.fromEntries(config.r2_buckets.map(b => [b.binding, b.bucket_name])),
    resourcePersistencePath: join(root, "storage"),
  }));
  runtime = start();
  async function send(path, { token = first, body, method = body ? "POST" : "GET", status = 200 } = {}) {
    const headers = token ? { authorization: "Bearer " + token } : {};
    if (body && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body);
    }
    if (body instanceof FormData) {
      // Node FormData and the emulator use different implementations. Send the actual multipart bytes.
      const encoded = new Response(body);
      headers["content-type"] = encoded.headers.get("content-type");
      body = new Uint8Array(await encoded.arrayBuffer());
    }
    const response = await runtime.dispatchFetch("https://localhost" + path, { method, headers, body });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text.slice(0, 250)}`);
    return JSON.parse(text);
  }
  assert.equal((await send("/ready", { token: null })).status, "ready");
  await send("/pantry", { token: null, status: 401 });
  const identities = await Promise.all([first, outside, second].map(token => send("/session", { token })));
  assert.deepEqual(identities.map(item => item.memberId), ["member:legacy", "outside", "second"]);

  async function upload() {
    const body = new FormData();
    body.append("metadata", JSON.stringify(nativeReceiptSubmission()));
    body.append("file", new Blob([nativeReceiptBytes], { type: "image/png" }), "receipt.png");
    return (await send("/receipt-drafts/from-observations", { body })).draft;
  }
  const draft = await upload();
  await runtime.dispose();
  runtime = start();
  assert.equal((await upload()).id, draft.id);
  const path = "/receipt-drafts/" + encodeURIComponent(draft.id);
  const confirm = (review, operationId, status) => send(path + "/confirm", {
    token: second, status, body: { operationId, reviewRevision: review.reviewRevision, productMatchRevision: review.productMatchRevision },
  });
  await confirm(draft, "before-review", 409);
  assert.deepEqual((await send("/pantry")).pantry, []);
  await send(path + "/lines/" + encodeURIComponent(draft.lines[0].id), {
    method: "PATCH", body: { paidMinor: 100, operationId: "review-price", reviewRevision: draft.reviewRevision },
  });
  const reviewed = await upload();
  const purchase = await confirm(reviewed, "accept-purchase", 200);
  assert.deepEqual(await confirm(reviewed, "accept-purchase", 200), purchase);
  const [ours, theirs] = await Promise.all([send("/pantry"), send("/pantry", { token: outside })]);
  assert.equal(ours.pantry.length, 1);
  assert.deepEqual(theirs.pantry, []);
  console.log("PASS authenticated upload, restart, review, retry and isolation");

  const [lot] = ours.pantry;
  const recipe = "/recipes/pilot/versions/1";
  await send(recipe, { method: "PUT", body: {
    name: "Pilot portion", servings: 1, ingredients: [{
      kind: "product", productId: lot.productId, id: "milk", quantity: { value: lot.remaining, unit: lot.unit },
    }],
  } });
  await send(recipe, { token: outside, status: 404 });
  async function review() {
    const { preview } = await send(recipe + "/preview", { body: { servings: 1 } });
    const [candidate] = preview.availability.demands[0].candidateLots;
    assert.equal(candidate.lotId, lot.lotId);
    assert.ok(candidate.evidence);
    return candidate.evidence;
  }
  const cook = (operationId, expectedEvidence, status = 200) => send(recipe + "/cook", { status, body: {
    operationId, servings: 1, output: { quantity: 1, unit: "piece" },
    inputs: [{ ingredientPath: ["milk"], lotId: lot.lotId, expectedRemaining: lot.remaining,
      quantity: lot.remaining, unit: lot.unit, expectedEvidence }],
  } });
  const original = await review();
  await send("/lots/" + encodeURIComponent(lot.lotId) + "/printed-label", { token: second, body: {
    operationId: "review-label", review: { labelType: "use_by", date: "2099-01-01", expected: null },
  } });
  await cook("obsolete-cook", original, 409);
  const updated = await review();
  assert.notEqual(updated, original);
  const [cooked, duplicate] = await Promise.all([cook("reviewed-cook", updated), cook("reviewed-cook", updated)]);
  assert.deepEqual(cooked.result, duplicate.result);
  const remaining = await send("/pantry", { token: second });
  assert.equal(remaining.pantry.length, 1);
  assert.equal(remaining.pantry[0].lotId, cooked.result.outputLotId);
  assert.equal(remaining.pantry[0].remaining, 1);
  console.log("PASS stale lot rejection and concurrent cooking replay");

  const { transfer } = await send("/household/transfer/exports", { body: { pendingOperations: [] } });
  await runtime.dispose();
  runtime = start();
  const base = "/household/transfer/exports/" + transfer.sessionId;
  await send(base, { token: outside, status: 404 });
  assert.equal((await send(base)).transfer.sha256, transfer.sha256);
  const chunks = [];
  for (let i = 0; i < transfer.chunkCount; i++) {
    chunks.push(Buffer.from((await send(base + "/chunks/" + i)).chunk.bytesBase64, "base64"));
  }
  // This fixture contains one tiny synthetic image. Verify its actual bytes and the ledger.
  const archive = Buffer.concat(chunks);
  assert.equal(archive.length, transfer.sizeBytes);
  assert.equal(createHash("sha256").update(archive).digest("hex"), transfer.sha256);
  const backup = JSON.parse(archive.toString("utf8"));
  assert.equal(backup.formatVersion, 5);
  assert.equal(backup.media.objects.length, 1);
  assert.deepEqual(Buffer.from(backup.media.objects[0].bytesBase64, "base64"), nativeReceiptBytes);
  assert.equal(backup.tables.purchases.length, 1);
  assert.equal(backup.tables.recipe_preparations.length, 1);
  assert.equal(backup.tables.stock_lot_evidence.length, 1);
  await revokeHouseholdSession(db, second);
  await send("/pantry", { token: second, status: 401 });
  assert.deepEqual(await send("/pantry"), remaining);
  console.log("PASS persistent R2 export, digest, member revocation and surviving access");
} finally {
  try {
    await runtime?.dispose();
  } finally {
    try {
      await db?.close();
    } finally {
      if (container) docker("stop", container);
      await rm(root, { recursive: true, force: true });
    }
  }
}
