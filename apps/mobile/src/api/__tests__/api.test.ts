import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeStocktakePhotos,
  ApiRequestError,
  ApiRequestTimeoutError,
  applyStocktake,
  assignRecoveryCandidate,
  closePreparedDish,
  cookRecipeVersion,
  confirmDraft,
  correctStock,
  createHouseholdTransferExport,
  createHouseholdTransferImport,
  createStocktake,
  createImageDraft,
  createManualProduct,
  importOpenFoodFactsProduct,
  searchOpenFoodFactsProducts,
  deleteProductConversionEdge,
  eatPreparedDish,
  freezePreparedDish,
  fetchPreparedDishes,
  fetchCompletedPreparedDishPage,
  fetchRecipeVersion,
  fetchRecipeVersions,
  fetchRecipeVersionGraph,
  fetchRecipes,
  fetchHouseholdMembers,
  fetchOtherSessions,
  signOutOtherSessions,
  fetchHouseholdTransferExportChunk,
  fetchHouseholdTransferImport,
  fetchHouseholdStatistics,
  fetchLotMovements,
  fetchOlderMovements,
  fetchOlderPrices,
  fetchPurchaseHistoryPage,
  fetchPurchaseDetail,
  fetchPriceHistoryPage,
  fetchHouseholdPantrySync,
  fetchHouseholdSnapshot,
  fetchPantry,
  fetchProductDetail,
  fetchRecoveryPhotos,
  recordPrintedExpiry,
  refreshWebProductFacts,
  previewRecipeVersion,
  recoveryPhotoMediaSource,
  ReceiptIntakePendingError,
  retryReceiptIntake,
  saveRecipeVersion,
  saveManualProductField,
  saveProductConversionEdge,
  saveProductUnitPreferences,
  stockAction,
  relocateLot,
  finalizeHouseholdTransferImport,
  undoMovement,
  updateDraftPrintedTotal,
  updateStocktakeItem,
  uploadRecoveryPhoto,
  uploadStocktakeObservation,
  uploadHouseholdTransferImportChunk,
} from "../../api";
import { getMobileAccessContext } from "../../household/accessContext";
import {
  activateMobileRequestIdentity,
  clearMobileRequestIdentity,
  sessionMobileRequestIdentity,
  subscribeMobileSessionRejected,
} from "../../household/requestIdentity";
import { replayFailureState } from "../../offline/outbox";
import { requestResponseJson } from "../request";

interface CapturedRequest {
  input: RequestInfo | URL;
  init?: RequestInit;
}

type FetchHandler = (request: CapturedRequest) => Response | Promise<Response>;

class RecordingFormData {
  readonly entries: Array<{ name: string; value: unknown }> = [];

  append(name: string, value: unknown): void {
    this.entries.push({ name, value });
  }
}

async function withFetch<T>(handler: FetchHandler, run: (requests: CapturedRequest[]) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = { input, init };
    requests.push(request);
    return handler(request);
  }) as typeof fetch;

  try {
    return await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function withRecordingFormData<T>(run: () => Promise<T>): Promise<T> {
  const originalFormData = globalThis.FormData;
  globalThis.FormData = RecordingFormData as unknown as typeof FormData;

  try {
    return await run();
  } finally {
    globalThis.FormData = originalFormData;
  }
}

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(request: CapturedRequest): URL {
  return new URL(String(request.input));
}

function requestHeaders(request: CapturedRequest): Headers {
  return new Headers(request.init?.headers);
}

function requestBody(request: CapturedRequest): Record<string, unknown> {
  return JSON.parse(String(request.init?.body)) as Record<string, unknown>;
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("GET requests preserve configured household identity and omit body headers", async () => {
  const previousHousehold = process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID;
  const previousMember = process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID;
  process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID = "household:custom";
  process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID = "member:custom";

  try {
    await withFetch(() => jsonResponse({ pantry: [] }), async (requests) => {
      assert.deepEqual(await fetchPantry(), []);
      assert.equal(requests.length, 1);
      assert.ok(requestUrl(requests[0]).pathname.endsWith("/pantry"));
      assert.equal(requests[0].init?.method, undefined);
      assert.equal(requests[0].init?.body, undefined);
      assert.equal(requestHeaders(requests[0]).get("content-type"), null);
      assert.equal(requestHeaders(requests[0]).get("x-groceries-household-id"), "household:custom");
      assert.equal(requestHeaders(requests[0]).get("x-groceries-member-id"), "member:custom");
    });
  } finally {
    restoreEnvironment("EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID", previousHousehold);
    restoreEnvironment("EXPO_PUBLIC_GROCERIES_MEMBER_ID", previousMember);
  }
});

test("recovery evidence requests propagate caller cancellation to the HTTP transport", async () => {
  const controller = new AbortController();
  await withFetch((request) => new Promise<Response>((_resolve, reject) => {
    const signal = request.init?.signal;
    assert.ok(signal);
    signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
    }, { once: true });
  }), async (requests) => {
    const pending = fetchRecoveryPhotos("draft-one", controller.signal);
    assert.equal(requests.length, 1);
    const transportSignal = requests[0].init?.signal;
    assert.ok(transportSignal);
    assert.equal(transportSignal.aborted, false);

    controller.abort();

    assert.equal(transportSignal.aborted, true);
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
  });
});

test("lot movement history fetches cursor pages with URL-encoded lot and cursor IDs", async () => {
  await withFetch(() => jsonResponse({ movements: [], nextBeforeMovementId: "cursor-next" }), async (requests) => {
    assert.deepEqual(await fetchLotMovements("lot/one"), { movements: [], nextBeforeMovementId: "cursor-next" });
    assert.deepEqual(await fetchLotMovements("lot/one", "move/#2"), { movements: [], nextBeforeMovementId: "cursor-next" });
    assert.equal(requests.length, 2);
    assert.ok(String(requests[0].input).includes("/lots/lot%2Fone/movements"));
    assert.equal(requestUrl(requests[1]).searchParams.get("before"), "move/#2");
    assert.equal(requests[0].init?.method, undefined);
  });
});

test("older household movements retain page metadata and encode the movement cursor", async () => {
  const page = { movements: [{ id: "older" }], nextBeforeMovementId: "next-movement" };
  await withFetch(() => jsonResponse(page), async (requests) => {
    assert.deepEqual(await fetchOlderMovements("movement/#100"), page);
    assert.equal(requests.length, 1);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/history/movements"));
    assert.equal(requestUrl(requests[0]).searchParams.get("before"), "movement/#100");
  });
});

test("older paid-price history encodes the immutable cursor and keeps the response page", async () => {
  const page = { prices: [{ id: "price-one" }], nextBeforePriceId: "price-next" };
  await withFetch(() => jsonResponse(page), async (requests) => {
    assert.deepEqual(await fetchPriceHistoryPage(), page);
    assert.deepEqual(await fetchOlderPrices("price/#200"), page);
    assert.equal(requests.length, 2);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/history/prices"));
    assert.equal(requestUrl(requests[0]).search, "");
    assert.equal(requestUrl(requests[1]).searchParams.get("before"), "price/#200");
    assert.equal(requests[1].init?.method, undefined);
  });
});

test("paginated purchase history retains page metadata and encodes the cursor", async () => {
  const page = { purchases: [{ id: "purchase-one" }], nextBeforePurchaseId: "purchase-next" };
  await withFetch(() => jsonResponse(page), async (requests) => {
    assert.deepEqual(await fetchPurchaseHistoryPage(), page);
    assert.deepEqual(await fetchPurchaseHistoryPage("purchase/#50"), page);
    assert.equal(requests.length, 2);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/history/purchases/page"));
    assert.equal(requestUrl(requests[0]).search, "");
    assert.equal(requestUrl(requests[1]).searchParams.get("before"), "purchase/#50");
    assert.equal(requests[1].init?.method, undefined);
  });
});

