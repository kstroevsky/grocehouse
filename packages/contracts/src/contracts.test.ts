import assert from "node:assert/strict";
import test from "node:test";
import { confirmPurchaseRequestSchema } from "./index.js";

test("confirm purchase rejects an operation without a stable id", () => {
  const parsed = confirmPurchaseRequestSchema.safeParse({ operationId: "x", draft: {} });
  assert.equal(parsed.success, false);
});
