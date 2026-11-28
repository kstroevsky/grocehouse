import assert from "node:assert/strict";
import Fastify from "fastify";
import test from "node:test";
import { createTestDatabase } from "../../db/testDatabase.js";
import { registerP1Routes } from "../../p1.js";
import { createNodeP1RouteDependencies } from "../../p1NodeDependencies.js";
import { registerTestP1Routes } from "../testRoutes.js";

test("production route registration does not expose deterministic receipt fixtures", async () => {
  const db = await createTestDatabase();
  const app = Fastify();
  registerP1Routes(app, db, createNodeP1RouteDependencies());

  try {
    const response = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "production-fixture-check", fixtureId: "edeka", originalName: "receipt.jpg" },
    });

    assert.equal(response.statusCode, 404);
  } finally {
    await app.close();
    await db.close();
  }
});

test("test route registration persists deterministic receipt fixtures", async () => {
  const db = await createTestDatabase();
  const app = Fastify();
  registerTestP1Routes(app, db);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-fixture",
      payload: { intakeId: "test-fixture-check", fixtureId: "edeka", originalName: "receipt.jpg" },
    });

    assert.equal(response.statusCode, 200, response.body);
    const draft = response.json<{ draft: { id: string; parser: { provider: string } } }>().draft;
    assert.equal(draft.parser.provider, "deterministic-fixture");

    const persisted = await db.query<{
      source_kind: string;
      line_count: number;
    } & Record<string, unknown>>(
      `SELECT source.kind AS source_kind, count(candidate.id)::int AS line_count
         FROM receipt_drafts AS draft
         JOIN receipt_sources AS source ON source.id=draft.source_id
         LEFT JOIN receipt_line_candidates AS candidate ON candidate.draft_id=draft.id
        WHERE draft.id=$1
        GROUP BY source.kind`,
      [draft.id],
    );
    assert.equal(persisted.rows[0]?.source_kind, "fixture-reference");
    assert.ok(Number(persisted.rows[0]?.line_count) > 0);

    const metrics = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM matching_session_metrics WHERE receipt_draft_id=$1",
      [draft.id],
    );
    assert.equal(metrics.rows[0]?.count, 1);
  } finally {
    await app.close();
    await db.close();
  }
});
