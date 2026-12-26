import assert from "node:assert/strict";
import test from "node:test";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { LEGACY_HOUSEHOLD_ID } from "../../household/accessContext.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import { resolveDraftLineWithBarcode } from "../receiptProductMatching.js";
import { registerTestP1Routes } from "../../testing/testRoutes.js";

const barcode = "8711327624511";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function createHarness() {
  const db = await createTestDatabase();
  const app = Fastify();
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerTestP1Routes(app, db);
  await app.ready();
  return { app, db };
}

async function createKauflandDraft(app: Fastify.FastifyInstance, intakeId: string) {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "kaufland", originalName: `${intakeId}.jpg` },
  });
  assert.equal(response.statusCode, 200, response.body);
  const draft = response.json<{
    draft: {
      id: string;
      reviewRevision: number;
      productMatchRevision: number;
      lines: Array<{ id: string; rawText: string; productId?: string }>;
    };
  }>().draft;
  const line = draft.lines.find((candidate) => candidate.rawText.toLowerCase().includes("lipton"));
  assert.ok(line, "Kaufland fixture must include an unresolved Lipton line");
  return { draft, line };
}

function resolvedShape(
  result: {
    draft: {
      reviewRevision?: number;
      productMatchRevision?: number;
      lines: Array<{ id: string; productId?: string; productResolution?: string }>;
    };
    product?: { product: { barcode?: string | null } };
    cacheHit: boolean;
  },
  lineId: string,
  startingReviewRevision: number,
  startingProductMatchRevision: number,
) {
  const line = result.draft.lines.find((candidate) => candidate.id === lineId);
  return {
    reviewRevisionDelta: Number(result.draft.reviewRevision) - startingReviewRevision,
    productMatchRevisionDelta: Number(result.draft.productMatchRevision) - startingProductMatchRevision,
    productId: line?.productId,
    productResolution: line?.productResolution,
    productBarcode: result.product?.product.barcode,
    cacheHit: result.cacheHit,
  };
}

