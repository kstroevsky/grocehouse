// Exercise Wrangler's actual bundle. No cloud account, configured DB or live media.
import assert from "node:assert/strict";
import { checkPilot } from "./worker-check.mjs";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startTransactionPool } from "./worker-transaction-pool.mjs";
import { openDatabase } from "../apps/api/src/db/client.ts";
import { runMigrations } from "../apps/api/src/db/migrationRunner.ts";
import { setHouseholdOwner } from "../apps/api/src/household/memberAdmin.ts";
import { issueInvitation } from "../apps/api/src/household/invitations.ts";
import { issueHouseholdSession, revokeHouseholdSession } from "../apps/api/src/household/sessionAccess.ts";
import { edekaReceipt } from "../packages/testing/src/receipts.ts";
import { jpegUploadBytes, pngUploadBytes } from "../apps/api/src/testing/receiptImageFixtures.ts";
import { receiptMediaSha256, receiptMediaStorageKey } from "../apps/api/src/receipts/receiptMediaIntegrity.ts";
import { nativeReceiptBytes, nativeReceiptSubmission } from "../apps/api/src/testing/nativeReceiptFixture.ts";

const api = fileURLToPath(new URL("../apps/api/", import.meta.url));
const requireApi = createRequire(join(api, "package.json"));
const { Miniflare, convertV4MiniflareOptions } = createRequire(requireApi.resolve("wrangler/package.json"))("miniflare");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const root = await mkdtemp(join(tmpdir(), "grocehouse-pilot-"));
const password = randomUUID();
const pooled = process.argv.includes("--pooled");
let container, db, runtime;
try {
  execFileSync("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--outdir", root], {
    cwd: api, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "inherit",
  });
  const config = JSON.parse(await readFile(join(api, "wrangler.jsonc"), "utf8"));
  const script = await readFile(join(root, "workerEntry.js"), "utf8");
  container = docker("run", "--rm", "-d", "-p", "127.0.0.1::5432",
    ...(pooled ? ["-p", "127.0.0.1::6432"] : []), "-e", "POSTGRES_PASSWORD=" + password, "postgres:18-alpine");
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
  const workerUrl = pooled ? await startTransactionPool(container, db) : url;
  await db.exec(`INSERT INTO households(id,display_name) VALUES('other','Other');
    INSERT INTO members(id,display_name) VALUES('second','Second'),('outside','Outside');
    INSERT INTO household_memberships(household_id,member_id) VALUES('household:legacy','second'),('other','outside')`);
  async function session(memberId, householdId = "household:legacy") {
    return (await issueHouseholdSession(db, { householdId, memberId }, new Date(Date.now() + 300000))).token;
  }
  const first = await session("member:legacy");
  const second = await session("second");
  const outside = await session("outside", "other");
  // Same ceiling as the R2 rehearsal with the pinned workerd binary.
  const compatibilityDate = "2026-11-17";
  const start = (options = {}, observers = []) => new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: config.name, modules: true, script, compatibilityDate, compatibilityFlags: config.compatibility_flags,
      hyperdrives: { HYPERDRIVE: workerUrl },
      r2Buckets: Object.fromEntries(config.r2_buckets.map(b => [b.binding, b.bucket_name])),
      ...options,
    }, ...observers],
    resourcePersistencePath: join(root, "storage"),
  }));
  async function send(path, { token = first, body, method = body ? "POST" : "GET", status = 200, originalSha256 } = {}) {
    const headers = token ? { authorization: "Bearer " + token } : {};
    if (originalSha256) headers["x-receipt-original-sha256"] = originalSha256;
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
  // Exercise connection establishment, which fails before the query in /ready.
  runtime = start({ hyperdrives: { HYPERDRIVE: url.replace(/\/postgres$/, "/missing_pilot_database") } });
  const unavailable = { status: "unavailable", service: "groceries-api", database: "postgres" };
  assert.deepEqual(await send("/ready", { token: null, status: 503 }), unavailable);
  assert.equal((await send("/health", { token: null })).status, "ok");
  assert.deepEqual(await send("/pantry", { status: 503 }), unavailable);
  for (const [path, status] of [["/health", 200], ["/ready", 503]]) {
    const response = await runtime.dispatchFetch("https://localhost" + path, { method: "HEAD" });
    assert.equal(response.status, status);
    assert.equal(await response.text(), "");
  }
  await runtime.dispose();
  runtime = start();
  if (pooled) {
    // A successful probe alone cannot tell whether the Worker bypassed the pool.
    await db.exec("REVOKE SELECT ON schema_migrations FROM pilot_runtime");
    assert.deepEqual(await send("/ready", { token: null, status: 503 }), unavailable);
    await db.exec("GRANT SELECT ON schema_migrations TO pilot_runtime");
    assert.equal((await send("/ready", { token: null })).status, "ready");
    console.log("PASS Worker uses the restricted pool login");
  }
  const migration = (await db.query("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1")).rows[0].name;
  await db.query("UPDATE schema_migrations SET name='pilot-omitted' WHERE name=$1", [migration]);
  assert.deepEqual(await send("/ready", { token: null, status: 503 }), unavailable);
  await db.query("UPDATE schema_migrations SET name=$1 WHERE name='pilot-omitted'", [migration]);
  assert.equal((await send("/ready", { token: null })).status, "ready");
  console.log("PASS liveness during connection failure, private 503 and migration readiness recovery");
  await send("/pantry", { token: null, status: 401 });
  console.log(await checkPilot("https://localhost", [first, second, outside],
    (input, init) => runtime.dispatchFetch(input, init)));
  const identities = await Promise.all([first, outside, second].map(token => send("/session", { token })));
  assert.deepEqual(identities.map(item => item.memberId), ["member:legacy", "outside", "second"]);

  const spare = await session("second");
  const sessions = await send("/session/others", { token: second });
  assert.equal(sessions.count, 1);
  const endOthers = await runtime.dispatchFetch("https://localhost/session/others", {
    method: "DELETE", headers: { authorization: "Bearer " + second, "if-match": `"${sessions.revision}"` },
  });
  assert.equal(endOthers.status, 200);
  assert.deepEqual(await endOthers.json(), { revoked: 1 });
  await send("/pantry", { token: spare, status: 401 });
  assert.equal((await send("/session/others", { token: second })).count, 0);
  console.log("PASS reviewed sign-out keeps the calling session active");

  const invitation = await issueInvitation(db, { householdId: "household:legacy", memberId: "second" }, 1);
  const invitePreview = await send("/session/invitation", { token: invitation.code, method: "POST" });
  assert.equal(invitePreview.memberName, "Second");
  await send("/pantry", { token: invitePreview.token, status: 401 });
  const joinRequest = { token: invitePreview.token, method: "POST" };
  await send("/session/join", joinRequest);
  await send("/session/join", { ...joinRequest, status: 401 });
  assert.equal((await send("/session", { token: invitePreview.token })).memberId, "second");
  await send("/session", { token: invitePreview.token, method: "DELETE" });
  await send("/session", { token: invitePreview.token, status: 401 });
  console.log("PASS invitation preview, activation, single use and independent logout");

  const interrupted = await issueInvitation(db, { householdId: "household:legacy", memberId: "second" }, 1);
  const previewInterrupted = () => send("/session/invitation", { token: interrupted.code, method: "POST" });
  const abandoned = await previewInterrupted();
  await send("/session/join", { token: abandoned.token, method: "DELETE" });
  await send("/session/join", { token: abandoned.token, method: "POST", status: 401 });
  const accepted = await previewInterrupted();
  await send("/session/join", { token: accepted.token, method: "POST" });
  const cancelJoin = () => send("/session/join", { token: accepted.token, method: "DELETE" });
  assert.deepEqual(await cancelJoin(), { cancelled: true });
  assert.deepEqual(await cancelJoin(), { cancelled: true });
  await send("/session", { token: accepted.token, status: 401 });
  assert.equal((await send("/session", { token: second })).memberId, "second");
  console.log("PASS interrupted join cancellation before and after acceptance preserves other sessions");

  await setHouseholdOwner(db, { householdId: "household:legacy", memberId: "member:legacy" });
  const invitePath = "/household/invitations";
  const guest = { displayName: "Guest" };
  await send(invitePath, { token: second, body: guest, status: 403 });
  const withdrawn = await send(invitePath, { body: guest });
  await send(invitePath + "/" + withdrawn.id, { method: "DELETE" });
  await send("/session/invitation", { token: withdrawn.code, method: "POST", status: 401 });
  const issued = await send(invitePath, { body: guest });
  const claim = await send("/session/invitation", { token: issued.code, method: "POST" });
  await send("/session/join", { token: claim.token, method: "POST" });
  const roster = await send("/household/members", { token: claim.token });
  assert.equal(roster.members.filter(m => m.memberId === issued.id && !m.owner).length, 1);
  assert.ok(roster.members.every(m => !m.canInvite));
  assert.equal((await send("/session", { token: claim.token })).memberId, issued.id);
  await send("/household/members/" + encodeURIComponent(issued.id), { token: second, method: "DELETE", status: 403 });
  await send("/household/members/" + encodeURIComponent(issued.id), { method: "DELETE" });
  await send("/session", { token: claim.token, status: 401 });
  assert.ok((await send("/household/members")).members.every(m => m.memberId !== issued.id));
  console.log("PASS owner-only invitation, cancellation, enrollment and removal");

  async function upload() {
    const body = new FormData();
    body.append("metadata", JSON.stringify(nativeReceiptSubmission()));
    body.append("file", new Blob([nativeReceiptBytes], { type: "image/png" }), "receipt.png");
    return (await send("/receipt-drafts/from-observations", { body })).draft;
  }
  const draft = await upload();
  // Match Android's Keep both multipart order. These bytes test retention, not image decoding.
  const heic = Buffer.from("000000146674797068656963000000006d696631000000096d64617401", "hex");
  const jpeg = jpegUploadBytes("processing-copy");
  const paired = nativeReceiptSubmission({
    intakeId: "paired-intake", attemptId: "paired-attempt", imageContentType: "image/jpeg",
    imageSha256: receiptMediaSha256(jpeg), imageSizeBytes: jpeg.length,
  });
  async function uploadPair(bytes, status = 200, submission = paired) {
    const body = new FormData();
    body.append("metadata", JSON.stringify(submission));
    body.append("original", new Blob([bytes], { type: "image/heic" }), "original.heic");
    body.append("file", new Blob([jpeg], { type: "image/jpeg" }), "receipt.jpg");
    return send("/receipt-drafts/from-observations", { body, status, originalSha256: receiptMediaSha256(bytes) });
  }
  const pair = await uploadPair(heic);
  await runtime.dispose();
  runtime = start();
  assert.equal((await uploadPair(heic)).draft.id, pair.draft.id);
  await uploadPair(Buffer.concat([heic, Buffer.from("changed")]), 409);
  const intakePath = "/receipt-intakes/" + paired.intakeId;
  await send(intakePath, { token: outside, status: 404 });
  const { intake } = await send(intakePath, { token: second });
  assert.equal(intake.originalSha256, receiptMediaSha256(heic));
  assert.equal(intake.source.sha256, paired.imageSha256);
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

  await db.exec(`INSERT INTO stocktake_sessions(id,household_id,client_session_id,location_scope,state,created_by_member_id)
    VALUES('review','household:legacy','review-session','pantry','open','member:legacy');
    INSERT INTO stocktake_photo_proposals(session_id,proposal_id,overlap_group_id)
    SELECT 'review','proposal-' || n,'group-' || (n / 2) FROM generate_series(0,8191) n`);
  const image = new FormData();
  image.append("file", new Blob([nativeReceiptBytes], { type: "image/png" }), "stocktake.png");
  await send("/stocktakes/review-session/observations?observationId=photo-001&viewType=overview", { body: image });
  const found = n => ({ clientItemId: "reviewed-" + n, sourceProposalId: "proposal-" + n,
    displayName: "Beans", countedQuantity: 2, unit: "piece", evidenceObservationIds: ["photo-001"] });
  await send("/stocktakes/review-session/found-items", { body: found(0) });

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
  // Verify the exact archived bytes for the shared PNG and both parts of the paired receipt.
  const archive = Buffer.concat(chunks);
  assert.equal(archive.length, transfer.sizeBytes);
  assert.equal(createHash("sha256").update(archive).digest("hex"), transfer.sha256);
  const backup = JSON.parse(archive.toString("utf8"));
  assert.equal(backup.formatVersion, 7);
  assert.deepEqual(backup.departedMemberIds, [issued.id]);
  const expectedMedia = [nativeReceiptBytes, heic, jpeg];
  assert.equal(backup.media.objects.length, expectedMedia.length);
  for (const bytes of expectedMedia) {
    const object = backup.media.objects.find(o => o.sha256 === receiptMediaSha256(bytes));
    assert.ok(object);
    assert.deepEqual(Buffer.from(object.bytesBase64, "base64"), bytes);
  }
  assert.equal(backup.tables.purchases.length, 1);
  assert.equal(backup.tables.recipe_preparations.length, 1);
  assert.equal(backup.tables.stock_lot_evidence.length, 1);
  assert.equal(backup.recordCounts.stocktake_photo_proposals, 8192);
  assert.equal(backup.tables.stocktake_found_items[0].overlap_group_id, "group-0");
  // Remove the synthetic review and both paired objects so import must restore them.
  const mediaKey = bytes => receiptMediaStorageKey(receiptMediaSha256(bytes));
  const beforeImport = await runtime.getR2Bucket("RECEIPT_MEDIA");
  const pairedKeys = [heic, jpeg].map(mediaKey);
  await beforeImport.delete(pairedKeys);
  for (const key of pairedKeys) assert.equal(await beforeImport.head(key), null);
  await db.exec("DELETE FROM stocktake_found_items WHERE session_id='review'; DELETE FROM stocktake_photo_proposals WHERE session_id='review'");
  const staged = await send("/household/transfer/imports", { body: { sizeBytes: archive.length, sha256: transfer.sha256 } });
  const importPath = "/household/transfer/imports/" + staged.transfer.sessionId;
  assert.ok(chunks.length > 1);
  for (const [index, chunk] of chunks.entries()) {
    if (index === 1) {
      await runtime.dispose();
      runtime = start();
      assert.deepEqual((await send(importPath)).transfer.receivedChunkIndexes, [0]);
    }
    await send(importPath + "/chunks/" + index, { method: "PUT", body: { bytesBase64: chunk.toString("base64") } });
  }
  const reviewImport = await send(importPath + "/finalize", { method: "POST" });
  assert.equal(reviewImport.result.insertedRecords, 8193);
  const media = await runtime.getR2Bucket("RECEIPT_MEDIA");
  for (const bytes of [heic, jpeg]) {
    const restored = await media.get(mediaKey(bytes));
    assert.ok(restored);
    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  }
  console.log("PASS paired HEIC and JPEG retry, conflict, household isolation and R2 restore");
  assert.equal((await send(importPath + "/finalize", { method: "POST" })).result.insertedRecords, 0);
  await send("/stocktakes/review-session/found-items", { body: found(1), status: 409 });
  console.log("PASS stocktake review restore and duplicate protection", archive.length, "archive bytes");

  const unresolved = {
    ...paired, intakeId: "manual-pair", attemptId: "manual-pair-attempt",
    lines: [...paired.lines, { id: "missing", text: "Unknown", bounds: null, confidence: null, elements: [] }],
    issues: [{ lineId: "missing", reason: "missing-bounds" }],
  };
  await uploadPair(heic, 422, unresolved);
  const manualPath = "/receipt-intakes/" + unresolved.intakeId;
  assert.equal((await send(manualPath)).intake.state, "failed");
  const manualBody = {
    operationId: "recover-paired-receipt", storeName: "Market",
    purchasedAt: unresolved.purchasedAt, printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" }, paidMinor: 199 }],
  };
  const recover = (token, status = 200) => send(manualPath + "/manual-recovery", { token, status, body: manualBody });
  await recover(outside, 404);
  await media.put(mediaKey(jpeg), Buffer.alloc(jpeg.length));
  await recover(first, 503);
  assert.equal((await send(manualPath)).intake.state, "failed");
  await media.put(mediaKey(jpeg), jpeg);
  const [saved, repeated] = await Promise.all([recover(first), recover(second)]);
  assert.deepEqual(repeated, saved);
  assert.equal(saved.draft.parser.provider, "manual-entry");
  const completed = (await send(manualPath)).intake;
  assert.equal(completed.draftId, saved.draft.id);
  assert.equal(completed.originalSha256, receiptMediaSha256(heic));
  assert.deepEqual(await send("/pantry"), remaining);
  console.log("PASS manual recovery rejects corrupt media and concurrent retries share one review");

  await revokeHouseholdSession(db, second);
  await send("/pantry", { token: second, status: 401 });
  assert.deepEqual(await send("/pantry"), remaining);
  console.log("PASS persistent R2 export, digest, member revocation and surviving access");

  await runtime.dispose();
  const producer = config.queues.producers.find(item => item.binding === "RECEIPT_EXTRACTION_QUEUE");
  assert.ok(producer, "Missing receipt producer");
  const primary = config.queues.consumers.find(item => item.queue === producer.queue);
  assert.ok(primary?.dead_letter_queue, "Missing first dead-letter queue");
  const recovery = config.queues.consumers.find(item => item.queue === primary.dead_letter_queue);
  assert.ok(recovery?.dead_letter_queue, "Missing terminal quarantine queue");
  assert.ok(!config.queues.consumers.some(item => item.queue === recovery.dead_letter_queue),
    "Terminal quarantine must have no deployed consumer");
  const quarantine = [];
  const calls = new Map();
  let restored = false;
  const inferenceUrl = "https://inference.invalid/extract";
  runtime = start({
    bindings: {
      RECEIPT_INFERENCE_ENDPOINT: inferenceUrl,
      RECEIPT_INFERENCE_PROVIDER: "local-qa",
      RECEIPT_INFERENCE_PARSER_VERSION: "local-qa-v1",
    },
    queueProducers: { [producer.binding]: producer.queue },
    queueConsumers: Object.fromEntries([primary, recovery].map(consumer => [consumer.queue, {
      maxBatchSize: consumer.max_batch_size,
      maxBatchTimeout: consumer.max_batch_timeout,
      maxRetries: consumer.max_retries,
      deadLetterQueue: consumer.dead_letter_queue,
      retryDelay: 0, // Exercise the configured attempt counts without production delays.
    }])),
    outboundService: async request => {
      assert.equal(request.url, inferenceUrl);
      const bytes = Buffer.from(await request.arrayBuffer());
      const id = bytes.equals(pngUploadBytes("queue-recovery")) ? "queue-recovery" : "queue-quarantine";
      assert.deepEqual(bytes, pngUploadBytes(id));
      const count = (calls.get(id) ?? 0) + 1;
      calls.set(id, count);
      if (!restored && (id === "queue-quarantine" || count <= primary.max_retries + 1)) {
        return new Response("Temporary failure", { status: 503 });
      }
      return Response.json({
        ...edekaReceipt, id: request.headers.get("x-grocehouse-receipt-draft-id"),
        parser: { provider: "local-qa", version: "local-qa-v1" },
      });
    },
  }, [{
    // This observer exists only in Miniflare. The real terminal queue must have no consumer.
    name: "observe-quarantine", modules: true, compatibilityDate,
    queueConsumers: { [recovery.dead_letter_queue]: { maxBatchSize: 1 } },
    script: `export default { async queue(batch) {
      await fetch("https://observer.invalid", { method: "POST", body: JSON.stringify(batch.messages[0].body) });
    } };`,
    outboundService: async request => {
      quarantine.push(await request.json());
      return new Response(null);
    },
  }]);

  async function uploadImage(id, status = 202) {
    const body = new FormData();
    body.append("file", new Blob([pngUploadBytes(id)], { type: "image/png" }), "receipt.png");
    return send("/receipt-drafts/from-image?intakeId=" + id, { body, status });
  }
  async function checkIntake(id, state, attempts) {
    for (let i = 0; i < 100; i++) {
      const { rows: [row] } = await db.query(
        // An intake reserves its draft ID before any extraction. Check the actual draft.
        `SELECT i.state, i.attempt_count, d.id AS draft_id FROM receipt_intakes i
           LEFT JOIN receipt_drafts d ON d.household_id=i.household_id AND d.id=i.draft_id
          WHERE i.household_id=$1 AND i.client_intake_id=$2`,
        ["household:legacy", id],
      );
      assert.ok(row, `Missing intake ${id}`);
      if (row.state === state && Number(row.attempt_count) === attempts &&
          (state !== "failed" || quarantine.length > 0)) {
        assert.equal(calls.get(id), attempts);
        assert.equal(Boolean(row.draft_id), state === "completed");
        const { intake } = await send("/receipt-intakes/" + id);
        assert.equal(intake.state, state);
        assert.equal(intake.attempts, attempts);
        assert.equal(intake.draftId, row.draft_id ?? undefined);
        return intake.draftId;
      }
      await sleep(100);
    }
    assert.fail(`${id} did not reach ${state} after ${attempts} attempts. Observed ${calls.get(id)} calls.`);
  }
  await uploadImage("queue-recovery");
  await checkIntake("queue-recovery", "completed", primary.max_retries + 2);
  assert.equal(quarantine.length, 0);
  console.log(`PASS automatic recovery on attempt ${primary.max_retries + 2}`);

  const exhausted = primary.max_retries + recovery.max_retries + 2;
  await uploadImage("queue-quarantine");
  await checkIntake("queue-quarantine", "failed", exhausted);
  assert.deepEqual(quarantine, [{ householdId: "household:legacy", memberId: "member:legacy", intakeId: "queue-quarantine" }]);
  restored = true;
  const queue = await runtime.getQueueProducer(producer.binding, config.name);
  await queue.send(quarantine[0]);
  const recoveredId = await checkIntake("queue-quarantine", "completed", exhausted + 1);
  assert.equal((await uploadImage("queue-quarantine", 200)).draft.id, recoveredId);
  assert.equal(calls.get("queue-quarantine"), exhausted + 1);
  await send("/receipt-intakes/queue-quarantine", { token: outside, status: 404 });
  assert.deepEqual(await send("/pantry"), remaining);
  console.log(`PASS quarantine after ${exhausted} failures, replay and duplicate upload without new stock`);

  if (process.argv.includes("--capacity")) {
    const { rehearseTransferCapacity } = await import("./transfer-capacity.mjs");
    await runtime.dispose();
    runtime = start();
    const { token } = await issueHouseholdSession(db, { householdId: "other", memberId: "outside" },
      new Date(Date.now() + 30 * 60_000));
    await rehearseTransferCapacity(db, runtime, (path, options) => send(path, { ...options, token }));
  }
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
