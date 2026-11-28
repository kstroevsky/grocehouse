import { edekaReceipt, kauflandReceipt } from "@groceries/testing";
import { openDatabase } from "./client.js";

const db = await openDatabase();
try {
  for (const fixture of [edekaReceipt, kauflandReceipt]) {
    await db.query(
      `INSERT INTO receipt_sources (id, kind, original_name, sha256, created_at)
       VALUES ($1, 'fixture', $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [`source:${fixture.id}`, `${fixture.id}.json`, `fixture:${fixture.id}`, fixture.purchasedAt],
    );
    await db.query(
      `INSERT INTO receipt_drafts (id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'reviewed')
       ON CONFLICT (id) DO NOTHING`,
      [fixture.id, `source:${fixture.id}`, fixture.storeName, fixture.purchasedAt, fixture.currency, fixture.printedTotal!.minor, fixture.parser.provider, fixture.parser.version],
    );
    for (const line of fixture.lines) {
      await db.query(
        `INSERT INTO receipt_line_candidates
          (id, draft_id, sequence, raw_text, role, paid_minor, currency, acquisition_quantity, acquisition_unit, package_quantity, package_unit, explicit_count, product_id, price_basis_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          `${fixture.id}:${line.id}`, fixture.id, line.sequence, line.rawText, line.role, line.paidAmount.minor, line.paidAmount.currency,
          line.acquisitionQuantity?.value ?? null, line.acquisitionQuantity?.unit ?? null, line.packageQuantity?.value ?? null, line.packageQuantity?.unit ?? null,
          line.explicitCount ?? null, line.productId ?? null, line.priceBasis ? JSON.stringify(line.priceBasis) : null,
        ],
      );
    }
  }
  console.log(`seeded receipt fixtures via ${db.kind}`);
} finally {
  await db.close();
}
