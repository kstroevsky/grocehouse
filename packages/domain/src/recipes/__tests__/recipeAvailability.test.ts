import assert from "node:assert/strict";
import test from "node:test";
import type { RecipeDemandResult } from "../recipe.js";
import { deriveRecipeAvailability } from "../recipeAvailability.js";

function demand(args: {
  productId: string;
  path: string;
  value: number;
  unit: "piece" | "g" | "kg" | "ml" | "l";
  status?: "exact" | "estimated" | "incomplete";
}): RecipeDemandResult["demands"][number] {
  const status = args.status ?? "exact";
  return {
    ingredientPath: [args.path],
    productId: args.productId,
    requested: { value: args.value, unit: args.unit },
    conversion: {
      status,
      input: { value: args.value, unit: args.unit },
      ...(status === "incomplete" ? {} : { output: { value: args.value, unit: args.unit } }),
      path: [],
    },
    status,
    selection: "recipe",
  };
}

test("recipe availability converts current lots into the demand unit with provenance", () => {
  const result = deriveRecipeAvailability({
    demand: { status: "exact", demands: [demand({ productId: "flour", path: "flour", value: 0.5, unit: "kg" })], issues: [] },
    lots: [{
      lotId: "lot-flour",
      productId: "flour",
      remaining: { value: 750, unit: "g", dimension: "mass" },
    }],
  });

  assert.equal(result.status, "exact");
  assert.deepEqual(result.demands[0]?.available, { value: 0.75, unit: "kg" });
  assert.deepEqual(result.demands[0]?.missing, { value: 0, unit: "kg" });
  assert.equal(result.demands[0]?.candidateLots[0]?.conversion.path[0]?.edgeId, "metric:g:kg");
});

test("repeated ingredients share the same stock pool instead of double-counting it", () => {
  const result = deriveRecipeAvailability({
    demand: {
      status: "exact",
      demands: [
        demand({ productId: "milk", path: "sauce", value: 400, unit: "ml" }),
        demand({ productId: "milk", path: "dough", value: 300, unit: "ml" }),
      ],
      issues: [],
    },
    lots: [{
      lotId: "lot-milk",
      productId: "milk",
      remaining: { value: 500, unit: "ml", dimension: "volume" },
    }],
  });

  assert.deepEqual(result.demands[0]?.missing, { value: 0, unit: "ml" });
  assert.deepEqual(result.demands[1]?.available, { value: 100, unit: "ml" });
  assert.deepEqual(result.demands[1]?.missing, { value: 200, unit: "ml" });
});

test("estimated product-specific conversions propagate into availability status", () => {
  const result = deriveRecipeAvailability({
    demand: { status: "exact", demands: [demand({ productId: "yogurt", path: "yogurt", value: 200, unit: "g" })], issues: [] },
    lots: [{
      lotId: "lot-yogurt",
      productId: "yogurt",
      remaining: { value: 1, unit: "piece", dimension: "count" },
    }],
    conversionEdgesForProduct: () => [{
      id: "yogurt-cup-weight",
      fromUnit: "piece",
      toUnit: "g",
      factor: 250,
      status: "estimated",
      provenance: { kind: "package_label", reference: "250 g cup" },
    }],
  });

  assert.equal(result.demands[0]?.status, "estimated");
  assert.deepEqual(result.demands[0]?.available, { value: 250, unit: "g" });
  assert.equal(result.demands[0]?.candidateLots[0]?.conversion.path[0]?.provenance.reference, "250 g cup");
});

test("unknown lot conversions keep an unresolved shortage incomplete", () => {
  const result = deriveRecipeAvailability({
    demand: { status: "exact", demands: [demand({ productId: "lemons", path: "lemon", value: 100, unit: "ml" })], issues: [] },
    lots: [
      {
        lotId: "lot-juice",
        productId: "lemons",
        remaining: { value: 40, unit: "ml", dimension: "volume" },
      },
      {
        lotId: "lot-whole-lemon",
        productId: "lemons",
        remaining: { value: 2, unit: "piece", dimension: "count" },
      },
    ],
  });

  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.demands[0]?.available, { value: 40, unit: "ml" });
  assert.equal(result.demands[0]?.missing, null);
  assert.deepEqual(result.demands[0]?.conversionGapLotIds, ["lot-whole-lemon"]);
});

test("lot order is invariant across all permutations, including mixed or absent date kinds", () => {
  const lots = ["a", "b", "c"].map(lotId => ({
    lotId, productId: "milk", remaining: { value: 100, unit: "ml" as const, dimension: "volume" as const },
  }));
  const request = { status: "exact" as const, demands: [demand({ productId: "milk", path: "milk", value: 100, unit: "ml" })], issues: [] };
  for (const kind of ["use_by", "best_before"] as const) {
    const dated = [lots[0]!, { ...lots[1]!, priorityDate: { kind, date: "2030-01-03" } },
      { ...lots[2]!, priorityDate: { kind: "use_by" as const, date: "2030-01-01" } }];
    for (const order of ["012", "021", "102", "120", "201", "210"]) {
      const result = deriveRecipeAvailability({ demand: request, lots: [...order].map(i => dated[Number(i)]!) });
      assert.deepEqual(result.demands[0]!.candidateLots.map(lot => lot.lotId),
        kind === "use_by" ? ["c", "b", "a"] : ["a", "b", "c"]);
    }
  }
  const checked = deriveRecipeAvailability({ demand: request, lots: [
    { ...lots[0]!, checkDate: true }, { ...lots[1]!, remaining: { ...lots[1]!.remaining, value: 25 } },
    { ...lots[2]!, useSoon: true, remaining: { ...lots[2]!.remaining, value: 50 } },
  ] }).demands[0]!;
  assert.deepEqual(checked.candidateLots.map(lot => lot.lotId), ["c", "b", "a"]);
  assert.equal(checked.available.value, 75);
  assert.equal(checked.missing, null);
});
