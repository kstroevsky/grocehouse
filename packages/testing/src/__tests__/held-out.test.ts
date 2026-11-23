import assert from "node:assert/strict";
import test from "node:test";
import { scoreHeldOutCorpus, type HeldOutReceiptRun, type ReceiptCorpusEntry, type ReceiptCorpusManifest } from "../held-out.js";

function sha(index: number): string {
  return index.toString(16).padStart(64, "0");
}

function receipt(index: number, overrides: Partial<ReceiptCorpusEntry> = {}): ReceiptCorpusEntry {
  const lineId = `line-${index}`;
  return {
    receiptId: `receipt-${index}`,
    retailerScope: `retailer-${index % 3}`,
    split: "heldout",
    sourceKind: "real_redacted",
    sourceRef: `redacted/receipt-${index}.jpg`,
    sourceSha256: sha(index + 1),
    frozenAt: "2026-11-16T08:00:00.000Z",
    shoppingContext: index % 2 === 0 ? "repeat" : "first_time",
    eligibleStockLineIds: [lineId],
    repeatAliasEligibleLineIds: index % 2 === 0 ? [lineId] : [],
    groundTruthByLineId: { [lineId]: { identity: "known", productId: `product-${index}` } },
    ...overrides,
  };
}

function run(index: number, overrides: Partial<HeldOutReceiptRun> = {}): HeldOutReceiptRun {
  const lineId = `line-${index}`;
  return {
    receiptId: `receipt-${index}`,
    matcherRunStartedAt: "2026-11-16T09:00:00.000Z",
    matcherVersion: "test-matcher-v1",
    reviewDurationMs: 1_000 + index,
    manualActions: index % 3,
    lines: [{
      lineId,
      preselection: index % 2 === 0 ? { productId: `product-${index}`, source: "retailer_alias" } : null,
      finalProductId: `product-${index}`,
      corrections: 0,
    }],
    ...overrides,
  };
}

test("held-out gate passes only after a complete 25-receipt, 3-retailer corpus with no false preselections", () => {
  const manifest: ReceiptCorpusManifest = { version: 1, receipts: Array.from({ length: 25 }, (_, index) => receipt(index)) };
  const result = scoreHeldOutCorpus(manifest, Array.from({ length: 25 }, (_, index) => run(index)));

  assert.equal(result.gateStatus, "pass");
  assert.equal(result.corpus.heldOutReceipts, 25);
  assert.equal(result.corpus.retailers, 3);
  assert.equal(result.aggregate.eligibleStockLines, 25);
  assert.equal(result.aggregate.preselectedCount, 13);
  assert.equal(result.aggregate.correctPreselected, 13);
  assert.equal(result.aggregate.wrongPreselected, 0);
  assert.equal(result.aggregate.repeatAliasEligible, 13);
  assert.equal(result.aggregate.repeatAliasHits, 13);
  assert.equal(result.aggregate.repeatAliasHitRate, 1);
});

test("an empty real corpus keeps the gate explicitly open", () => {
  const result = scoreHeldOutCorpus({ version: 1, receipts: [] }, []);
  assert.equal(result.gateStatus, "open");
  assert.match(result.reasons.join("\n"), /25-40 receipts/);
  assert.match(result.reasons.join("\n"), /3-4 retailer scopes/);
});

test("a synthetic receipt cannot enter the held-out split", () => {
  const manifest: ReceiptCorpusManifest = {
    version: 1,
    receipts: [receipt(0, { sourceKind: "synthetic" })],
  };
  assert.throws(() => scoreHeldOutCorpus(manifest, [run(0)]), /held-out receipts must be real_redacted/);
});

test("the same source cannot cross train, development, and held-out splits", () => {
  const heldOut = receipt(0);
  const training = receipt(1, {
    split: "train",
    sourceSha256: heldOut.sourceSha256,
  });
  assert.throws(
    () => scoreHeldOutCorpus({ version: 1, receipts: [heldOut, training] }, [run(0)]),
    /sourceSha256 values across train\/development\/heldout splits must not contain duplicates/,
  );
});

test("eligibility and ground truth must be frozen before the matcher run", () => {
  const manifest: ReceiptCorpusManifest = {
    version: 1,
    receipts: [receipt(0, { frozenAt: "2026-11-16T10:00:00.000Z" })],
  };
  assert.throws(() => scoreHeldOutCorpus(manifest, [run(0)]), /matcher run started before held-out eligibility/);
});

test("wrong, unresolved, corrections, review effort, and alias outcomes are scored deterministically", () => {
  const receipts = Array.from({ length: 25 }, (_, index) => receipt(index));
  const runs = Array.from({ length: 25 }, (_, index) => run(index));
  runs[0] = run(0, {
    reviewDurationMs: 4_200,
    manualActions: 5,
    lines: [{
      lineId: "line-0",
      preselection: { productId: "wrong-product", source: "retailer_alias" },
      finalProductId: null,
      corrections: 2,
    }],
  });

  const result = scoreHeldOutCorpus({ version: 1, receipts }, runs);
  assert.equal(result.gateStatus, "fail");
  assert.equal(result.aggregate.wrongPreselected, 1);
  assert.equal(result.aggregate.unresolved, 1);
  assert.equal(result.aggregate.corrections, 2);
  assert.equal(result.aggregate.repeatAliasWrongHits, 1);
  assert.equal(result.receipts[0]?.manualActions, 5);
  assert.equal(result.receipts[0]?.reviewDurationMs, 4_200);
});

test("automatic preselection with unknown frozen identity fails the safety gate as unscorable", () => {
  const receipts = Array.from({ length: 25 }, (_, index) => receipt(index));
  receipts[0] = receipt(0, { groundTruthByLineId: { "line-0": { identity: "unknown" } } });
  const runs = Array.from({ length: 25 }, (_, index) => run(index));

  const result = scoreHeldOutCorpus({ version: 1, receipts }, runs);
  assert.equal(result.gateStatus, "fail");
  assert.equal(result.aggregate.unscorablePreselected, 1);
  assert.match(result.reasons.join("\n"), /lack independently frozen ground truth/);
});
