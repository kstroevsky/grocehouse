import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";

test("test server cannot skip migrations while resetting the database", async () => {
  await assert.rejects(
    createTestServer({ resetDatabase: true, applyMigrations: false }),
    /applyMigrations cannot be disabled when resetDatabase is enabled/,
  );
});
