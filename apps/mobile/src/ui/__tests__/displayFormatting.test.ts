import assert from "node:assert/strict";
import test from "node:test";
import type { PriceHistoryItem } from "../../api";
import { euro, formatProductValue, isUnresolvedProductId, paidPriceComparisons, paidPriceChangeLabels, paidUnitPrice, paidUnitPriceLabel, priceBasisLabel, quantity } from "../displayFormatting";

function priceWithBasis(basis: PriceHistoryItem["basis"]): PriceHistoryItem {
  return {
    id: "price-1",
    purchaseLineId: "line-1",
    productId: "product-1",
    displayName: "Milk",
    rawText: "MILK",
    storeName: "Store",
    observedAt: "2026-11-22T12:00:00.000Z",
    paidMinor: 199,
    currency: "EUR",
    basis,
  };
}

test("receipt and inventory display formatting preserves existing locale and quantity output", () => {
  assert.equal(euro(1234), "12,34 €");
  assert.equal(quantity(2, "piece"), "2×");
  assert.equal(quantity(1.5, "kg"), "1.5 kg");
  assert.equal(quantity(4.418, "kg"), "4.418 kg");
  assert.equal(quantity(0.001, "kg"), "0.001 kg");
});

test("unresolved product ids preserve OCR and fixture placeholders", () => {
  assert.equal(isUnresolvedProductId(), true);
  assert.equal(isUnresolvedProductId("ocr:milk"), true);
  assert.equal(isUnresolvedProductId("fixture:milk"), true);
  assert.equal(isUnresolvedProductId("product-1"), false);
});

test("product field values preserve readable scalar and structured rendering", () => {
  assert.equal(formatProductValue(null), "Unknown");
  assert.equal(formatProductValue("organic"), "organic");
  assert.equal(formatProductValue(3), "3");
  assert.equal(formatProductValue({ source: "label" }), '{\n  "source": "label"\n}');
});

test("price history basis labels preserve package, piece, and normalized quantity wording", () => {
  const paid = { minor: 199, currency: "EUR" as const };
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "line", paid })), "receipt line");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "package", paid, packages: 2 })), "2 packages");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "piece", paid, pieces: 1 })), "1 piece");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "mass", paid, quantity: { value: 750, unit: "g" } })), "750 g");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "volume", paid, quantity: { value: 500, unit: "ml" } })), "500 ml");
});

function observedPrice(basis: PriceHistoryItem["basis"], paidMinor = basis.paid.minor): PriceHistoryItem {
  return {
    ...priceWithBasis(basis),
    paidMinor,
  };
}

test("unit-price display normalizes recorded piece, mass, and volume quantities", () => {
  const cases: Array<[PriceHistoryItem["basis"], RegExp]> = [
    [{ kind: "piece", paid: { minor: 100, currency: "EUR" }, pieces: 3 }, /^≈0,33.*€ \/ piece$/],
    [{ kind: "mass", paid: { minor: 250, currency: "EUR" }, quantity: { value: 500, unit: "g" } }, /^5,00.*€ \/ kg$/],
    [{ kind: "mass", paid: { minor: 600, currency: "EUR" }, quantity: { value: 0.75, unit: "kg" } }, /^8,00.*€ \/ kg$/],
    [{ kind: "volume", paid: { minor: 300, currency: "EUR" }, quantity: { value: 750, unit: "ml" } }, /^4,00.*€ \/ l$/],
    [{ kind: "volume", paid: { minor: 300, currency: "EUR" }, quantity: { value: 1.5, unit: "l" } }, /^2,00.*€ \/ l$/],
  ];
  for (const [basis, expected] of cases) {
    assert.match(paidUnitPriceLabel(observedPrice(basis)) ?? "", expected);
  }
});