test("purchase details encode the purchase ID and preserve confirmed line evidence", async () => {
  const detail = {
    purchase: { id: "purchase/#one", storeName: "Market", printedTotalMinor: 100 },
    lines: [{ id: "line-1", rawText: "APPLE", paidMinor: 0, role: "stock" }],
  };
  await withFetch(() => jsonResponse(detail), async (requests) => {
    assert.deepEqual(await fetchPurchaseDetail("purchase/#one"), detail);
    assert.equal(requests.length, 1);
    assert.equal(requestUrl(requests[0]).pathname, "/history/purchases/purchase%2F%23one");
    assert.equal(requests[0].init?.method, undefined);
  });
});

test("manual household product creation sends a scoped JSON POST and returns the product", async () => {
  const expected = { id: "manual-product:sample", kind: "generic", displayName: "Fresh basil" };
  await withFetch(() => jsonResponse({ product: expected }), async (requests) => {
    assert.deepEqual(await createManualProduct("Fresh basil"), expected);
    assert.equal(requests.length, 1);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/products/manual"));
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), { displayName: "Fresh basil" });
    assert.equal(requestHeaders(requests[0]).get("content-type"), "application/json");
    assert.ok(requestHeaders(requests[0]).get("x-groceries-household-id"));
    assert.ok(requestHeaders(requests[0]).get("x-groceries-member-id"));
  });
});

test("exact Open Food Facts import uses household-scoped JSON transport and preserves no-match results", async () => {
  const found = { id: "gtin:4006381333931", kind: "packaged", displayName: "Milk", barcode: "4006381333931" };
  await withFetch(() => jsonResponse({ barcode: found.barcode, product: found, cacheHit: false }), async (requests) => {
    assert.deepEqual(await importOpenFoodFactsProduct(found.barcode), {
      barcode: found.barcode, product: found, cacheHit: false,
    });
    assert.equal(requests.length, 1);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/products/open-food-facts/import"));
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), { barcode: found.barcode });
    assert.equal(requestHeaders(requests[0]).get("content-type"), "application/json");
    assert.ok(requestHeaders(requests[0]).get("x-groceries-household-id"));
    assert.ok(requestHeaders(requests[0]).get("x-groceries-member-id"));
  });

  await withFetch(() => jsonResponse({ barcode: "4006381333932", product: null, cacheHit: true }), async () => {
    assert.deepEqual(await importOpenFoodFactsProduct("4006381333932"), {
      barcode: "4006381333932", product: null, cacheHit: true,
    });
  });
  await withFetch(() => jsonResponse({ barcode: "042100005264", product: null, cacheHit: false }), async (requests) => {
    assert.deepEqual(await importOpenFoodFactsProduct("04252614", "upc_e"), {
      barcode: "042100005264", product: null, cacheHit: false,
    });
    assert.deepEqual(requestBody(requests[0]), { barcode: "04252614", barcodeType: "upc_e" });
  });
  await withFetch(() => jsonResponse({ message: "Open Food Facts unavailable" }, 502), async () => {
    await assert.rejects(importOpenFoodFactsProduct("4006381333931"), (error: unknown) => (
      error instanceof ApiRequestError && error.status === 502
    ));
  });
});

test("Open Food Facts name search sends household-scoped query and preserves provider failures", async () => {
  const candidate = { barcode: "8711327624511", displayName: "Green ice tea strawberry", brand: "Lipton" };
  await withFetch(() => jsonResponse({ products: [candidate], cacheHit: false }), async (requests) => {
    assert.deepEqual(await searchOpenFoodFactsProducts("Lipton strawberry"), { products: [candidate], cacheHit: false });
    assert.equal(requests.length, 1);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/products/open-food-facts/search"));
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), { query: "Lipton strawberry" });
    assert.ok(requestHeaders(requests[0]).get("x-groceries-household-id"));
    assert.ok(requestHeaders(requests[0]).get("x-groceries-member-id"));
  });
  await withFetch(() => jsonResponse({ products: [], cacheHit: true }), async () => {
    assert.deepEqual(await searchOpenFoodFactsProducts("Unknown"), { products: [], cacheHit: true });
  });
  await withFetch(() => jsonResponse({ message: "Provider unavailable" }, 502), async () => {
    await assert.rejects(searchOpenFoodFactsProducts("Lipton"), (error: unknown) => (
      error instanceof ApiRequestError && error.status === 502
    ));
  });
});

test("authenticated mobile session uses bearer auth for JSON, multipart, and retained media requests", async () => {
  const identity = sessionMobileRequestIdentity({
    token: "mobile-session-token",
    householdId: "household:session",
    memberId: "member:session",
  });
  activateMobileRequestIdentity(identity);

  try {
    await withRecordingFormData(async () => {
      await withFetch(({ input }) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/pantry")) return jsonResponse({ pantry: [] });
        if (path.endsWith("/receipt-drafts/from-image")) {
          return jsonResponse({ draft: { id: "draft-session" } });
        }
        throw new Error(`Unexpected request ${path}`);
      }, async (requests) => {
        assert.deepEqual(await fetchPantry(), []);
        await createImageDraft({
          intakeId: "session-intake",
          uri: "file:///receipt.jpg",
          originalName: "receipt.jpg",
        });

        assert.equal(requests.length, 2);
        for (const request of requests) {
          const headers = requestHeaders(request);
          assert.equal(headers.get("authorization"), "Bearer mobile-session-token");
          assert.equal(headers.get("x-groceries-household-id"), null);
          assert.equal(headers.get("x-groceries-member-id"), null);
        }

        const media = recoveryPhotoMediaSource("draft-session", "photo-session");
        assert.equal(media.headers.authorization, "Bearer mobile-session-token");
        assert.equal(media.headers["x-groceries-household-id"], undefined);
        assert.equal(media.headers["x-groceries-member-id"], undefined);
      });
    });
  } finally {
    clearMobileRequestIdentity(identity);
  }
});

test("authenticated JSON and multipart 401 responses reject the active mobile session", async () => {
  const identity = sessionMobileRequestIdentity({
    token: "mobile-session-rejected",
    householdId: "household:session",
    memberId: "member:session",
  });
  const rejections: Array<{ identity: typeof identity; reason: unknown }> = [];
  const unsubscribe = subscribeMobileSessionRejected((rejectedIdentity, reason) => {
    rejections.push({ identity: rejectedIdentity, reason });
  });
  activateMobileRequestIdentity(identity);

  try {
    await withRecordingFormData(async () => {
      await withFetch(() => jsonResponse({ message: "Authenticated session is invalid or expired" }, 401, "Unauthorized"), async () => {
        await assert.rejects(fetchPantry(), ApiRequestError);
        await assert.rejects(createImageDraft({
          intakeId: "session-rejected-intake",
          uri: "file:///receipt.jpg",
          originalName: "receipt.jpg",
        }), ApiRequestError);
      });
    });

    assert.equal(rejections.length, 2);
    for (const rejection of rejections) {
      assert.equal(rejection.identity, identity);
      assert.ok(rejection.reason instanceof ApiRequestError);
      assert.equal(rejection.reason.status, 401);
    }
  } finally {
    unsubscribe();
    clearMobileRequestIdentity(identity);
  }
});

