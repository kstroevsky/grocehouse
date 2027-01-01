import assert from "node:assert/strict";
import test from "node:test";
import multipart from "@fastify/multipart";
import type { ReceiptDraft } from "@groceries/domain";
import Fastify from "fastify";
import type { AccessContext } from "../../../household/accessContext.js";
import type { ReceiptIntakeStatus } from "../../../receipts/receiptExtraction.js";
import { jpegUploadBytes, pngUploadBytes } from "../../../testing/receiptImageFixtures.js";
import {
  registerManualReceiptDraftRoute,
  registerReceiptIntakeRoutes,
  type ReceiptIntakeRoutesService,
} from "../receiptIntakeRoutes.js";

const access: AccessContext = {
  householdId: "household:route-test",
  memberId: "member:route-test",
};

const draft: ReceiptDraft = {
  id: "draft:route-test",
  storeName: "Route Test",
  purchasedAt: "2026-11-23T00:00:00.000Z",
  currency: "EUR",
  printedTotal: { minor: 100, currency: "EUR" },
  parser: { provider: "route-test", version: "1" },
  lines: [],
};

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function intakeStatus(state: ReceiptIntakeStatus["state"]): ReceiptIntakeStatus {
  return {
    intakeId: "route-intake-001",
    state,
    attempts: state === "completed" ? 1 : 0,
    ...(state === "completed" ? { draftId: draft.id, completedAt: "2026-11-23T00:00:01.000Z" } : {}),
    source: {
      originalName: "receipt.bin",
      sha256: "a".repeat(64),
      contentType: "image/png",
      sizeBytes: pngUploadBytes("receipt bytes").length,
    },
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:01.000Z",
  };
}

function multipartPayload(bytes: Buffer, contentType: string) {
  const boundary = "----groceries-receipt-route-test";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="receipt.bin"\r\nContent-Type: ${contentType}\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

test("receipt intake routes preserve upload validation and extraction orchestration", async () => {
  const calls: string[] = [];
  const receiptExtraction: ReceiptIntakeRoutesService = {
    async acceptImageIntake(receivedAccess, input) {
      assert.deepEqual(receivedAccess, access);
      assert.equal(input.intakeId, "route-intake-001");
      assert.equal(input.originalName, "receipt.bin");
      assert.equal(input.contentType, "image/png");
      assert.deepEqual(input.buffer, pngUploadBytes("receipt bytes"));
      calls.push("accept");
    },
    async readIntake(householdId, intakeId) {
      assert.equal(householdId, access.householdId);
      assert.equal(intakeId, "route-intake-001");
      calls.push("read");
      return intakeStatus("completed");
    },
    async ensureIntake(householdId, intakeId) {
      assert.equal(householdId, access.householdId);
      assert.equal(intakeId, "route-intake-001");
      calls.push("ensure");
    },
    async extractAcceptedReceipt(receivedAccess, intakeId) {
      assert.deepEqual(receivedAccess, access);
      assert.equal(intakeId, "route-intake-001");
      calls.push("extract");
      return draft;
    },
  };
  const app = Fastify();
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerManualReceiptDraftRoute(app, {
    accessFor: () => access,
    apiError,
    readIntake: receiptExtraction.readIntake,
    async createManualDraft() { throw new Error("Unexpected manual creation"); },
    async recoverFailedIntake() { throw new Error("Unexpected manual recovery"); },
  });
  registerReceiptIntakeRoutes(app, {
    accessFor: () => access,
    apiError,
    receiptExtraction,
  });
  await app.ready();

  try {
    const wrongType = multipartPayload(Buffer.from("not an image"), "text/plain");
    const rejected = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": wrongType.contentType },
      payload: wrongType.body,
    });
    assert.equal(rejected.statusCode, 415, rejected.body);
    assert.deepEqual(calls, []);

    const unsupportedImage = multipartPayload(pngUploadBytes("gif-shaped upload"), "image/gif");
    const unsupported = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": unsupportedImage.contentType },
      payload: unsupportedImage.body,
    });
    assert.equal(unsupported.statusCode, 415, unsupported.body);
    assert.deepEqual(calls, []);

    const mismatchedImage = multipartPayload(jpegUploadBytes("jpeg bytes"), "image/png");
    const mismatched = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": mismatchedImage.contentType },
      payload: mismatchedImage.body,
    });
    assert.equal(mismatched.statusCode, 415, mismatched.body);
    assert.deepEqual(calls, []);

    const junkImage = multipartPayload(Buffer.from("not actually png bytes"), "image/png");
    const junk = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": junkImage.contentType },
      payload: junkImage.body,
    });
    assert.equal(junk.statusCode, 415, junk.body);
    assert.deepEqual(calls, []);

    const emptyImage = multipartPayload(Buffer.alloc(0), "image/png");
    const empty = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": emptyImage.contentType },
      payload: emptyImage.body,
    });
    assert.equal(empty.statusCode, 400, empty.body);
    assert.deepEqual(calls, []);

    const image = multipartPayload(pngUploadBytes("receipt bytes"), "image/png");
    const created = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": image.contentType },
      payload: image.body,
    });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json<{ draft: ReceiptDraft }>().draft.id, draft.id);
    assert.deepEqual(calls, ["accept", "extract"]);

    const status = await app.inject({ method: "GET", url: "/receipt-intakes/route-intake-001" });
    assert.equal(status.statusCode, 200, status.body);
    assert.equal(status.json<{ intake: ReceiptIntakeStatus }>().intake.state, "completed");

    const retried = await app.inject({ method: "POST", url: "/receipt-intakes/route-intake-001/retry" });
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json<{ draft: ReceiptDraft }>().draft.id, draft.id);
    assert.deepEqual(calls, ["accept", "extract", "read", "ensure", "extract"]);
  } finally {
    await app.close();
  }
});

