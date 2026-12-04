import assert from "node:assert/strict";
import test from "node:test";
import type { PendingRecoveryUpload, ReceiptImageAsset } from "../receiptIntakeWorkflow";
import { createReceiptMediaActions, type ReceiptMediaActionsRuntime } from "../receiptMediaActions";

const asset: ReceiptImageAsset = { uri: "file:///receipt.jpg", fileName: "receipt.jpg" };

function runtime(overrides: Partial<ReceiptMediaActionsRuntime> = {}) {
  const calls: string[] = [];
  const base: ReceiptMediaActionsRuntime = {
    runBusy: async (work) => {
      calls.push("busy");
      await work();
      return true;
    },
    hasDraft: () => true,
    requestCameraPermission: async () => ({ granted: true }),
    chooseImage: async () => ({ canceled: false, assets: [asset] }),
    takeImage: async () => ({ canceled: false, assets: [asset] }),
    intake: {
      startReceiptSession: async (selected) => {
        calls.push(`start:${selected.uri}`);
      },
      restoreReceiptSource: async (selected) => {
        calls.push(`restore:${selected.uri}`);
      },
      enqueueRecoveryUpload: async (selected) => {
        calls.push(`recovery:${selected.uri}`);
      },
      submitRecoveryUpload: async (upload) => {
        calls.push(`retry:${upload.operationId}`);
      },
      submitManualPurchase: async () => { throw new Error("Unexpected manual purchase"); },
      retryManualPurchase: async () => { throw new Error("Unexpected manual retry"); },
      checkManualRecovery: async () => { throw new Error("Unexpected recovery status lookup"); },
      analyzeReceipt: async () => {
        calls.push("analyze");
      },
    },
  };
  return { calls, runtime: { ...base, ...overrides } };
}

test("library receipt selection starts intake and cancellation is a no-op", async () => {
  const selected = runtime();
  assert.equal(await createReceiptMediaActions(selected.runtime).chooseReceipt(), true);
  assert.deepEqual(selected.calls, ["busy", "start:file:///receipt.jpg"]);

  const canceled = runtime({ chooseImage: async () => ({ canceled: true }) });
  assert.equal(await createReceiptMediaActions(canceled.runtime).chooseReceipt(), true);
  assert.deepEqual(canceled.calls, ["busy"]);
});

test("receipt camera permission denial preserves the user-facing error and does not launch camera", async () => {
  const denied = runtime({
    requestCameraPermission: async () => ({ granted: false }),
    takeImage: async () => {
      throw new Error("camera should not launch");
    },
  });

  await assert.rejects(
    () => createReceiptMediaActions(denied.runtime).takeReceipt(),
    /Camera permission is required to take a receipt photo\./,
  );
  assert.deepEqual(denied.calls, ["busy"]);
});

test("camera cancellation does not create a receipt session", async () => {
  const canceled = runtime({ takeImage: async () => ({ canceled: true }) });
  assert.equal(await createReceiptMediaActions(canceled.runtime).takeReceipt(), true);
  assert.deepEqual(canceled.calls, ["busy"]);
});

test("receipt source replacement uses the shared busy wrapper", async () => {
  const selected = runtime();
  assert.equal(await createReceiptMediaActions(selected.runtime).chooseReceiptReplacement(), true);
  assert.deepEqual(selected.calls, ["busy", "restore:file:///receipt.jpg"]);
});

test("recovery media requires an active draft before opening a picker", async () => {
  const missingDraft = runtime({
    hasDraft: () => false,
    chooseImage: async () => {
      throw new Error("picker should not launch");
    },
    takeImage: async () => {
      throw new Error("camera should not launch");
    },
  });
  const actions = createReceiptMediaActions(missingDraft.runtime);

  assert.equal(await actions.chooseRecoveryPhoto(), false);
  assert.equal(await actions.takeRecoveryPhoto(), false);
  assert.deepEqual(missingDraft.calls, []);
});

test("recovery library selection uploads media and cancellation is a no-op", async () => {
  const selected = runtime();
  assert.equal(await createReceiptMediaActions(selected.runtime).chooseRecoveryPhoto(), true);
  assert.deepEqual(selected.calls, ["busy", "recovery:file:///receipt.jpg"]);

  const canceled = runtime({ chooseImage: async () => ({ canceled: true }) });
  assert.equal(await createReceiptMediaActions(canceled.runtime).chooseRecoveryPhoto(), true);
  assert.deepEqual(canceled.calls, ["busy"]);
});

test("recovery camera uses its package-photo permission error and uploads selected media", async () => {
  const denied = runtime({ requestCameraPermission: async () => ({ granted: false }) });
  await assert.rejects(
    () => createReceiptMediaActions(denied.runtime).takeRecoveryPhoto(),
    /Camera permission is required to take a package photo\./,
  );

  const selected = runtime();
  assert.equal(await createReceiptMediaActions(selected.runtime).takeRecoveryPhoto(), true);
  assert.deepEqual(selected.calls, ["busy", "recovery:file:///receipt.jpg"]);
});

test("recovery retry and receipt analysis preserve the shared busy wrapper", async () => {
  const state = runtime();
  const actions = createReceiptMediaActions(state.runtime);
  const upload: PendingRecoveryUpload = {
    operationId: "recovery-photo-1",
    draftId: "draft-1",
    photoId: "photo-1",
    uri: "file:///retained.jpg",
    originalName: "retained.jpg",
    state: "pending",
  };

  assert.equal(await actions.submitRecoveryUpload(upload), true);
  assert.equal(await actions.analyzeReceipt(), true);
  assert.deepEqual(state.calls, ["busy", "retry:recovery-photo-1", "busy", "analyze"]);
});