test("a delayed 401 from an old session does not reject the replacement active session", async () => {
  const previousIdentity = sessionMobileRequestIdentity({
    token: "mobile-session-previous",
    householdId: "household:previous",
    memberId: "member:previous",
  });
  const replacementIdentity = sessionMobileRequestIdentity({
    token: "mobile-session-replacement",
    householdId: "household:replacement",
    memberId: "member:replacement",
  });
  const rejections: Array<{ identity: typeof previousIdentity; reason: unknown }> = [];
  const unsubscribe = subscribeMobileSessionRejected((rejectedIdentity, reason) => {
    rejections.push({ identity: rejectedIdentity, reason });
  });
  let resolveResponse!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });
  activateMobileRequestIdentity(previousIdentity);

  try {
    await withFetch(() => response, async (requests) => {
      const pendingRequest = fetchPantry();
      assert.equal(requests.length, 1);
      assert.equal(requestHeaders(requests[0]).get("authorization"), "Bearer mobile-session-previous");

      activateMobileRequestIdentity(replacementIdentity);
      resolveResponse(jsonResponse({ message: "Authenticated session is invalid or expired" }, 401, "Unauthorized"));

      await assert.rejects(pendingRequest, ApiRequestError);
      assert.equal(rejections.length, 0);
    });
  } finally {
    unsubscribe();
    clearMobileRequestIdentity(replacementIdentity);
  }
});

test("household transfer transport creates, resumes, chunks, and finalizes sessions", async () => {
  const exportSession = {
    sessionId: "export-12345678",
    direction: "export" as const,
    sizeBytes: 3,
    sha256: "a".repeat(64),
    chunkSizeBytes: 524288,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  };
  const importSession = {
    ...exportSession,
    sessionId: "import-12345678",
    direction: "import" as const,
    receivedChunkIndexes: [],
    missingChunkIndexes: [0],
    complete: false,
  };
  const pendingOperation = {
    operationId: "transfer-pending-0001",
    kind: "consume",
    payloadJson: '{"kind":"consume","lotId":"lot:one","quantity":1,"unit":"piece"}',
    payloadHash: "fnv1a32:12345678",
    eventAt: "2026-11-26T01:05:00.000Z",
    state: "pending" as const,
    attempts: 1,
    lastError: "offline",
    createdAt: "2026-11-26T01:05:00.000Z",
  };
  const pendingState = {
    content: "mobile_outbox_v1" as const,
    memberId: "member-transfer",
    operations: [pendingOperation],
  };
  const pendingMedia = [{
    operationId: "transfer-media-0001",
    kind: "receipt_draft_create" as const,
    sha256: "d".repeat(64),
    sizeBytes: 3,
    bytesBase64: "YWJj",
  }];

  await withFetch(({ input, init }) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/household/transfer/exports") && init?.method === "POST") {
      return jsonResponse({ transfer: exportSession });
    }
    if (path.endsWith("/household/transfer/exports/export-12345678/chunks/0")) {
      return jsonResponse({ chunk: { index: 0, sizeBytes: 3, sha256: "b".repeat(64), bytesBase64: "YWJj" } });
    }
    if (path.endsWith("/household/transfer/imports") && init?.method === "POST") {
      return jsonResponse({ transfer: importSession });
    }
    if (path.endsWith("/household/transfer/imports/import-12345678") && init?.method === undefined) {
      return jsonResponse({ transfer: importSession });
    }
    if (path.endsWith("/household/transfer/imports/import-12345678/chunks/0")) {
      return jsonResponse({ chunk: { index: 0, sizeBytes: 3, sha256: "b".repeat(64) } });
    }
    return jsonResponse({ result: { insertedRecords: 2, existingRecords: 5, pendingState, pendingMedia } });
  }, async (requests) => {
    assert.deepEqual(await createHouseholdTransferExport({ pendingOperations: [pendingOperation], pendingMedia }), exportSession);
    assert.equal((await fetchHouseholdTransferExportChunk(exportSession.sessionId, 0)).bytesBase64, "YWJj");
    assert.deepEqual(
      await createHouseholdTransferImport({ sizeBytes: 3, sha256: "c".repeat(64) }),
      importSession,
    );
    assert.deepEqual(await fetchHouseholdTransferImport(importSession.sessionId), importSession);
    assert.equal(
      (await uploadHouseholdTransferImportChunk(importSession.sessionId, 0, "YWJj")).sizeBytes,
      3,
    );
    assert.deepEqual(await finalizeHouseholdTransferImport(importSession.sessionId), {
      insertedRecords: 2,
      existingRecords: 5,
      pendingState,
      pendingMedia,
    });

    assert.equal(requests.length, 6);
    assert.deepEqual(requestBody(requests[0]), { pendingOperations: [pendingOperation], pendingMedia });
    assert.deepEqual(requestBody(requests[2]), { sizeBytes: 3, sha256: "c".repeat(64) });
    assert.deepEqual(requestBody(requests[4]), { bytesBase64: "YWJj" });
    assert.equal(requests[5].init?.method, "POST");
  });
});

test("household transfer finalize accepts legacy results without pending state", async () => {
  await withFetch(
    () => jsonResponse({ result: { insertedRecords: 1, existingRecords: 4 } }),
    async () => {
      assert.deepEqual(await finalizeHouseholdTransferImport("import-legacy"), {
        insertedRecords: 1,
        existingRecords: 4,
      });
    },
  );
});

test("recipe transport lists, loads, saves, previews, and cooks encoded recipe versions", async () => {
  const savedRecipe = {
    id: "recipe/one",
    version: 2,
    name: "Pantry pasta",
    servings: 2,
    ingredients: [{
      id: "ingredient-1",
      kind: "product" as const,
      productId: "product-pasta",
      quantity: { value: 200, unit: "g" as const },
    }],
  };

  await withFetch(({ input, init }) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/recipes") && init?.method === undefined) {
      return jsonResponse({ recipes: [{ id: savedRecipe.id, version: 2, name: savedRecipe.name, servings: 2 }] });
    }
    if (url.pathname.endsWith("/recipes/recipe%2Fone/versions/2") && init?.method === undefined) {
      return jsonResponse({ recipe: savedRecipe });
    }
    if (init?.method === "PUT") return jsonResponse({ recipe: savedRecipe, created: true });
    if (url.pathname.endsWith("/cook")) {
      return jsonResponse({
        result: {
          preparationId: "preparation-1",
          recipeId: savedRecipe.id,
          recipeVersion: 2,
          servings: 2,
          status: "exact",
          output: { quantity: 2, unit: "piece" },
        },
        pantry: [],
      });
    }
    return jsonResponse({
      preview: {
        recipe: { id: savedRecipe.id, version: 2, name: savedRecipe.name },
        servings: 2,
        availability: { status: "exact", demands: [], issues: [] },
      },
    });
  }, async (requests) => {
    assert.deepEqual(await fetchRecipes(), [{ id: "recipe/one", version: 2, name: "Pantry pasta", servings: 2 }]);
    assert.deepEqual(await fetchRecipeVersion(savedRecipe.id, 2), savedRecipe);
    assert.deepEqual(await saveRecipeVersion(savedRecipe), { recipe: savedRecipe, created: true });
    assert.deepEqual(await previewRecipeVersion(savedRecipe.id, 2, 2), {
      recipe: { id: savedRecipe.id, version: 2, name: savedRecipe.name },
      servings: 2,
      availability: { status: "exact", demands: [], issues: [] },
    });
    assert.deepEqual(await cookRecipeVersion(savedRecipe.id, 2, {
      operationId: "recipe-cook-123",
      servings: 2,
      inputs: [{
        ingredientPath: ["ingredient-1"],
        lotId: "lot-pasta",
        expectedRemaining: 300,
        quantity: 200,
        unit: "g",
      }],
      output: { displayName: savedRecipe.name, quantity: 2, unit: "piece" },
    }), {
      result: {
        preparationId: "preparation-1",
        recipeId: savedRecipe.id,
        recipeVersion: 2,
        servings: 2,
        status: "exact",
        output: { quantity: 2, unit: "piece" },
      },
      pantry: [],
    });

    assert.equal(requests.length, 5);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/recipes"));
    assert.ok(requestUrl(requests[1]).pathname.endsWith("/recipes/recipe%2Fone/versions/2"));
    assert.equal(requests[1].init?.method, undefined);
    assert.ok(requestUrl(requests[2]).pathname.endsWith("/recipes/recipe%2Fone/versions/2"));
    assert.equal(requests[2].init?.method, "PUT");
    assert.deepEqual(requestBody(requests[2]), {
      name: "Pantry pasta",
      servings: 2,
      ingredients: savedRecipe.ingredients,
    });
    assert.ok(requestUrl(requests[3]).pathname.endsWith("/recipes/recipe%2Fone/versions/2/preview"));
    assert.equal(requests[3].init?.method, "POST");
    assert.deepEqual(requestBody(requests[3]), { servings: 2 });
    assert.ok(requestUrl(requests[4]).pathname.endsWith("/recipes/recipe%2Fone/versions/2/cook"));
    assert.equal(requests[4].init?.method, "POST");
    assert.deepEqual(requestBody(requests[4]), {
      operationId: "recipe-cook-123",
      servings: 2,
      inputs: [{
        ingredientPath: ["ingredient-1"],
        lotId: "lot-pasta",
        expectedRemaining: 300,
        quantity: 200,
        unit: "g",
      }],
      output: { displayName: "Pantry pasta", quantity: 2, unit: "piece" },
    });
  });
});

