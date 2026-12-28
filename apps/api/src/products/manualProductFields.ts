import type { ManualProductFieldCommand } from "@groceries/contracts";
import type { DatabaseSession } from "../db/client.js";
import { operationStorageId, type AccessContext } from "../household/accessContext.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import { canonicalJson } from "../canonicalJson.js";

interface ManualRow {
  revision_time: string;
  value_json: unknown;
}

export function manualFieldRevision(householdId: string, productId: string, fieldName: string, row?: ManualRow) {
  return payloadHash([householdId, productId, fieldName, row?.revision_time ?? null, canonicalJson(row?.value_json ?? null)]);
}

export async function persistHouseholdProductOverride(
  db: DatabaseSession,
  householdId: string,
  productId: string,
  fieldName: string,
  value: unknown,
): Promise<void> {
  const saved = await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override, household_id)
     VALUES($1,$2,$3,$4::jsonb,'manual',$5,clock_timestamp(),NULL,true,$5)
     ON CONFLICT(product_id, field_name, provider, provider_record_id)
     DO UPDATE SET value_json=EXCLUDED.value_json,
                   fetched_at=GREATEST(EXCLUDED.fetched_at, enrichment_fields.fetched_at + interval '1 microsecond'),
                   confidence=NULL,
                   user_override=true,
                   household_id=EXCLUDED.household_id
     WHERE enrichment_fields.household_id IS NULL OR enrichment_fields.household_id=EXCLUDED.household_id
     RETURNING id`,
    [
      `enrichment:manual:${householdId}:${productId}:${fieldName}`,
      productId,
      fieldName,
      JSON.stringify(value),
      householdId,
    ],
  );
  if (!saved.rows.length) throw Object.assign(new Error("Correction ownership conflict"), { statusCode: 409 });
}

export async function saveManualField(
  tx: DatabaseSession, access: AccessContext, productId: string, command: ManualProductFieldCommand,
) {
  const { householdId, memberId } = access;
  const { operationId, eventAt, fieldName, expectedRevision } = command;
  const storageId = operationStorageId(householdId, operationId);
  const hash = payloadHash(["product_manual_field", memberId, productId, command]);
  await lockOperationKey(tx, storageId);
  const allowed = await tx.query(
    `SELECT p.id FROM products p JOIN active_household_memberships m ON m.household_id=$2 AND m.member_id=$3
      WHERE p.id=$1 AND (p.owner_household_id IS NULL OR p.owner_household_id=$2)
      FOR UPDATE OF p FOR SHARE OF m`, [productId, householdId, memberId],
  );
  if (!allowed.rows.length) throw Object.assign(new Error("Product unavailable"), { statusCode: 404 });
  const previous = await readExistingOperation(tx, householdId, operationId, hash);
  if (previous) return previous;

  const read = async () => (await tx.query<ManualRow & Record<string, unknown>>(
    `SELECT value_json, extract(epoch FROM fetched_at)::text AS revision_time
       FROM enrichment_fields WHERE product_id=$1 AND field_name=$2 AND provider='manual'
        AND provider_record_id=$3 AND (household_id=$3 OR household_id IS NULL) FOR UPDATE`,
    [productId, fieldName, householdId],
  )).rows[0];
  const current = await read();
  if (manualFieldRevision(householdId, productId, fieldName, current) !== expectedRevision) {
    throw Object.assign(new Error("This correction changed. Reopen the product and review it before saving."), { statusCode: 409 });
  }

  // Empty objects retain the revision after clearing without masking provider evidence.
  let value: unknown = command.value ?? {};
  if (command.fieldName === "nutriments") {
    const data = current?.value_json;
    const merged: Record<string, unknown> = data && typeof data === "object" && !Array.isArray(data) ? { ...data } : {};
    for (const [key, edit] of Object.entries(command.value)) {
      if (edit === "clear") delete merged[key];
      else if (edit !== undefined) merged[key] = edit === "unknown" ? null : edit;
    }
    value = merged;
  }
  await persistHouseholdProductOverride(tx, householdId, productId, fieldName, value);
  const revision = manualFieldRevision(householdId, productId, fieldName, await read());
  const receipt = { productId, memberId, fieldName, revision };
  await tx.query(
    `INSERT INTO operation_intents
       (id,household_id,client_operation_id,kind,payload_hash,state,original_event_at,result_json)
     VALUES($1,$2,$3,'product_manual_field',$4,'committed',$5,$6::jsonb)`,
    [storageId, householdId, operationId, hash, eventAt, JSON.stringify(receipt)],
  );
  return receipt;
}