test("unit price requires valid comparable evidence from the original paid basis", () => {
  const paid = { minor: 250, currency: "EUR" as const };
  const invalid: PriceHistoryItem[] = [
    observedPrice({ kind: "line", paid }),
    observedPrice({ kind: "package", paid, packages: 2 }),
    observedPrice({ kind: "piece", paid, pieces: 0 }),
    observedPrice({ kind: "piece", paid: { ...paid, minor: 2.5 }, pieces: 1 }),
    observedPrice({ kind: "piece", paid: { ...paid, minor: -25 }, pieces: 1 }),
    { ...observedPrice({ kind: "piece", paid: { ...paid, currency: "USD" as "EUR" }, pieces: 1 }), currency: "USD" as "EUR" },
    observedPrice({ kind: "piece", paid, pieces: -2 }),
    observedPrice({ kind: "mass", paid, quantity: { value: -1, unit: "g" } }),
    observedPrice({ kind: "mass", paid, quantity: { value: 1, unit: "ml" } }),
    observedPrice({ kind: "volume", paid, quantity: { value: Number.NaN, unit: "ml" } }),
    observedPrice({ kind: "volume", paid, quantity: { value: Number.POSITIVE_INFINITY, unit: "l" } }),
    observedPrice({ kind: "piece", paid, pieces: 1 }, 200),
    observedPrice({ kind: "piece", paid, pieces: 1 }, -1),
    { ...observedPrice({ kind: "piece", paid, pieces: 1 }), currency: "USD" as PriceHistoryItem["currency"] },
  ];
  for (const item of invalid) assert.equal(paidUnitPriceLabel(item), null);
  assert.match(paidUnitPriceLabel(observedPrice({
    kind: "piece", paid: { minor: 0, currency: "EUR" }, pieces: 1,
  })) ?? "", /^0,00.*€ \/ piece$/);
});

function historyPrice(
  id: string, observedAt: string, basis: PriceHistoryItem["basis"],
  productId = "product-milk", storeName = "Market A",
): PriceHistoryItem {
  return { ...observedPrice(basis), id, purchaseLineId: `line-${id}`, observedAt, productId, storeName };
}

test("historical price changes use the nearest earlier same-product, same-store, compatible basis", () => {
  const mass = (minor: number, value: number, unit: "g" | "kg" = "kg"): PriceHistoryItem["basis"] => ({
    kind: "mass", paid: { minor, currency: "EUR" }, quantity: { value, unit },
  });
  const old = historyPrice("old", "2026-10-01T10:00:00Z", mass(100, 250, "g")); // EUR 4/kg
  const middle = historyPrice("middle", "2026-11-01T10:00:00Z", mass(450, 1)); // EUR 4.50/kg
  const latest = historyPrice("latest", "2026-12-01T10:00:00Z", mass(250, 500, "g")); // EUR 5/kg
  const changes = paidPriceChangeLabels([latest, old, middle]);
  assert.match(changes.get("latest") ?? "", /2026-11-01.*4,50.*€ \/ kg.*\+11,1%$/);
  assert.match(changes.get("middle") ?? "", /2026-10-01.*4,00.*€ \/ kg.*\+12,5%$/);
  assert.equal(changes.has("old"), false);

  const cheaper = historyPrice("cheaper", "2026-12-02T10:00:00Z", mass(200, 500, "g"));
  assert.match(paidPriceChangeLabels([cheaper, latest]).get("cheaper") ?? "", /−20,0%$/);
});

/** Straightforward independent reference for equivalence to the original scan. */
function referencePriceChangeLabels(prices: readonly PriceHistoryItem[]): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const current of prices) {
    if (isUnresolvedProductId(current.productId) || !current.storeName.trim()) continue;
    const currentPrice = paidUnitPrice(current);
    const currentTime = Date.parse(current.observedAt);
    if (!currentPrice || !Number.isFinite(currentTime)) continue;
    let previous: PriceHistoryItem | undefined;
    let previousTime = Number.NEGATIVE_INFINITY;
    let previousPrice = 0;
    for (const candidate of prices) {
      if (candidate.id === current.id || candidate.purchaseLineId === current.purchaseLineId
        || candidate.productId !== current.productId || candidate.storeName !== current.storeName) continue;
      const time = Date.parse(candidate.observedAt);
      if (!Number.isFinite(time) || time >= currentTime || time < previousTime) continue;
      const price = paidUnitPrice(candidate);
      if (!price || price.unit !== currentPrice.unit) continue;
      if (time === previousTime && previous && candidate.id < previous.id) continue;
      previous = candidate;
      previousTime = time;
      previousPrice = price.minorPerUnit;
    }
    if (!previous) continue;
    const earlierLabel = paidUnitPriceLabel(previous);
    if (!earlierLabel) continue;
    let change = "";
    if (previousPrice > 0) {
      const percent = ((currentPrice.minorPerUnit / previousPrice) - 1) * 100;
      if (Number.isFinite(percent)) {
        if (percent === 0) change = " · unchanged";
        else if (Math.abs(percent) < 0.05) change = ` · less than 0.1% ${percent > 0 ? "higher" : "lower"}`;
        else change = ` · ${percent > 0 ? "+" : "−"}${new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(percent))}%`;
      }
    }
    labels.set(current.id, `Earlier with matching store name · ${previous.observedAt.slice(0, 10)} · ${earlierLabel}${change}`);
  }
  return labels;
}