test("recipe version history transport encodes recipe ids and retains historical metadata", async () => {
  const versions = [
    { id: "recipe/one", version: 3, name: "New sauce", servings: 3 },
    { id: "recipe/one", version: 1, name: "Original sauce", servings: 2 },
  ];
  await withFetch(({ input }) => {
    assert.ok(new URL(String(input)).pathname.endsWith("/recipes/recipe%2Fone/versions"));
    return jsonResponse({ versions });
  }, async (requests) => {
    assert.deepEqual(await fetchRecipeVersions("recipe/one"), versions);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init?.method, undefined);
  });
});

test("recipe graph transport loads nested recipe versions once across repeated references and cycles", async () => {
  const nestedRecipe = {
    id: "recipe-sauce",
    version: 2,
    name: "Sauce",
    servings: 1,
    ingredients: [{
      id: "root-loop",
      kind: "recipe" as const,
      recipeId: "recipe-root",
      recipeVersion: 1,
      servings: 1,
    }],
  };
  const rootRecipe = {
    id: "recipe-root",
    version: 1,
    name: "Dinner",
    servings: 1,
    ingredients: [{
      id: "sauce-a",
      kind: "recipe" as const,
      recipeId: nestedRecipe.id,
      recipeVersion: nestedRecipe.version,
      servings: 1,
    }, {
      id: "sauce-b",
      kind: "recipe" as const,
      recipeId: nestedRecipe.id,
      recipeVersion: nestedRecipe.version,
      servings: 1,
    }],
  };

  await withFetch(({ input }) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/recipes/recipe-root/versions/1")) return jsonResponse({ recipe: rootRecipe });
    if (url.pathname.endsWith("/recipes/recipe-sauce/versions/2")) return jsonResponse({ recipe: nestedRecipe });
    throw new Error(`Unexpected recipe graph request: ${url.pathname}`);
  }, async (requests) => {
    assert.deepEqual(await fetchRecipeVersionGraph(rootRecipe.id, rootRecipe.version), [rootRecipe, nestedRecipe]);
    assert.equal(requests.length, 2);
  });
});

test("preparation transport lists prepared dishes", async () => {
  const preparedDish = {
    preparationId: "preparation-1",
    recipeId: "recipe-1",
    recipeVersion: 2,
    recipeName: "Pantry pasta",
    servings: 2,
    status: "exact" as const,
    outputProductId: "prepared-product",
    outputProductName: "Pantry pasta",
    outputLotId: "prepared-lot",
    outputQuantity: 2,
    unit: "piece" as const,
    remaining: 1,
    eaten: 1,
    preparedAt: "2026-11-25T20:00:00.000Z",
    preparedByMemberId: "member-1",
    active: true,
    explicitlyClosed: false,
  };

  await withFetch(() => jsonResponse({ preparations: [preparedDish] }), async (requests) => {
    assert.deepEqual(await fetchPreparedDishes(), [preparedDish]);
    assert.deepEqual(await fetchPreparedDishes("active"), [preparedDish]);
    assert.equal(requests.length, 2);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/preparations"));
    assert.equal(requestUrl(requests[1]).searchParams.get("state"), "active");
    assert.equal(requests[0].init?.method, undefined);
    assert.equal(requests[0].init?.body, undefined);
  });
});

test("completed preparations are fetched in bounded cursor pages", async () => {
  const response = { preparations: [], nextCursor: '["2026-12-10T12:00:00.000Z","dish/#1"]' };
  await withFetch(() => jsonResponse(response), async (requests) => {
    assert.deepEqual(await fetchCompletedPreparedDishPage(5), response);
    assert.deepEqual(await fetchCompletedPreparedDishPage(5, response.nextCursor), response);
    assert.deepEqual(await fetchCompletedPreparedDishPage(5, undefined, "soup"), response);
    assert.deepEqual(await fetchCompletedPreparedDishPage(5, response.nextCursor, "pasta & cheese"), response);
    assert.equal(requests.length, 4);
    assert.equal(requestUrl(requests[0]).searchParams.get("state"), "completed");
    assert.equal(requestUrl(requests[0]).searchParams.get("limit"), "5");
    assert.equal(requestUrl(requests[1]).searchParams.get("cursor"), response.nextCursor);
    assert.equal(requestUrl(requests[0]).searchParams.get("q"), null);
    assert.equal(requestUrl(requests[2]).searchParams.get("q"), "soup");
    assert.equal(requestUrl(requests[3]).searchParams.get("q"), "pasta & cheese");
    assert.equal(requestUrl(requests[3]).searchParams.get("cursor"), response.nextCursor);
    assert.equal(requests[1].init?.method, undefined);
  });
});

test("preparation transport records meals, freezes, and closes encoded prepared dishes", async () => {
  await withFetch(({ input }) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/eat")) {
      return jsonResponse({
        result: {
          mealId: "meal-1",
          preparationId: "preparation/1",
          movementId: "movement-eat",
          lotId: "prepared-lot",
          quantity: 0.5,
          unit: "piece",
          remaining: 0.5,
          eatenAt: "2026-11-26T00:00:00.000Z",
          memberId: "member-1",
          recordedByMemberId: "member-1",
        },
        pantry: [],
      });
    }
    if (url.pathname.endsWith("/freeze")) {
      return jsonResponse({
        result: {
          preparationId: "preparation/1",
          lotId: "prepared-lot",
          remaining: 0.5,
          unit: "piece",
          location: "freezer",
          frozenAt: "2026-11-26T00:03:00.000Z",
          frozenByMemberId: "member-1",
        },
        pantry: [],
      });
    }
    return jsonResponse({
      result: {
        closureId: "closure-1",
        preparationId: "preparation/1",
        movementId: "movement-close",
        lotId: "prepared-lot",
        discardedQuantity: 0.5,
        unit: "piece",
        remaining: 0,
        closedAt: "2026-11-26T00:05:00.000Z",
        closedByMemberId: "member-1",
      },
      pantry: [],
    });
  }, async (requests) => {
    await eatPreparedDish("preparation/1", {
      operationId: "prepared-dish-eat-1",
      expectedRemaining: 1,
      quantity: 0.5,
      unit: "piece",
    });
    await freezePreparedDish("preparation/1", {
      operationId: "prepared-dish-freeze-1",
      expectedRemaining: 0.5,
    });
    await closePreparedDish("preparation/1", {
      operationId: "prepared-dish-close-1",
      expectedRemaining: 0.5,
    });

    assert.equal(requests.length, 3);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/preparations/preparation%2F1/eat"));
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), {
      operationId: "prepared-dish-eat-1",
      expectedRemaining: 1,
      quantity: 0.5,
      unit: "piece",
    });
    assert.ok(requestUrl(requests[1]).pathname.endsWith("/preparations/preparation%2F1/freeze"));
    assert.equal(requests[1].init?.method, "POST");
    assert.deepEqual(requestBody(requests[1]), {
      operationId: "prepared-dish-freeze-1",
      expectedRemaining: 0.5,
    });
    assert.ok(requestUrl(requests[2]).pathname.endsWith("/preparations/preparation%2F1/close"));
    assert.equal(requests[2].init?.method, "POST");
    assert.deepEqual(requestBody(requests[2]), {
      operationId: "prepared-dish-close-1",
      expectedRemaining: 0.5,
    });
  });
});

