import assert from "node:assert/strict";
import { edekaReceipt, kauflandReceipt } from "@groceries/testing";
import { openDatabase } from "./client.js";

const db = await openDatabase();
try {
  const tables = await db.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name`);
  const names = new Set(tables.rows.map((row) => row.table_name));
  for (const required of ["receipt_sources", "receipt_intakes", "receipt_extraction_attempts", "receipt_drafts", "receipt_line_candidates", "products", "purchases", "purchase_lines", "price_observations", "stock_lots", "stock_movements", "product_aliases", "operation_intents", "enrichment_fields", "product_conversion_edges", "product_unit_preferences", "recipe_versions", "recipe_ingredients", "recipe_substitutions", "recipe_preparations", "recipe_preparation_inputs", "recipe_preparation_evidence", "recipe_meals", "recipe_preparation_closures", "shopping_intents", "shopping_minimum_rules"]) {
    assert(names.has(required), `missing table ${required}`);
  }
  const seeded = await db.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM receipt_drafts WHERE id IN ($1,$2)",
    [edekaReceipt.id, kauflandReceipt.id],
  );
  assert.equal(Number(seeded.rows[0]?.count), 2);
  console.log(`db smoke ok via ${db.kind}: ${names.size} tables, ${seeded.rows[0]?.count} seeded fixtures`);
} finally {
  await db.close();
}
