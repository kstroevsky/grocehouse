import { createHash } from "node:crypto";
import { canonicalJson } from "../canonicalJson.js";

export const HOUSEHOLD_SYNC_KIND = "groceries.household.pantry-sync";
export const HOUSEHOLD_SYNC_FORMAT_VERSION = 1;
export const HOUSEHOLD_SNAPSHOT_KIND = "groceries.household.read-snapshot";
export const HOUSEHOLD_SNAPSHOT_FORMAT_VERSION = 1;

function canonicalWireJson(value: unknown): string {
  return canonicalJson(JSON.parse(JSON.stringify(value)) as unknown);
}

export function householdPantryRevision(householdId: string, pantry: unknown[]): string {
  const digest = createHash("sha256")
    .update(canonicalWireJson({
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

export function householdSnapshotRevision(householdId: string, snapshot: unknown): string {
  const digest = createHash("sha256")
    .update(canonicalWireJson({
      kind: HOUSEHOLD_SNAPSHOT_KIND,
      formatVersion: HOUSEHOLD_SNAPSHOT_FORMAT_VERSION,
      householdId,
      snapshot,
    }))
    .digest("hex");
  return `sha256:${digest}`;
}

export function householdSnapshotSyncResult<T>(
  householdId: string,
  snapshot: T,
  knownRevision?: string,
) {
  const revision = householdSnapshotRevision(householdId, snapshot);
  const changed = knownRevision !== revision;
  return {
    kind: HOUSEHOLD_SNAPSHOT_KIND,
    formatVersion: HOUSEHOLD_SNAPSHOT_FORMAT_VERSION,
    revision,
    changed,
    ...(changed ? { snapshot } : {}),
  };
}
