import assert from "node:assert/strict";
import test from "node:test";
import type { RecoveryPhoto } from "../../api";
import {
  createMobileReceiptRuntimeFromBindings,
  type MobileReceiptRuntimeBindings,
} from "../mobileReceiptRuntime";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function photo(id: string): RecoveryPhoto {
  return {
    id,
    clientPhotoId: `client-${id}`,
    originalName: `${id}.jpg`,
    contentType: "image/jpeg",
    sizeBytes: 100,
    sha256: `sha:${id}`,
    createdByMemberId: "member-1",
    createdAt: "2026-11-22T12:00:00.000Z",
    detection: { state: "completed" },
    candidates: [],
  };
}

function actionBindings() {
  const events: string[] = [];
  const bindings: MobileReceiptRuntimeBindings = {
    workflows: {
      intake: {
        startReceiptSession: async (asset) => {
          events.push(`start:${asset.uri}`);
        },
        restoreReceiptSource: async (asset) => {
          events.push(`restore:${asset.uri}`);
        },
        enqueueRecoveryUpload: async () => undefined,
        submitRecoveryUpload: async () => undefined,
        submitManualPurchase: async () => { throw new Error("Unexpected manual purchase"); },
        retryManualPurchase: async () => { throw new Error("Unexpected manual retry"); },
        checkManualRecovery: async () => { throw new Error("Unexpected recovery status lookup"); },
        analyzeReceipt: async () => undefined,
      },
      review: {
        recordControlPress: async () => undefined,
        refreshRecoveryEvidence: async () => true,
        pollRecoveryEvidence: async () => true,
        retryRecoveryPhotoDetection: async () => true,
        assignRecoveryEvidence: async () => true,
        rejectRecoveryEvidence: async () => true,
        savePrintedTotal: async () => undefined,
        savePurchaseDate: async () => undefined,
        verifyPrices: async () => undefined,
        saveReviewedAmount: async () => undefined,
        saveReviewedQuantity: async () => undefined,
        rememberProductIdentity: async () => undefined,
        matchProductIdentity: async () => undefined,
        lookupProductBarcode: async () => undefined,
        searchExternalProducts: async () => [],
        chooseExternalProduct: async () => undefined,
        importExternalProductForRecovery: async () => null,
        rejectProductIdentity: async () => undefined,
        decideDuplicate: async () => undefined,
      },
      confirmation: {
        resumeReview: async () => undefined,
        confirmPurchase: async () => {
          events.push("confirm");
        },
        recoverConfirmation: async () => undefined,
      },
    },
    runBusy: async (work) => {
      events.push("busy");
      await work();
      return true;
    },
    isCachedReview: () => false,
    hasDraft: () => true,
    media: {
      requestCameraPermission: async () => ({ granted: true }),
      chooseImage: async () => {
        events.push("choose");
        return { canceled: false, assets: [{ uri: "file:///receipt.jpg", fileName: "receipt.jpg" }] };
      },
      takeImage: async () => ({ canceled: true }),
    },
    fetchRecoveryPhotos: async () => [],
    isCurrentDraft: () => true,
    replaceRecoveryPhotos: () => undefined,
    reportError: (reason) => assert.fail(`Unexpected receipt runtime error: ${String(reason)}`),
  };
  return { bindings, events };
}

test("mobile receipt runtime composes media and review actions from one workflow set", async () => {
  const state = actionBindings();
  const runtime = createMobileReceiptRuntimeFromBindings(state.bindings);

  assert.ok(runtime.mediaActions);
  assert.ok(runtime.reviewActions);
  await runtime.mediaActions.chooseReceipt();
  await runtime.reviewActions.confirmPurchase();

  assert.deepEqual(state.events, [
    "busy",
    "choose",
    "start:file:///receipt.jpg",
    "busy",
    "confirm",
  ]);
});

