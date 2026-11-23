import assert from "node:assert/strict";
import test from "node:test";
import type { RecoveryPhoto } from "../../../api";
import {
  startReceiptRecoveryEvidenceLoad,
  type ReceiptRecoveryEvidenceRuntime,
} from "../receiptRecoveryEvidence";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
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
    candidates: [],
  };
}

test("recovery evidence publishes only for the still-active receipt draft", async () => {
  const fetch = deferred<RecoveryPhoto[]>();
  const replaced: Array<{ draftId: string; photos: RecoveryPhoto[] }> = [];
  const runtime: ReceiptRecoveryEvidenceRuntime = {
    fetchRecoveryPhotos: () => fetch.promise,
    isCurrentDraft: () => true,
    replaceRecoveryPhotos: (draftId, photos) => replaced.push({ draftId, photos }),
    reportError: () => assert.fail("unexpected error"),
  };

  startReceiptRecoveryEvidenceLoad(runtime, { sessionId: "session-1", draftId: "draft-1" });
  fetch.resolve([photo("photo-1")]);
  await fetch.promise;
  await Promise.resolve();

  assert.deepEqual(replaced, [{ draftId: "draft-1", photos: [photo("photo-1")] }]);
});

test("recovery evidence is discarded after cleanup or receipt switch", async () => {
  const firstFetch = deferred<RecoveryPhoto[]>();
  const secondFetch = deferred<RecoveryPhoto[]>();
  const replaced: RecoveryPhoto[][] = [];
  let currentDraftId = "draft-1";
  const runtime: ReceiptRecoveryEvidenceRuntime = {
    fetchRecoveryPhotos: (draftId) => draftId === "draft-1" ? firstFetch.promise : secondFetch.promise,
    isCurrentDraft: (_sessionId, draftId) => currentDraftId === draftId,
    replaceRecoveryPhotos: (_draftId, photos) => replaced.push(photos),
    reportError: () => assert.fail("unexpected error"),
  };

  const cleanup = startReceiptRecoveryEvidenceLoad(runtime, { sessionId: "session-1", draftId: "draft-1" });
  cleanup();
  firstFetch.resolve([photo("old-photo")]);
  await firstFetch.promise;
  await Promise.resolve();

  startReceiptRecoveryEvidenceLoad(runtime, { sessionId: "session-2", draftId: "draft-2" });
  currentDraftId = "draft-3";
  secondFetch.resolve([photo("switched-photo")]);
  await secondFetch.promise;
  await Promise.resolve();

  assert.deepEqual(replaced, []);
});

test("recovery evidence errors are reported only while the same receipt remains active", async () => {
  const activeFetch = deferred<RecoveryPhoto[]>();
  const staleFetch = deferred<RecoveryPhoto[]>();
  const errors: unknown[] = [];
  let currentDraftId = "draft-1";
  const runtime: ReceiptRecoveryEvidenceRuntime = {
    fetchRecoveryPhotos: (draftId) => draftId === "draft-1" ? activeFetch.promise : staleFetch.promise,
    isCurrentDraft: (_sessionId, draftId) => currentDraftId === draftId,
    replaceRecoveryPhotos: () => assert.fail("unexpected replacement"),
    reportError: (reason) => errors.push(reason),
  };

  startReceiptRecoveryEvidenceLoad(runtime, { sessionId: "session-1", draftId: "draft-1" });
  const activeError = new Error("offline");
  activeFetch.reject(activeError);
  await activeFetch.promise.catch(() => undefined);
  await Promise.resolve();

  startReceiptRecoveryEvidenceLoad(runtime, { sessionId: "session-2", draftId: "draft-2" });
  currentDraftId = "draft-3";
  staleFetch.reject(new Error("stale failure"));
  await staleFetch.promise.catch(() => undefined);
  await Promise.resolve();

  assert.deepEqual(errors, [activeError]);
});