test("API transport bounds stalled fetch and response body consumption", async () => {
  await withFetch(({ init }) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    assert.ok(signal);
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }), async () => {
    await assert.rejects(
      requestResponseJson("http://127.0.0.1/stalled-fetch", undefined, 5),
      (error: unknown) => {
        assert.ok(error instanceof ApiRequestTimeoutError);
        assert.equal(error.timeoutMs, 5);
        assert.equal(replayFailureState(error), "pending");
        return true;
      },
    );
  });

  await withFetch(({ init }) => {
    const signal = init?.signal;
    assert.ok(signal);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: () => new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }),
    } as Response;
  }, async () => {
    await assert.rejects(
      requestResponseJson("http://127.0.0.1/stalled-body", undefined, 5),
      (error: unknown) => {
        assert.ok(error instanceof ApiRequestTimeoutError);
        assert.equal(error.timeoutMs, 5);
        return true;
      },
    );
  });
});

test("household snapshot revision is encoded and omitted when absent", async () => {
  await withFetch(() => jsonResponse({ sync: { revision: "revision-1" } }), async (requests) => {
    const revision = "rev/1 ?&";
    assert.deepEqual(await fetchHouseholdPantrySync(revision), { revision: "revision-1" });
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/household/sync"));
    assert.equal(requestUrl(requests[0]).searchParams.get("revision"), revision);

    assert.deepEqual(await fetchHouseholdSnapshot(revision), { revision: "revision-1" });
    assert.ok(requestUrl(requests[1]).pathname.endsWith("/household/snapshot"));
    assert.equal(requestUrl(requests[1]).searchParams.get("revision"), revision);

    await fetchHouseholdSnapshot();
    assert.equal(requestUrl(requests[2]).search, "");
  });
});

test("household member transport reads the authenticated household member list", async () => {
  const members = [
    { memberId: "member-1", displayName: "Alex" },
    { memberId: "member-2", displayName: "Sam" },
  ];
  await withFetch(() => jsonResponse({ members }), async (requests) => {
    assert.deepEqual(await fetchHouseholdMembers(), members);
    assert.equal(requests.length, 1);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/household/members"));
    assert.equal(requests[0].init?.method, undefined);
    assert.equal(requests[0].init?.body, undefined);
  });
});

test("household statistics transport reads the recorded evidence summary", async () => {
  const statistics = {
    spending: {
      currency: "EUR" as const,
      purchaseCount: 2,
      confirmedLineCount: 5,
      receiptTotalMinor: 4200,
      confirmedLineTotalMinor: 3900,
      receiptLineDifferenceMinor: 300,
    },
    foodUse: [{ unit: "g" as const, quantity: 350, movementCount: 2 }],
    waste: [{ unit: "piece" as const, quantity: 1, movementCount: 1 }],
    meals: {
      household: [{ unit: "piece" as const, quantity: 1.5, mealCount: 2 }],
      members: [{
        memberId: "member:legacy",
        quantities: [{ unit: "piece" as const, quantity: 1, mealCount: 1 }],
      }],
    },
  };
  await withFetch(() => jsonResponse({ statistics }), async (requests) => {
    assert.deepEqual(await fetchHouseholdStatistics(), statistics);
    assert.equal(requests.length, 1);
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/history/statistics"));
    assert.equal(requests[0].init?.method, undefined);
    assert.equal(requests[0].init?.body, undefined);
  });
});

test("stocktake item updates preserve encoded identifiers and omit irrelevant fields", async () => {
  await withFetch(() => jsonResponse({ stocktake: { id: "stocktake-1" } }), async (requests) => {
    await updateStocktakeItem({
      sessionId: "session/one",
      itemId: "item ?one",
      action: "count",
      countedRemaining: 0,
      expectedState: "counted",
      expectedCountedRemaining: 2,
      operationId: "count-op-1",
      eventAt: "2026-11-22T00:00:00.000Z",
    });
    await updateStocktakeItem({
      sessionId: "session/one",
      itemId: "item-two",
      action: "skip",
      expectedState: "unseen",
      operationId: "skip-op-1",
    });

    assert.equal(requestUrl(requests[0]).pathname.endsWith("/stocktakes/session%2Fone/items/item%20%3Fone"), true);
    assert.equal(requests[0].init?.method, "PATCH");
    assert.equal(requestHeaders(requests[0]).get("content-type"), "application/json");
    assert.deepEqual(requestBody(requests[0]), {
      action: "count",
      countedRemaining: 0,
      expectedState: "counted",
      expectedCountedRemaining: 2,
      operationId: "count-op-1",
      eventAt: "2026-11-22T00:00:00.000Z",
    });
    assert.deepEqual(requestBody(requests[1]), {
      action: "skip",
      expectedState: "unseen",
      operationId: "skip-op-1",
    });
  });
});

test("stocktake creation and apply preserve encoded session IDs and operation metadata", async () => {
  let responseCount = 0;
  await withFetch(() => {
    responseCount += 1;
    return responseCount === 1
      ? jsonResponse({ stocktake: { id: "session/one" } })
      : jsonResponse({ stocktake: { id: "session/one" }, pantry: [], result: { corrections: [] } });
  }, async (requests) => {
    assert.deepEqual(await createStocktake({ sessionId: "session/one", locationScope: "fridge" }), { id: "session/one" });
    await applyStocktake({ sessionId: "session/one", operationId: "apply-op-1", eventAt: "2026-11-22T00:00:00.000Z" });

    assert.ok(requestUrl(requests[0]).pathname.endsWith("/stocktakes"));
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), { sessionId: "session/one", locationScope: "fridge" });
    assert.ok(requestUrl(requests[1]).pathname.endsWith("/stocktakes/session%2Fone/apply"));
    assert.equal(requests[1].init?.method, "POST");
    assert.deepEqual(requestBody(requests[1]), { operationId: "apply-op-1", eventAt: "2026-11-22T00:00:00.000Z" });
  });
});

test("stocktake photo analysis posts to the encoded session and returns analysis evidence", async () => {
  const analysis = {
    proposals: [{
      proposalId: "proposal-milk",
      displayName: "Whole milk",
      stocktakeItemId: "item-milk",
      packageState: "opened" as const,
      quantity: { status: "unknown" as const },
      confidence: 0.82,
      evidenceObservationIds: ["observation-1"],
    }],
    followUps: [],
  };
  await withFetch(() => jsonResponse({ analysis }), async (requests) => {
    assert.deepEqual(await analyzeStocktakePhotos("stocktake /one"), analysis);

    const request = requests[0];
    assert.ok(requestUrl(request).pathname.endsWith("/stocktakes/stocktake%20%2Fone/analyze-photos"));
    assert.equal(request.init?.method, "POST");
  });
});

