import assert from "node:assert/strict";
import test from "node:test";
import { packageDeclarations, parsePackageLabel, purchasedPackTotal } from "../packageQuantity.js";

test("pack structure remains distinct from total-only evidence", () => {
  const pack = parsePackageLabel("6 × 90 g");
  assert.deepEqual(pack, {
    text: "6 × 90 g", count: 6, each: { value: 90, unit: "g" },
    total: { value: 540, unit: "g" }, dimension: "mass",
  });
  assert.equal(parsePackageLabel("540 g")?.count, undefined);
  assert.equal(parsePackageLabel("1 x 540 g")?.count, 1);
  assert.equal(parsePackageLabel("2 × 3 × 90 g"), undefined);
  assert.equal(parsePackageLabel("150 g + 50 g"), undefined);
  assert.equal(parsePackageLabel("12 servings"), undefined);
});

test("only whole purchased pack counts can propose a measured total", () => {
  const pack = { value: 540, unit: "g" as const };
  assert.deepEqual(purchasedPackTotal({ value: 2, unit: "piece" }, pack), { value: 1080, unit: "g" });
  assert.deepEqual(purchasedPackTotal({ value: 2, unit: "piece" }, parsePackageLabel("3x0,33 l")!.total),
    { value: 1980, unit: "ml" });
  assert.equal(purchasedPackTotal({ value: 1080, unit: "g" }, pack), undefined);
  assert.equal(purchasedPackTotal({ value: 1.5, unit: "piece" }, pack), undefined);
  assert.equal(purchasedPackTotal({ value: 2, unit: "piece" }, { value: 6, unit: "piece" }), undefined);
});

test("explicit drained weight and serving count never stand in for net content", () => {
  const can = packageDeclarations("Netto 0,4 kg; Abtropfgewicht: 240 g; 3 Portionen");
  assert.deepEqual(can.net?.total, { value: 0.4, unit: "kg" });
  assert.deepEqual(can.drained, { value: 240, unit: "g" });
  assert.equal(can.servings, 3);
  assert.equal(can.net?.count, undefined);
  assert.equal(packageDeclarations("400 g (240 g drained)").drained?.value, 240);
  assert.equal(packageDeclarations("400 g, drained weight 500 g").review, "drained_exceeds_net");
  assert.equal(packageDeclarations("Drained weight 240 g").net, undefined);
  assert.equal(packageDeclarations("12 servings").net, undefined);
  assert.equal(packageDeclarations("2 servings; 3 servings").review, "ambiguous");
  assert.equal(packageDeclarations("400 g; 250 g").net, undefined);
  assert.equal(packageDeclarations("400 g; drained 250 ml").net, undefined);
});