test("receipt intake routes enqueue asynchronous extraction without running it in the request", async () => {
  const calls: string[] = [];
  let state: ReceiptIntakeStatus["state"] = "pending";
  const receiptExtraction: ReceiptIntakeRoutesService = {
    async acceptImageIntake(receivedAccess, input) {
      assert.deepEqual(receivedAccess, access);
      assert.equal(input.intakeId, "route-intake-001");
      calls.push("accept");
    },
    async readIntake(householdId, intakeId) {
      assert.equal(householdId, access.householdId);
      assert.equal(intakeId, "route-intake-001");
      calls.push("read");
      return intakeStatus(state);
    },
    async ensureIntake(householdId, intakeId) {
      assert.equal(householdId, access.householdId);
      assert.equal(intakeId, "route-intake-001");
      calls.push("ensure");
    },
    async extractAcceptedReceipt(receivedAccess, intakeId) {
      assert.deepEqual(receivedAccess, access);
      assert.equal(intakeId, "route-intake-001");
      calls.push("extract");
      return draft;
    },
  };
  const app = Fastify();
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerReceiptIntakeRoutes(app, {
    accessFor: () => access,
    apiError,
    receiptExtraction,
    dispatchReceiptExtraction: async (receivedAccess, intakeId) => {
      assert.deepEqual(receivedAccess, access);
      assert.equal(intakeId, "route-intake-001");
      calls.push("dispatch");
    },
  });
  await app.ready();

  try {
    const image = multipartPayload(pngUploadBytes("receipt bytes"), "image/png");
    const created = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=route-intake-001",
      headers: { "content-type": image.contentType },
      payload: image.body,
    });
    assert.equal(created.statusCode, 202, created.body);
    assert.equal(created.json<{ intake: ReceiptIntakeStatus }>().intake.state, "pending");
    assert.deepEqual(calls, ["accept", "read", "dispatch", "read"]);

    const retried = await app.inject({ method: "POST", url: "/receipt-intakes/route-intake-001/retry" });
    assert.equal(retried.statusCode, 202, retried.body);
    assert.equal(retried.json<{ intake: ReceiptIntakeStatus }>().intake.state, "pending");
    assert.deepEqual(calls, [
      "accept", "read", "dispatch", "read",
      "ensure", "read", "dispatch", "read",
    ]);

    state = "failed";
    const failedRetry = await app.inject({
      method: "POST",
      url: "/receipt-intakes/route-intake-001/retry",
    });
    assert.equal(failedRetry.statusCode, 202, failedRetry.body);
    assert.equal(failedRetry.json<{ intake: ReceiptIntakeStatus }>().intake.state, "failed");
    assert.deepEqual(calls.slice(-4), ["ensure", "read", "dispatch", "read"]);

    state = "completed";
    const completedRetry = await app.inject({
      method: "POST",
      url: "/receipt-intakes/route-intake-001/retry",
    });
    assert.equal(completedRetry.statusCode, 200, completedRetry.body);
    assert.equal(completedRetry.json<{ draft: ReceiptDraft }>().draft.id, draft.id);
    assert.deepEqual(calls.slice(-3), ["ensure", "read", "extract"]);
  } finally {
    await app.close();
  }
});
