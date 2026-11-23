import assert from "node:assert/strict";
import test from "node:test";
import { convertQuantity, validateConversionEdge } from "../conversion.js";
import type { QuantityConversionEdge } from "../model.js";

function edge(overrides: Partial<QuantityConversionEdge> = {}): QuantityConversionEdge {
  return {
    id: "flour-piece-g",
    fromUnit: "piece",
    toUnit: "g",
    factor: 125,
    status: "estimated",
    provenance: { kind: "user", note: "Typical roll" },
    ...overrides,
  };
}

test("metric conversions are exact and reversible", () => {
  const kilograms = convertQuantity({ value: 1500, unit: "g" }, "kg");
  assert.equal(kilograms.status, "exact");
  assert.deepEqual(kilograms.output, { value: 1.5, unit: "kg" });
  assert.equal(kilograms.path[0]?.edgeId, "metric:g:kg");

  const grams = convertQuantity({ value: 1.5, unit: "kg" }, "g");
  assert.equal(grams.status, "exact");
  assert.deepEqual(grams.output, { value: 1500, unit: "g" });
  assert.equal(grams.path[0]?.factor, 1000);
});

test("product-specific cross-dimension conversions retain path provenance", () => {
  const result = convertQuantity({ value: 2, unit: "piece" }, "kg", [edge()]);
  assert.equal(result.status, "estimated");
  assert.deepEqual(result.output, { value: 0.25, unit: "kg" });
  assert.deepEqual(result.path.map((step) => ({
    edgeId: step.edgeId,
    status: step.status,
    provenance: step.provenance,
  })), [
    { edgeId: "flour-piece-g", status: "estimated", provenance: { kind: "user", note: "Typical roll" } },
    { edgeId: "metric:g:kg", status: "exact", provenance: { kind: "metric_definition" } },
  ]);
});

test("an exact multi-step path is preferred over a shorter estimated path", () => {
  const result = convertQuantity({ value: 1, unit: "piece" }, "ml", [
    edge({ id: "direct-estimate", fromUnit: "piece", toUnit: "ml", factor: 200 }),
    edge({ id: "piece-g-exact", fromUnit: "piece", toUnit: "g", factor: 180, status: "exact" }),
    edge({ id: "g-ml-exact", fromUnit: "g", toUnit: "ml", factor: 1.1, status: "exact" }),
  ]);
  assert.equal(result.status, "exact");
  assert.ok(Math.abs((result.output?.value ?? 0) - 198) < 1e-9);
  assert.deepEqual(result.path.map((step) => step.edgeId), ["piece-g-exact", "g-ml-exact"]);
});

test("equal-cost paths resolve deterministically and cycles do not change the result", () => {
  const edges = [
    edge({ id: "z-piece-g", factor: 100, status: "exact" }),
    edge({ id: "a-piece-g", factor: 120, status: "exact" }),
    edge({ id: "g-ml-cycle", fromUnit: "g", toUnit: "ml", factor: 1, status: "exact" }),
  ];
  const forward = convertQuantity({ value: 1, unit: "piece" }, "g", edges);
  const reversed = convertQuantity({ value: 1, unit: "piece" }, "g", [...edges].reverse());
  assert.equal(forward.path[0]?.edgeId, "a-piece-g");
  assert.deepEqual(reversed, forward);
});

test("product-specific edges are reversible and reject ambiguous duplicate ids", () => {
  const reverse = convertQuantity({ value: 250, unit: "g" }, "piece", [edge()]);
  assert.equal(reverse.status, "estimated");
  assert.equal(reverse.output?.value, 2);
  assert.equal(reverse.path[0]?.factor, 1 / 125);

  assert.throws(() => convertQuantity({ value: 1, unit: "piece" }, "g", [
    edge({ id: "duplicate" }),
    edge({ id: "duplicate", factor: 150 }),
  ]), /Duplicate conversion edge id/);
});

test("missing or incomplete cross-dimension evidence remains incomplete", () => {
  const missing = convertQuantity({ value: 2, unit: "piece" }, "g");
  assert.equal(missing.status, "incomplete");
  assert.equal(missing.output, undefined);

  const knownButIncomplete = convertQuantity({ value: 2, unit: "piece" }, "g", [edge({
    id: "piece-g-incomplete",
    factor: undefined,
    status: "incomplete",
  })]);
  assert.equal(knownButIncomplete.status, "incomplete");
  assert.deepEqual(knownButIncomplete.path, []);
});

test("conversion edge validation preserves incomplete evidence without inventing a factor", () => {
  assert.doesNotThrow(() => validateConversionEdge(edge()));
  assert.doesNotThrow(() => validateConversionEdge(edge({ factor: undefined, status: "incomplete" })));
  assert.throws(() => validateConversionEdge(edge({ factor: 0 })), /positive finite factor/);
  assert.throws(() => validateConversionEdge(edge({ status: "incomplete" })), /cannot define a factor/);
  assert.throws(() => validateConversionEdge(edge({ toUnit: "piece" })), /units must differ/);
});
