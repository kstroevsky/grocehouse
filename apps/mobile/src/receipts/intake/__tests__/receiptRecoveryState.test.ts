import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRecoveryPhotoForDraft,
  isActiveReceiptDraft,
  isActiveReceiptSession,
  replaceDraftForActiveDraft,
  replaceRecoveryPhotosForDraft,
} from "../receiptRecoveryState";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

test("receipt results are accepted only for the active session and draft", () => {
  assert.equal(isActiveReceiptSession("session-a", "session-a"), true);
  assert.equal(isActiveReceiptSession("session-b", "session-a"), false);
  assert.equal(isActiveReceiptSession(null, "session-a"), false);

  assert.equal(isActiveReceiptDraft("session-a", "draft-a", "session-a", "draft-a"), true);
  assert.equal(isActiveReceiptDraft("session-b", "draft-a", "session-a", "draft-a"), false);
  assert.equal(isActiveReceiptDraft("session-a", "draft-b", "session-a", "draft-a"), false);
  assert.equal(isActiveReceiptDraft("session-a", null, "session-a", "draft-a"), false);
});

test("late receipt draft results cannot replace a different or cleared active draft", () => {
  const current = { id: "draft-b", revision: 3 };
  const stale = { id: "draft-a", revision: 4 };
  const updated = { id: "draft-b", revision: 4 };

  assert.strictEqual(replaceDraftForActiveDraft("draft-b", current, stale), current);
  assert.strictEqual(replaceDraftForActiveDraft(null, current, current), current);
  assert.strictEqual(replaceDraftForActiveDraft("draft-b", null, updated), null);
  assert.deepEqual(replaceDraftForActiveDraft("draft-b", current, updated), updated);
});

test("a lookup that resolves after switching receipt sessions cannot replace the active draft", async () => {
  const lookup = deferred<{ id: string; revision: number }>();
  let activeSessionId: string | null = "session-a";
  let activeDraftId: string | null = "draft-a";
  let currentDraft: { id: string; revision: number } | null = { id: "draft-a", revision: 1 };

  const applyingLookup = lookup.promise.then((result) => {
    if (!isActiveReceiptDraft(activeSessionId, activeDraftId, "session-a", "draft-a")) return;
    currentDraft = replaceDraftForActiveDraft(activeDraftId, currentDraft, result);
  });

  activeSessionId = "session-b";
  activeDraftId = "draft-b";
  currentDraft = { id: "draft-b", revision: 2 };
  const activeDraft = currentDraft;
  lookup.resolve({ id: "draft-a", revision: 3 });
  await applyingLookup;

  assert.strictEqual(currentDraft, activeDraft);
  assert.deepEqual(currentDraft, { id: "draft-b", revision: 2 });
});

test("recovery mutations replace photos only while their receipt draft is active", () => {
  const current = [{ clientPhotoId: "photo-current" }];
  const result = [{ clientPhotoId: "photo-updated" }];

  assert.deepEqual(replaceRecoveryPhotosForDraft("draft-a", "draft-a", current, result), result);
  assert.strictEqual(replaceRecoveryPhotosForDraft("draft-b", "draft-a", current, result), current);
  assert.strictEqual(replaceRecoveryPhotosForDraft(null, "draft-a", current, result), current);
});

test("recovery evidence fetched before a draft switch cannot replace the new draft's photos", async () => {
  const response = deferred<{ clientPhotoId: string }[]>();
  let activeDraftId: string | null = "draft-a";
  let currentPhotos = [{ clientPhotoId: "draft-a-photo" }];

  const applyingResponse = response.promise.then((photos) => {
    currentPhotos = replaceRecoveryPhotosForDraft(activeDraftId, "draft-a", currentPhotos, photos);
  });

  activeDraftId = "draft-b";
  currentPhotos = [{ clientPhotoId: "draft-b-photo" }];
  const activePhotos = currentPhotos;
  response.resolve([{ clientPhotoId: "late-draft-a-photo" }]);
  await applyingResponse;

  assert.strictEqual(currentPhotos, activePhotos);
  assert.deepEqual(currentPhotos, [{ clientPhotoId: "draft-b-photo" }]);
});

test("recovery uploads update only their active draft and replace duplicate photo IDs", () => {
  const existing = [
    { clientPhotoId: "photo-one", status: "old" },
    { clientPhotoId: "photo-two", status: "kept" },
  ];
  const uploaded = { clientPhotoId: "photo-one", status: "uploaded" };

  assert.deepEqual(appendRecoveryPhotoForDraft("draft-a", "draft-a", existing, uploaded), [
    existing[1],
    uploaded,
  ]);
  assert.strictEqual(appendRecoveryPhotoForDraft("draft-b", "draft-a", existing, uploaded), existing);
});

test("a late upload after cancellation cannot repopulate cleared recovery photos", () => {
  const existing: { clientPhotoId: string }[] = [];
  const uploaded = { clientPhotoId: "photo-late" };
  const afterCancellation = appendRecoveryPhotoForDraft(null, "draft-a", existing, uploaded);

  assert.strictEqual(afterCancellation, existing);
  assert.deepEqual(afterCancellation, []);
});

test("repeated replay of the same recovery photo is idempotent", () => {
  const original = [{ clientPhotoId: "photo-one", status: "pending" }];
  const uploaded = { clientPhotoId: "photo-one", status: "uploaded" };
  const firstReplay = appendRecoveryPhotoForDraft("draft-a", "draft-a", original, uploaded);
  const secondReplay = appendRecoveryPhotoForDraft("draft-a", "draft-a", firstReplay, uploaded);

  assert.deepEqual(secondReplay, [uploaded]);
});

test("older same-draft revisions cannot overwrite quantity edits or confirmed state", () => {
  const current = { id: "draft-a", reviewRevision: 4, productMatchRevision: 5, status: "review" };
  assert.strictEqual(replaceDraftForActiveDraft(current.id, current, { ...current, reviewRevision: 3 }), current);
  assert.strictEqual(replaceDraftForActiveDraft(current.id, current, { ...current, productMatchRevision: 4 }), current);
  const confirmed = { ...current, status: "confirmed" };
  assert.strictEqual(replaceDraftForActiveDraft(current.id, confirmed, current), confirmed);
  const latest = { ...current, reviewRevision: 5, productMatchRevision: 6 };
  assert.strictEqual(replaceDraftForActiveDraft(current.id, current, latest), latest);
});
