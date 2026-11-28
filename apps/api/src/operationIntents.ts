import { createHash } from "node:crypto";
import type { DatabaseSession } from "./db/client.js";

type JsonObject = Record<string, unknown>;

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function jsonValue<T>(value: T | string | null): T | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as T;
  }
}

export function payloadHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function readExistingOperation(
  db: DatabaseSession,
  householdId: string,
  operationId: string,
  expectedHash: string | readonly string[],
): Promise<JsonObject | undefined> {
  const result = await db.query<{
    payload_hash: string;
    state: string;
    result_json: JsonObject | string | null;
  } & Record<string, unknown>>(
    `SELECT payload_hash, state, result_json
       FROM operation_intents
      WHERE household_id=$1
        AND (client_operation_id=$2 OR (client_operation_id IS NULL AND id=$2))`,
    [householdId, operationId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const expectedHashes = typeof expectedHash === "string" ? [expectedHash] : expectedHash;
  if (!expectedHashes.includes(row.payload_hash)) {
    throw apiError(409, `Operation ${operationId} was already used with a different payload`);
  }
  if (row.state !== "committed") {
    throw apiError(409, `Operation ${operationId} is ${row.state}`);
  }
  return jsonValue<JsonObject>(row.result_json) ?? {};
}

export async function lockOperationKey(db: DatabaseSession, storageOperationId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [storageOperationId]);
}