test("mobile receipt runtime blocks saved-offline review confirmation", async () => {
  const state = actionBindings();
  state.bindings.isCachedReview = () => true;
  const runtime = createMobileReceiptRuntimeFromBindings(state.bindings);

  await runtime.reviewActions?.confirmPurchase();
  assert.deepEqual(state.events, []);
});

test("mobile receipt recovery evidence stays available without database-backed workflows", async () => {
  const fetch = deferred<RecoveryPhoto[]>();
  const replaced: Array<{ draftId: string; photos: RecoveryPhoto[] }> = [];
  let fetchCount = 0;
  let active = true;
  const runtime = createMobileReceiptRuntimeFromBindings({
    workflows: null,
    runBusy: async () => false,
    isCachedReview: () => false,
    hasDraft: () => false,
    media: {
      requestCameraPermission: async () => ({ granted: false }),
      chooseImage: async () => ({ canceled: true }),
      takeImage: async () => ({ canceled: true }),
    },
    fetchRecoveryPhotos: () => {
      fetchCount += 1;
      return fetch.promise;
    },
    isCurrentDraft: () => active,
    replaceRecoveryPhotos: (draftId, photos) => replaced.push({ draftId, photos }),
    reportError: (reason) => assert.fail(`Unexpected receipt runtime error: ${String(reason)}`),
  });

  assert.equal(runtime.mediaActions, null);
  assert.equal(runtime.reviewActions, null);
  assert.equal(runtime.loadRecoveryEvidence({
    reviewVisible: false,
    sessionId: "session-1",
    sessionDraftId: "draft-1",
    draftId: "draft-1",
  }), undefined);
  assert.equal(runtime.loadRecoveryEvidence({
    reviewVisible: true,
    sessionId: undefined,
    sessionDraftId: undefined,
    draftId: "draft-1",
  }), undefined);
  assert.equal(runtime.loadRecoveryEvidence({
    reviewVisible: true,
    sessionId: "session-1",
    sessionDraftId: "draft-1",
    draftId: undefined,
  }), undefined);
  assert.equal(runtime.loadRecoveryEvidence({
    reviewVisible: true,
    sessionId: "session-1",
    sessionDraftId: "different-draft",
    draftId: "draft-1",
  }), undefined);
  assert.equal(fetchCount, 0);

  runtime.loadRecoveryEvidence({
    reviewVisible: true,
    sessionId: "session-1",
    sessionDraftId: "draft-1",
    draftId: "draft-1",
  });
  assert.equal(fetchCount, 1);
  fetch.resolve([photo("photo-1")]);
  await fetch.promise;
  await Promise.resolve();

  assert.deepEqual(replaced, [{ draftId: "draft-1", photos: [photo("photo-1")] }]);

  const staleFetch = deferred<RecoveryPhoto[]>();
  active = true;
  const staleRuntime = createMobileReceiptRuntimeFromBindings({
    ...runtimeBindingsWithoutActions(),
    fetchRecoveryPhotos: () => staleFetch.promise,
    isCurrentDraft: () => active,
    replaceRecoveryPhotos: (draftId, photos) => replaced.push({ draftId, photos }),
  });
  staleRuntime.loadRecoveryEvidence({
    reviewVisible: true,
    sessionId: "session-2",
    sessionDraftId: "draft-2",
    draftId: "draft-2",
  });
  active = false;
  staleFetch.resolve([photo("stale")]);
  await staleFetch.promise;
  await Promise.resolve();

  assert.equal(replaced.length, 1);
});

function runtimeBindingsWithoutActions(): MobileReceiptRuntimeBindings {
  return {
    workflows: null,
    runBusy: async () => false,
    isCachedReview: () => false,
    hasDraft: () => false,
    media: {
      requestCameraPermission: async () => ({ granted: false }),
      chooseImage: async () => ({ canceled: true }),
      takeImage: async () => ({ canceled: true }),
    },
    fetchRecoveryPhotos: async () => [],
    isCurrentDraft: () => false,
    replaceRecoveryPhotos: () => undefined,
    reportError: (reason) => assert.fail(`Unexpected receipt runtime error: ${String(reason)}`),
  };
}