test("receipt confirmation preserves revision guards and an optional line subset", async () => {
  const draft = { id: "draft/one", reviewRevision: 7, productMatchRevision: 9 };
  await withFetch(() => jsonResponse({ confirmation: {}, pantry: [] }), async (requests) => {
    await confirmDraft(draft, "confirm-op-1", ["line-2", "line-1"], "2026-11-22T00:00:00.000Z");
    await confirmDraft(draft, "confirm-op-2");

    assert.equal(requestUrl(requests[0]).pathname.endsWith("/receipt-drafts/draft%2Fone/confirm"), true);
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), {
      operationId: "confirm-op-1",
      reviewRevision: 7,
      productMatchRevision: 9,
      lineIds: ["line-2", "line-1"],
      eventAt: "2026-11-22T00:00:00.000Z",
    });
    assert.deepEqual(requestBody(requests[1]), {
      operationId: "confirm-op-2",
      reviewRevision: 7,
      productMatchRevision: 9,
    });
  });
});

test("printed receipt total edits preserve revision and replay identity", async () => {
  const draft = { id: "draft /one", reviewRevision: 7 };
  await withFetch(() => jsonResponse({ draft: { ...draft, printedTotal: { currency: "EUR", minor: 500 } } }), async (requests) => {
    await updateDraftPrintedTotal(draft, 500, "printed-total-op-1", "2026-11-22T00:00:00.000Z", 4);

    assert.equal(requestUrl(requests[0]).pathname.endsWith("/receipt-drafts/draft%20%2Fone/printed-total"), true);
    assert.equal(requests[0].init?.method, "PATCH");
    assert.deepEqual(requestBody(requests[0]), {
      printedTotalMinor: 500,
      textEntryCharacters: 4,
      operationId: "printed-total-op-1",
      reviewRevision: 7,
      eventAt: "2026-11-22T00:00:00.000Z",
    });
  });
});

test("receipt intake uses multipart upload with an encoded intake identifier", async () => {
  await withRecordingFormData(() => withFetch(() => jsonResponse({ draft: { id: "draft-1" } }), async (requests) => {
    assert.deepEqual(await createImageDraft({
      intakeId: "intake /one",
      uri: "file:///receipts/receipt.PNG",
      originalName: "Receipt.PNG",
    }), { id: "draft-1" });

    const request = requests[0];
    const url = requestUrl(request);
    assert.ok(url.pathname.endsWith("/receipt-drafts/from-image"));
    assert.equal(url.searchParams.get("intakeId"), "intake /one");
    assert.equal(request.init?.method, "POST");
    assert.ok(request.init?.signal instanceof AbortSignal);
    assert.equal(requestHeaders(request).get("content-type"), null);
    assert.equal(requestHeaders(request).has("x-groceries-household-id"), true);
    const form = request.init?.body as unknown as RecordingFormData;
    assert.ok(form instanceof RecordingFormData);
    assert.deepEqual(form.entries, [{
      name: "file",
      value: { uri: "file:///receipts/receipt.PNG", name: "Receipt.PNG", type: "image/png" },
    }]);
  }));
});

test("queued receipt intake responses stay retryable until a review draft exists", async () => {
  await withRecordingFormData(() => withFetch(({ input }) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/receipt-drafts/from-image")) {
      return jsonResponse({
        intake: { intakeId: "queued-intake-001", state: "pending" },
      }, 202, "Accepted");
    }
    if (path.endsWith("/receipt-intakes/queued-intake-001/retry")) {
      return jsonResponse({
        intake: { intakeId: "queued-intake-001", state: "processing" },
      }, 202, "Accepted");
    }
    throw new Error(`Unexpected request ${path}`);
  }, async () => {
    await assert.rejects(
      createImageDraft({
        intakeId: "queued-intake-001",
        uri: "file:///receipts/queued.jpg",
        originalName: "queued.jpg",
      }),
      (error: unknown) => (
        error instanceof ReceiptIntakePendingError
        && error.intake.intakeId === "queued-intake-001"
        && error.intake.state === "pending"
      ),
    );

    await assert.rejects(
      retryReceiptIntake("queued-intake-001"),
      (error: unknown) => (
        error instanceof ReceiptIntakePendingError
        && error.intake.state === "processing"
      ),
    );
  }));
});

test("receipt multipart uploads honor detected content types when filenames are misleading", async () => {
  await withRecordingFormData(() => withFetch(() => jsonResponse({ draft: { id: "draft-1" } }), async (requests) => {
    await createImageDraft({
      intakeId: "intake-legacy",
      uri: "file:///receipts/fallback.jpg",
      originalName: "fallback.jpg",
      contentType: "image/png",
    });
    const form = requests[0].init?.body as unknown as RecordingFormData;
    assert.ok(requests[0].init?.signal instanceof AbortSignal);
    assert.deepEqual(form.entries, [{
      name: "file",
      value: { uri: "file:///receipts/fallback.jpg", name: "fallback.jpg", type: "image/png" },
    }]);
  }));

  await withRecordingFormData(() => withFetch(() => jsonResponse({ recoveryPhoto: { id: "photo-1" } }), async (requests) => {
    await uploadRecoveryPhoto({
      draftId: "draft-1",
      photoId: "photo-legacy",
      uri: "file:///recovery/normalized.jpg",
      originalName: "photo.HEIC",
      contentType: "image/jpeg",
    });
    const form = requests[0].init?.body as unknown as RecordingFormData;
    assert.ok(requests[0].init?.signal instanceof AbortSignal);
    assert.deepEqual(form.entries, [{
      name: "file",
      value: { uri: "file:///recovery/normalized.jpg", name: "photo.HEIC", type: "image/jpeg" },
    }]);
  }));
});

test("stocktake observation upload sends authenticated multipart evidence and metadata", async () => {
  const returnedStocktake = {
    id: "stocktake /one",
    state: "open",
    createdAt: "2026-11-27T12:00:00.000Z",
    items: [],
    observations: [],
  };
  await withRecordingFormData(() => withFetch(() => jsonResponse({ stocktake: returnedStocktake }), async (requests) => {
    assert.deepEqual(await uploadStocktakeObservation({
      sessionId: "stocktake /one",
      observationId: "observation?one",
      viewType: "perspective",
      uri: "file:///stocktake/fridge.png",
      originalName: "Fridge.PNG",
      contentType: "image/png",
      capturedAt: "2026-11-27T12:34:56.000Z",
    }), returnedStocktake);

    const request = requests[0];
    const url = requestUrl(request);
    assert.ok(url.pathname.endsWith("/stocktakes/stocktake%20%2Fone/observations"));
    assert.equal(url.searchParams.get("observationId"), "observation?one");
    assert.equal(url.searchParams.get("viewType"), "perspective");
    assert.equal(url.searchParams.get("capturedAt"), "2026-11-27T12:34:56.000Z");
    assert.equal(request.init?.method, "POST");
    assert.ok(request.init?.signal instanceof AbortSignal);
    assert.equal(requestHeaders(request).get("content-type"), null);
    assert.equal(requestHeaders(request).has("x-groceries-household-id"), true);
    const form = request.init?.body as unknown as RecordingFormData;
    assert.deepEqual(form.entries, [{
      name: "file",
      value: { uri: "file:///stocktake/fridge.png", name: "Fridge.PNG", type: "image/png" },
    }]);
  }));
});

