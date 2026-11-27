import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/database.js";
import { loadMigrationNames } from "../../db/migrationRunner.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import { createWorkerApiApp } from "../../workerApiApp.js";

test("Worker API preserves health and readiness payloads", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, { requiredMigrationNames: await loadMigrationNames() });

  const health = await app.fetch(new Request("https://worker.example/health"));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: "ok",
    service: "groceries-api",
    phase: "P2",
    database: "pglite",
  });

  const ready = await app.fetch(new Request("https://worker.example/ready"));
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), {
    status: "ready",
    service: "groceries-api",
    database: "pglite",
  });

  const healthHead = await app.fetch(new Request("https://worker.example/health", { method: "HEAD" }));
  assert.equal(healthHead.status, 200);
  assert.equal(await healthHead.text(), "");

  const readyHead = await app.fetch(new Request("https://worker.example/ready", { method: "HEAD" }));
  assert.equal(readyHead.status, 200);
  assert.equal(await readyHead.text(), "");
});

test("Worker readiness stays privacy-safe when the database is unavailable", async () => {
  const db: Database = {
    kind: "postgres",
    async query() {
      throw new Error("sensitive database failure detail");
    },
    async exec() {},
    async transaction<T>() {
      throw new Error("transaction should not run");
    },
    async close() {},
  };
  const app = createWorkerApiApp(db, { requiredMigrationNames: ["001_test.sql"] });

  const health = await app.fetch(new Request("https://worker.example/health"));
  assert.equal(health.status, 200);

  const ready = await app.fetch(new Request("https://worker.example/ready"));
  assert.equal(ready.status, 503);
  const body = await ready.text();
  assert.deepEqual(JSON.parse(body), {
    status: "unavailable",
    service: "groceries-api",
    database: "postgres",
  });
  assert.equal(body.includes("sensitive database failure detail"), false);
});

test("Worker API returns a bounded JSON 404 for unknown routes", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, { requiredMigrationNames: await loadMigrationNames() });

  const response = await app.fetch(new Request("https://worker.example/unknown"));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    statusCode: 404,
    error: "Not Found",
    message: "Route not found",
  });
});
