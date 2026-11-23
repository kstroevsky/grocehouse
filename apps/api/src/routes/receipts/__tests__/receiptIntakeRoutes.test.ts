import assert from "node:assert/strict";
import test from "node:test";
import multipart from "@fastify/multipart";
import type { ReceiptDraft } from "@groceries/domain";
import Fastify from "fastify";
import type { AccessContext } from "../../../household/accessContext.js";
import {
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
      assert.deepEqual(input.buffer, Buffer.from("receipt bytes"));
      calls.push("accept");
    },
    async readIntake(householdId, intakeId) {
      assert.equal(householdId, access.householdId);
      assert.equal(intakeId, "route-intake-001");
      calls.push("read");
      return { state: "completed" };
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

    const image = multipartPayload(Buffer.from("receipt bytes"), "image/png");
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
    assert.deepEqual(status.json(), { intake: { state: "completed" } });

    const retried = await app.inject({ method: "POST", url: "/receipt-intakes/route-intake-001/retry" });
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json<{ draft: ReceiptDraft }>().draft.id, draft.id);
    assert.deepEqual(calls, ["accept", "extract", "read", "ensure", "extract"]);
  } finally {
    await app.close();
  }
});