test("receipt intake keeps active extraction retryable while identity conflicts stay failed", async () => {
  await withRecordingFormData(() => withFetch(
    () => jsonResponse({ message: "Receipt intake extraction is already in progress" }, 503, "Service Unavailable"),
    async () => {
      await assert.rejects(createImageDraft({
        intakeId: "intake-1",
        uri: "file:///receipts/receipt.jpg",
        originalName: "Receipt.jpg",
      }), (error: unknown) => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 503);
        assert.equal(error.message, "Receipt intake extraction is already in progress");
        assert.equal(replayFailureState(error), "pending");
        return true;
      });
    },
  ));

  await withRecordingFormData(() => withFetch(
    () => jsonResponse({ message: "intakeId is already bound to a different receipt image" }, 409, "Conflict"),
    async () => {
      await assert.rejects(createImageDraft({
        intakeId: "intake-1",
        uri: "file:///receipts/changed.jpg",
        originalName: "Changed.jpg",
      }), (error: unknown) => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 409);
        assert.equal(error.message, "intakeId is already bound to a different receipt image");
        assert.equal(replayFailureState(error), "failed");
        return true;
      });
    },
  ));
});

test("recovery photo upload and streamed media access retain encoded IDs and identity headers", async () => {
  await withRecordingFormData(() => withFetch(() => jsonResponse({ recoveryPhoto: { id: "photo-1" } }), async (requests) => {
    assert.deepEqual(await uploadRecoveryPhoto({
      draftId: "draft /one",
      photoId: "photo?one",
      uri: "file:///recovery/photo.jpg",
      originalName: "Photo.JPG",
    }), { id: "photo-1" });

    const request = requests[0];
    const url = requestUrl(request);
    assert.ok(url.pathname.endsWith("/receipt-drafts/draft%20%2Fone/recovery-photos"));
    assert.equal(url.searchParams.get("photoId"), "photo?one");
    assert.equal(request.init?.method, "POST");
    assert.ok(request.init?.signal instanceof AbortSignal);
    assert.equal(requestHeaders(request).get("content-type"), null);
    const form = request.init?.body as unknown as RecordingFormData;
    assert.deepEqual(form.entries, [{
      name: "file",
      value: { uri: "file:///recovery/photo.jpg", name: "Photo.JPG", type: "image/jpeg" },
    }]);

    const source = recoveryPhotoMediaSource("draft /one", "photo?one");
    const sourceUrl = new URL(source.uri);
    const access = getMobileAccessContext();
    assert.ok(sourceUrl.pathname.endsWith("/receipt-drafts/draft%20%2Fone/recovery-photos/photo%3Fone/media"));
    assert.equal(source.headers["x-groceries-household-id"], access.householdId);
    assert.equal(source.headers["x-groceries-member-id"], access.memberId);
  }));
});

test("recovery candidate assignment preserves operation and revision metadata", async () => {
  await withFetch(() => jsonResponse({ draft: {}, recoveryPhotos: [] }), async (requests) => {
    await assignRecoveryCandidate({
      draftId: "draft-1",
      photoId: "photo-1",
      candidateId: "candidate-1",
      assignmentId: "assignment-1",
      lineId: "line-1",
      productId: "product-1",
      operationId: "assign-op-1",
      reviewRevision: 4,
      productMatchRevision: 6,
      eventAt: "2026-11-22T00:00:00.000Z",
    });

    assert.equal(requests[0].init?.method, "PATCH");
    assert.deepEqual(requestBody(requests[0]), {
      action: "assign",
      assignmentId: "assignment-1",
      lineId: "line-1",
      productId: "product-1",
      operationId: "assign-op-1",
      reviewRevision: 4,
      productMatchRevision: 6,
      eventAt: "2026-11-22T00:00:00.000Z",
    });
  });
});

test("DELETE requests omit JSON body and content type", async () => {
  await withFetch(() => jsonResponse({ settings: { edges: [], preferences: {} } }), async (requests) => {
    await deleteProductConversionEdge("product/one", "edge ?one");
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/products/product%2Fone/conversions/edge%20%3Fone"));
    assert.equal(requests[0].init?.method, "DELETE");
    assert.equal(requests[0].init?.body, undefined);
    assert.equal(requestHeaders(requests[0]).get("content-type"), null);
  });
});

test("product detail and product writes preserve encoded IDs and request bodies", async () => {
  const edge = {
    id: "edge-1",
    fromUnit: "piece" as const,
    toUnit: "g" as const,
    factor: 500,
    status: "exact" as const,
    provenance: { kind: "user" },
  };
  const preferences = { preferredUseUnit: "g" as const, preferredShoppingUnit: "piece" as const };

  await withFetch(() => jsonResponse({ detail: {}, settings: { edges: [edge], preferences } }), async (requests) => {
    await fetchProductDetail("product/one");
    await refreshWebProductFacts("product/one");
    const correction = { fieldName: "ingredients" as const, value: "Oats, water", expectedRevision: "a".repeat(64),
      operationId: "correction-1", eventAt: "2026-11-07T10:00:00Z" };
    await saveManualProductField("product/one", correction);
    await saveProductConversionEdge("product/one", edge);
    await saveProductUnitPreferences("product/one", preferences);

    assert.ok(requestUrl(requests[0]).pathname.endsWith("/products/product%2Fone"));
    assert.equal(requests[0].init?.method, undefined);
    assert.ok(requestUrl(requests[1]).pathname.endsWith("/products/product%2Fone/web-facts/refresh"));
    assert.equal(requests[1].init?.method, "POST");
    assert.ok(requestUrl(requests[2]).pathname.endsWith("/products/product%2Fone/manual-field"));
    assert.equal(requests[2].init?.method, "PUT");
    assert.deepEqual(requestBody(requests[2]), correction);
    assert.ok(requestUrl(requests[3]).pathname.endsWith("/products/product%2Fone/conversions"));
    assert.equal(requests[3].init?.method, "PUT");
    assert.deepEqual(requestBody(requests[3]), edge);
    assert.ok(requestUrl(requests[4]).pathname.endsWith("/products/product%2Fone/unit-preferences"));
    assert.equal(requests[4].init?.method, "PUT");
    assert.deepEqual(requestBody(requests[4]), preferences);
  });
});

test("inventory writes preserve zero-valued guards, operation IDs, and encoded movement IDs", async () => {
  await withFetch(() => jsonResponse({ result: { movementId: "movement-1" }, pantry: [] }), async (requests) => {
    assert.deepEqual(await stockAction({
      lotId: "lot/one",
      operationId: "consume-op-1",
      kind: "consume",
      expectedRemaining: 0,
      quantity: 1,
      unit: "piece",
    }), { movementId: "movement-1", pantry: [] });
    assert.deepEqual(await correctStock({
      lotId: "lot/one",
      operationId: "correct-op-1",
      expectedRemaining: 0,
      correctedRemaining: 3,
      unit: "piece",
    }), { movementId: "movement-1", pantry: [] });
    assert.deepEqual(await undoMovement("movement/one", "undo-op-1"), []);

    assert.ok(requestUrl(requests[0]).pathname.endsWith("/lots/lot%2Fone/action"));
    assert.deepEqual(requestBody(requests[0]), {
      operationId: "consume-op-1",
      kind: "consume",
      expectedRemaining: 0,
      quantity: 1,
      unit: "piece",
    });
    assert.ok(requestUrl(requests[1]).pathname.endsWith("/lots/lot%2Fone/correct"));
    assert.deepEqual(requestBody(requests[1]), {
      operationId: "correct-op-1",
      expectedRemaining: 0,
      correctedRemaining: 3,
      unit: "piece",
    });
    assert.ok(requestUrl(requests[2]).pathname.endsWith("/movements/movement%2Fone/undo"));
    assert.deepEqual(requestBody(requests[2]), { operationId: "undo-op-1" });
  });
});

