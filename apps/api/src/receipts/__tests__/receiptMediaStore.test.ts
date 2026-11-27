import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalReceiptMediaStore } from "../receiptMediaStore.js";

test("concurrent receipt media persistence publishes one complete content-addressed file", async () => {
  const root = await mkdtemp(join(tmpdir(), "groceries-receipt-media-store-test-"));
  const bytes = Buffer.from("complete receipt media payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const firstStore = createLocalReceiptMediaStore(root);
  const secondStore = createLocalReceiptMediaStore(root);

  try {
    const [first, second] = await Promise.all([
      firstStore.persist(bytes, sha256),
      secondStore.persist(bytes, sha256),
    ]);
    assert.deepEqual(first, second);

    assert.deepEqual(await firstStore.read(first.storageKey, sha256), bytes);
    assert.deepEqual(await readdir(join(root, "sha256", sha256.slice(0, 2))), [sha256]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("receipt media persistence repairs a corrupt object at its expected hash path", async () => {
  const root = await mkdtemp(join(tmpdir(), "groceries-receipt-media-store-test-"));
  const bytes = Buffer.from("verified receipt media payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = join(root, "sha256", sha256.slice(0, 2));
  const path = join(directory, sha256);
  const store = createLocalReceiptMediaStore(root);

  try {
    await mkdir(directory, { recursive: true });
    await writeFile(path, Buffer.from("interrupted partial write"));

    const persisted = await store.persist(bytes, sha256);
    assert.equal(persisted.storageKey, `sha256/${sha256.slice(0, 2)}/${sha256}`);
    assert.deepEqual(await store.read(persisted.storageKey, sha256), bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
