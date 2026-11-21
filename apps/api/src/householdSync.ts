import { createHash } from "node:crypto";
import { canonicalJson } from "./canonicalJson.js";

export const HOUSEHOLD_SYNC_KIND = "groceries.household.pantry-sync";
export const HOUSEHOLD_SYNC_FORMAT_VERSION = 1;

export function householdPantryRevision(householdId: string, pantry: unknown[]): string {
  const digest = createHash("sha256")
    .update(canonicalJson({
      kind: HOUSEHOLD_SYNC_KIND,
      formatVersion: HOUSEHOLD_SYNC_FORMAT_VERSION,
      householdId,
      pantry,
    }))
    .digest("hex");
  return `sha256:${digest}`;
}

export function householdPantrySyncResult<T>(
  householdId: string,
  pantry: T[],
  knownRevision?: string,
) {
  const revision = householdPantryRevision(householdId, pantry);
  const changed = knownRevision !== revision;
  return {
    kind: HOUSEHOLD_SYNC_KIND,
    formatVersion: HOUSEHOLD_SYNC_FORMAT_VERSION,
    revision,
    changed,
    ...(changed ? { pantry } : {}),
  };
}