test("stock action API sends optional reason and approximation as part of the durable intent", async () => {
  await withFetch(() => jsonResponse({ result: { movementId: "movement-reason" }, pantry: [] }), async (requests) => {
    await stockAction({
      lotId: "lot-1", operationId: "movement-reason-op", kind: "consume", expectedRemaining: 3,
      quantity: 0.75, unit: "piece", reason: "direct_use", approximate: true,
    });
    assert.deepEqual(requestBody(requests[0]), {
      operationId: "movement-reason-op", kind: "consume", expectedRemaining: 3,
      quantity: 0.75, unit: "piece", reason: "direct_use", approximate: true,
    });
  });
});

test("relocation API preserves null location, quantity guard, durable operation, and encoded lot identity", async () => {
  await withFetch(() => jsonResponse({ result: { movementId: "transfer-movement" }, pantry: [] }), async (requests) => {
    assert.deepEqual(await relocateLot({
      lotId: "lot/one", operationId: "relocate-operation-01", expectedRemaining: 3,
      expectedLocation: null, location: "freezer", eventAt: "2026-12-01T10:00:00.000Z",
    }), { movementId: "transfer-movement", pantry: [] });
    assert.ok(requestUrl(requests[0]).pathname.endsWith("/lots/lot%2Fone/relocate"));
    assert.equal(requests[0].init?.method, "POST");
    assert.deepEqual(requestBody(requests[0]), {
      operationId: "relocate-operation-01", expectedRemaining: 3,
      expectedLocation: null, location: "freezer", eventAt: "2026-12-01T10:00:00.000Z",
    });
  });
});

test("HTTP errors retain status and message for outbox replay classification", async () => {
  await withFetch(() => jsonResponse({ message: "Revision conflict" }, 409, "Conflict"), async () => {
    await assert.rejects(fetchPantry(), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.status, 409);
      assert.equal(error.message, "Revision conflict");
      assert.equal(replayFailureState(error), "failed");
      return true;
    });
  });

  await withFetch(() => jsonResponse({ message: "Temporary service failure" }, 503, "Service Unavailable"), async () => {
    await assert.rejects(fetchPantry(), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.status, 503);
      assert.equal(replayFailureState(error), "pending");
      return true;
    });
  });
});

test("network failures remain retryable and preserve the original error", async () => {
  const networkError = new TypeError("Network request failed");
  await withFetch(() => {
    throw networkError;
  }, async () => {
    await assert.rejects(fetchPantry(), (error: unknown) => error === networkError);
    assert.equal(replayFailureState(networkError), "pending");
  });
});

test("non-JSON HTTP errors retain status for outbox replay classification", async () => {
  await withFetch(
    () => new Response("upstream unavailable", { status: 409, statusText: "Conflict" }),
    async () => {
      await assert.rejects(fetchPantry(), (error: unknown) => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 409);
        assert.equal(error.message, "409 Conflict");
        assert.equal(replayFailureState(error), "failed");
        return true;
      });
    },
  );
});

test("multipart non-JSON HTTP errors retain their status", async () => {
  await withRecordingFormData(() => withFetch(
    () => new Response("gateway unavailable", { status: 503, statusText: "Service Unavailable" }),
    async () => {
      await assert.rejects(uploadRecoveryPhoto({
        draftId: "draft-1",
        photoId: "photo-1",
        uri: "file:///recovery/photo.jpg",
        originalName: "Photo.jpg",
      }), (error: unknown) => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 503);
        assert.equal(replayFailureState(error), "pending");
        return true;
      });
    },
  ));
});

test("successful responses still reject malformed JSON", async () => {
  await withFetch(() => new Response("unexpected response", { status: 200 }), async () => {
    await assert.rejects(fetchPantry(), SyntaxError);
  });
});

test("recovery upload keeps in-progress detection retryable", async () => {
  await withRecordingFormData(() => withFetch(
    () => jsonResponse({ message: "Recovery photo detection is already in progress" }, 503, "Service Unavailable"),
    async () => {
      await assert.rejects(uploadRecoveryPhoto({
        draftId: "draft-1",
        photoId: "photo-1",
        uri: "file:///recovery/photo.jpg",
        originalName: "Photo.jpg",
      }), (error: unknown) => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 503);
        assert.equal(error.message, "Recovery photo detection is already in progress");
        assert.equal(replayFailureState(error), "pending");
        return true;
      });
    },
  ));
});

test("recovery upload rejects a successful response without retained photo evidence", async () => {
  await withRecordingFormData(() => withFetch(() => jsonResponse({}), async () => {
    await assert.rejects(uploadRecoveryPhoto({
      draftId: "draft-1",
      photoId: "photo-1",
      uri: "file:///recovery/photo.jpg",
      originalName: "Photo.jpg",
    }), /without retained evidence/);
  }));
});

test("typed package reviews use a distinct endpoint and preserve their revision precondition", async () => {
  await withFetch(() => jsonResponse({ pantry: [] }), async requests => {
    const common = { lotId: "lot:one", operationId: "review-a", date: "2030-01-03", eventAt: "2026-01-01T10:00:00Z" };
    const expected = { date: "2030-01-02", revision: 1 };
    await recordPrintedExpiry({ ...common, labelType: "best_before", expected });
    await recordPrintedExpiry({ ...common, operationId: "legacy-b", source: "manual_entry" });
    assert.match(String(requests[0]!.input), /lots\/lot%3Aone\/printed-label$/);
    assert.deepEqual(JSON.parse(String(requests[0]!.init?.body)), {
      operationId: common.operationId, eventAt: common.eventAt, review: { date: common.date, labelType: "best_before", expected },
    });
    assert.match(String(requests[1]!.input), /lots\/lot%3Aone\/printed-expiry$/);
    assert.deepEqual(JSON.parse(String(requests[1]!.init?.body)), {
      operationId: "legacy-b", eventAt: common.eventAt, date: common.date, source: "manual_entry",
    });
  });
});

test("HEIC originals precede the processing copy so older image endpoints reject the pair", async () => {
  const hash = "b".repeat(64);
  const uri = `file:///documents/receipt-sources/receipt-pair.heic-${hash}.jpg`;
  await withRecordingFormData(() => withFetch(() => jsonResponse({ draft: { id: "draft-1" } }), async requests => {
    await createImageDraft({ intakeId: "intake-pair", uri, originalName: "processed.jpg" });
    assert.equal(requestHeaders(requests[0]!).get("x-receipt-original-sha256"), hash);
    const form = requests[0]!.init?.body as unknown as RecordingFormData;
    assert.deepEqual(form.entries, [
      { name: "original", value: { uri: uri + ".heic", name: "original.heic", type: "image/heic" } },
      { name: "file", value: { uri, name: "processed.jpg", type: "image/jpeg" } },
    ]);
  }));
});

test("session sign-out sends the exact reviewed revision and checks the result", async () => {
  const review = { count: 2, revision: "a".repeat(64) };
  await withFetch(({ init }) => jsonResponse(init?.method === "DELETE" ? { revoked: 2 } : review), async requests => {
    await signOutOtherSessions(await fetchOtherSessions());
    assert.equal(requests.length, 2);
    for (const req of requests) assert.equal(requestUrl(req).pathname, "/session/others");
    assert.equal(requests[1]!.init?.method, "DELETE");
    assert.equal(requestHeaders(requests[1]!).get("if-match"), `"${review.revision}"`);
    assert.equal(requests[1]!.init?.body, undefined);
  });
  await withFetch(() => jsonResponse({ count: -1, revision: "broken" }), async () => {
    await assert.rejects(fetchOtherSessions(), /Invalid session review/);
    await assert.rejects(signOutOtherSessions(review), /could not be confirmed/);
  });
});