test("paginated comparisons match the original scan for unsorted, tied, repeated-line and invalid observations", () => {
  const prices = Array.from({ length: 460 }, (_, index) => {
    const paid = index % 29 === 0 ? 0 : 10000 + index;
    const basisPaid = { minor: paid, currency: "EUR" as const };
    const basis: PriceHistoryItem["basis"] = index % 7 === 0
      ? { kind: "mass", paid: basisPaid, quantity: { value: 500, unit: "g" } }
      : index % 7 === 1
        ? { kind: "volume", paid: basisPaid, quantity: { value: 0.5, unit: "l" } }
        : index % 7 === 2
          ? { kind: "package", paid: basisPaid, packages: 2 }
          : { kind: "piece", paid: basisPaid, pieces: index % 47 === 0 ? 0 : 1 };
    return {
      ...historyPrice(index % 53 === 0 ? "reused-id" : `price-${index}`,
        index % 61 === 0 ? "invalid timestamp" : new Date(Date.UTC(2026, 0, 1) + Math.floor(index / 4) * 60000).toISOString(),
        basis, index % 23 === 0 ? "ocr:unknown" : `product-${index % 3}`,
        index % 13 === 0 ? "" : `Market ${index % 2}`),
      purchaseLineId: `line-${index % 19}`,
      paidMinor: index % 43 === 0 ? paid + 1 : paid,
    };
  });
  // Reverse chronology and create ties for the duplicate-ID fallback path.
  const shuffled = prices.slice().sort((a, b) => b.id.localeCompare(a.id));
  assert.deepEqual([...paidPriceChangeLabels(shuffled)], [...referencePriceChangeLabels(shuffled)]);
});

test("equal timestamps prefer greatest ID and a repeated purchase line falls back to another line", () => {
  const piece = (minor: number): PriceHistoryItem["basis"] => ({
    kind: "piece", paid: { minor, currency: "EUR" }, pieces: 1,
  });
  const older = "2026-10-01T10:00:00Z";
  const tied = "2026-11-01T10:00:00Z";
  const now = "2026-12-01T10:00:00Z";
  const prices = [
    { ...historyPrice("new", now, piece(300)), purchaseLineId: "same-line" },
    historyPrice("id-a", tied, piece(150)),
    { ...historyPrice("id-z", tied, piece(200)), purchaseLineId: "same-line" },
    { ...historyPrice("id-m", tied, piece(250)), purchaseLineId: "same-line" },
    historyPrice("id-old", older, piece(100)),
  ];
  const changes = paidPriceChangeLabels(prices);
  assert.match(changes.get("new") ?? "", /1,50.*€ \/ piece.*\+100,0%$/);
  assert.deepEqual([...changes], [...referencePriceChangeLabels(prices)]);

  // A duplicated ID may hide the latest other-line observation. Preserve
  // the original scan's ID exclusion even for such malformed input.
  const duplicates = [
    historyPrice("same-id", now, piece(300)),
    historyPrice("same-id", tied, piece(150)),
    historyPrice("fallback", older, piece(100)),
  ];
  assert.deepEqual([...paidPriceChangeLabels(duplicates)], [...referencePriceChangeLabels(duplicates)]);
});

test("historical comparisons remain usable with many loaded price pages", () => {
  const prices = Array.from({ length: 12000 }, (_, index) => historyPrice(
    `price-${index}`, new Date(Date.UTC(2026, 0, 1) + index * 60000).toISOString(),
    { kind: "piece", paid: { minor: 100 + (index % 50), currency: "EUR" }, pieces: 1 },
    `product-${index % 4}`, "Market A",
  ));
  const changes = paidPriceChangeLabels(prices.slice().reverse());
  assert.equal(changes.size, prices.length - 4);
  assert.match(changes.get("price-11999") ?? "", /Earlier with matching store name.*€ \/ piece/);
  assert.equal(changes.has("price-0"), false);
});