test("receipt product matching service matches the public guarded barcode workflow", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return jsonResponse({
      status: "success",
      product: {
        code: barcode,
        product_name: "Guarded barcode product",
        brands: "Example",
      },
    });
  }) as typeof fetch;

  try {
    const directDraft = await createKauflandDraft(app, "matching-service-direct");
    const directGuard = {
      operationId: "matching-service-direct-operation",
      reviewRevision: directDraft.draft.reviewRevision,
      productMatchRevision: directDraft.draft.productMatchRevision,
      eventAt: "2026-11-23T01:00:00.000Z",
    };
    const direct = await resolveDraftLineWithBarcode(
      db,
      LEGACY_HOUSEHOLD_ID,
      directDraft.draft.id,
      directDraft.line.id,
      barcode,
      "barcode",
      undefined,
      directGuard,
    );
    const directReplay = await resolveDraftLineWithBarcode(
      db,
      LEGACY_HOUSEHOLD_ID,
      directDraft.draft.id,
      directDraft.line.id,
      barcode,
      "barcode",
      undefined,
      directGuard,
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(directReplay)),
      JSON.parse(JSON.stringify(direct)),
    );

    await db.query(
      "DELETE FROM external_lookup_cache WHERE provider='openfoodfacts_exact_v5' AND lookup_key=$1",
      [barcode],
    );

    const routeDraft = await createKauflandDraft(app, "matching-service-route");
    const routePayload = {
      barcode,
      operationId: "matching-service-route-operation",
      reviewRevision: routeDraft.draft.reviewRevision,
      productMatchRevision: routeDraft.draft.productMatchRevision,
      eventAt: "2026-11-23T01:01:00.000Z",
    };
    const routeResponse = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${routeDraft.draft.id}/lines/${routeDraft.line.id}/products/barcode`,
      payload: routePayload,
    });
    assert.equal(routeResponse.statusCode, 200, routeResponse.body);
    const route = routeResponse.json<{
      draft: {
        reviewRevision: number;
        productMatchRevision: number;
        lines: Array<{ id: string; productId?: string; productResolution?: string }>;
      };
      product?: { product: { barcode?: string | null } };
      cacheHit: boolean;
    }>();

    assert.deepEqual(
      resolvedShape(
        direct,
        directDraft.line.id,
        directDraft.draft.reviewRevision,
        directDraft.draft.productMatchRevision,
      ),
      resolvedShape(
        route,
        routeDraft.line.id,
        routeDraft.draft.reviewRevision,
        routeDraft.draft.productMatchRevision,
      ),
    );
    assert.deepEqual(
      resolvedShape(
        direct,
        directDraft.line.id,
        directDraft.draft.reviewRevision,
        directDraft.draft.productMatchRevision,
      ),
      {
        reviewRevisionDelta: 1,
        productMatchRevisionDelta: 1,
        productId: `gtin:${barcode}`,
        productResolution: "barcode",
        productBarcode: barcode,
        cacheHit: false,
      },
    );

    const metrics = await db.query<{
      receipt_draft_id: string;
      barcode_scan_count: number | string;
      correction_count: number | string;
    } & Record<string, unknown>>(
      `SELECT receipt_draft_id, barcode_scan_count, correction_count
         FROM matching_session_metrics
        WHERE receipt_draft_id IN ($1,$2)
        ORDER BY receipt_draft_id`,
      [directDraft.draft.id, routeDraft.draft.id],
    );
    assert.equal(metrics.rows.length, 2);
    for (const row of metrics.rows) {
      assert.equal(Number(row.barcode_scan_count), 1);
      assert.equal(Number(row.correction_count), 1);
    }

    const operations = await db.query<{
      client_operation_id: string;
      state: string;
    } & Record<string, unknown>>(
      `SELECT client_operation_id, state
         FROM operation_intents
        WHERE client_operation_id IN ($1,$2)
        ORDER BY client_operation_id`,
      [directGuard.operationId, routePayload.operationId],
    );
    assert.deepEqual(
      operations.rows.map((row) => [row.client_operation_id, row.state]),
      [
        [directGuard.operationId, "committed"],
        [routePayload.operationId, "committed"],
      ],
    );
    assert.equal(providerCalls, 2);

    const stale = await createKauflandDraft(app, "matching-service-stale");
    const edit = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${stale.draft.id}/lines/${stale.line.id}`,
      payload: { paidMinor: 123 },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    await assert.rejects(
      resolveDraftLineWithBarcode(
        db,
        LEGACY_HOUSEHOLD_ID,
        stale.draft.id,
        stale.line.id,
        barcode,
        "barcode",
        undefined,
        {
          operationId: "matching-service-stale-operation",
          reviewRevision: stale.draft.reviewRevision,
          productMatchRevision: stale.draft.productMatchRevision,
        },
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { statusCode?: number }).statusCode, 409);
        assert.match(error.message, /Receipt draft changed/);
        return true;
      },
    );
    assert.equal(providerCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("late barcode provider results recheck the receipt revision before applying a decision", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let markProviderStarted!: () => void;
  let releaseProvider!: (response: Response) => void;
  const providerStarted = new Promise<void>((resolve) => {
    markProviderStarted = resolve;
  });
  const providerResponse = new Promise<Response>((resolve) => {
    releaseProvider = resolve;
  });
  globalThis.fetch = (async () => {
    markProviderStarted();
    return providerResponse;
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "matching-service-late-provider");
    const operationId = "matching-service-late-provider-operation";
    const initialDecision = await db.query<{
      product_id: string | null;
      product_resolution: string | null;
    } & Record<string, unknown>>(
      `SELECT product_id, product_resolution
         FROM receipt_line_candidates
        WHERE id=$1 AND draft_id=$2`,
      [line.id, draft.id],
    );
    const resolution = resolveDraftLineWithBarcode(
      db,
      LEGACY_HOUSEHOLD_ID,
      draft.id,
      line.id,
      barcode,
      "barcode",
      undefined,
      {
        operationId,
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
        eventAt: "2026-11-23T01:02:00.000Z",
      },
    );

    await providerStarted;
    const edit = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}`,
      payload: { paidMinor: 123 },
    });
    assert.equal(edit.statusCode, 200, edit.body);

    releaseProvider(jsonResponse({
      status: "success",
      product: {
        code: barcode,
        product_name: "Late provider product",
        brands: "Example",
      },
    }));

    await assert.rejects(resolution, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { statusCode?: number }).statusCode, 409);
      assert.match(error.message, /Receipt draft changed/);
      return true;
    });

    const decision = await db.query<{
      product_id: string | null;
      product_resolution: string | null;
    } & Record<string, unknown>>(
      `SELECT product_id, product_resolution
         FROM receipt_line_candidates
        WHERE id=$1 AND draft_id=$2`,
      [line.id, draft.id],
    );
    assert.deepEqual(decision.rows, initialDecision.rows);

    const operations = await db.query<{ state: string } & Record<string, unknown>>(
      `SELECT state
         FROM operation_intents
        WHERE household_id=$1 AND client_operation_id=$2`,
      [LEGACY_HOUSEHOLD_ID, operationId],
    );
    assert.equal(operations.rows.length, 0);

    const metrics = await db.query<{
      barcode_scan_count: number | string;
      correction_count: number | string;
    } & Record<string, unknown>>(
      `SELECT barcode_scan_count, correction_count
         FROM matching_session_metrics
        WHERE receipt_draft_id=$1 AND household_id=$2`,
      [draft.id, LEGACY_HOUSEHOLD_ID],
    );
    assert.equal(Number(metrics.rows[0]?.barcode_scan_count), 0);
    assert.equal(Number(metrics.rows[0]?.correction_count), 0);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});