test("historical price comparison refuses different product, store, dimension and time evidence", () => {
  const piece = (minor: number): PriceHistoryItem["basis"] => ({
    kind: "piece", paid: { minor, currency: "EUR" }, pieces: 1,
  });
  const now = "2026-12-01T10:00:00Z";
  const earlier = "2026-11-01T10:00:00Z";
  const current = historyPrice("current", now, piece(300));
  const incompatible = [
    historyPrice("different-product", earlier, piece(100), "product-other"),
    historyPrice("different-store", earlier, piece(100), "product-milk", "Market B"),
    historyPrice("same-time", now, piece(100)),
    historyPrice("no-basis", earlier, { kind: "package", paid: { minor: 100, currency: "EUR" }, packages: 1 }),
    historyPrice("other-unit", earlier, { kind: "mass", paid: { minor: 100, currency: "EUR" }, quantity: { value: 1, unit: "kg" } }),
    historyPrice("invalid-date", "invalid", piece(100)),
  ];
  assert.equal(paidPriceChangeLabels([current, ...incompatible]).has("current"), false);
  assert.equal(paidPriceChangeLabels([current]).has("current"), false);
  assert.equal(paidPriceChangeLabels([current, historyPrice("previous", earlier, piece(100), "ocr:unresolved")]).has("current"), false);
  assert.equal(paidPriceChangeLabels([historyPrice("uncertain", now, piece(300), "fixture:unknown"), historyPrice("previous", earlier, piece(100), "fixture:unknown")]).size, 0);

  const free = historyPrice("free", earlier, piece(0));
  const fromFree = paidPriceChangeLabels([current, free]).get("current") ?? "";
  assert.match(fromFree, /2026-11-01.*0,00.*€ \/ piece$/);
  assert.doesNotMatch(fromFree, /%/);
});

test("historical price changes distinguish unchanged and sub-tenth-percent differences", () => {
  const piece = (minor: number): PriceHistoryItem["basis"] => ({
    kind: "piece", paid: { minor, currency: "EUR" }, pieces: 1,
  });
  const old = historyPrice("old", "2026-10-01T10:00:00Z", piece(100000));
  const equal = historyPrice("equal", "2026-11-01T10:00:00Z", piece(100000));
  const slightlyHigher = historyPrice("slightly-higher", "2026-12-01T10:00:00Z", piece(100001));
  const labels = paidPriceChangeLabels([slightlyHigher, equal, old]);
  assert.match(labels.get("equal") ?? "", /unchanged$/);
  assert.match(labels.get("slightly-higher") ?? "", /less than 0\.1% higher$/);
});

test("a measured multipack total gives the same paid unit price in grams and kilograms", () => {
  const paid = { minor: 486, currency: "EUR" as const };
  for (const amount of [{ value: 1080, unit: "g" }, { value: 1.08, unit: "kg" }] as const) {
    const item = { ...priceWithBasis({ kind: "mass", paid, quantity: amount }), paidMinor: 486 };
    assert.deepEqual(paidUnitPrice(item), { minorPerUnit: 450, unit: "kg" });
  }
});

test("the increase filter never promotes an arbitrary tied observation or zero baseline", () => {
  const piece = (id: string, day: number, minor: number) => historyPrice(id,
    `2026-11-0${day}T10:00:00Z`, { kind: "piece", paid: { minor, currency: "EUR" }, pieces: 1 });
  const latest = piece("latest", 3, 125);
  const cheaper = piece("z", 2, 100);
  const dearer = piece("a", 2, 200);
  assert.deepEqual([...paidPriceComparisons([latest, cheaper, dearer, piece("start", 1, 50)]).increases], []);
  assert.deepEqual([...paidPriceComparisons([latest, piece("free", 1, 0)]).increases], []);
  assert.deepEqual([...paidPriceComparisons([latest, cheaper, piece("same", 2, 100)]).increases], ["latest"]);
});
