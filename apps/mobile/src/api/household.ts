import { requestJson } from "./request";
import type { HouseholdPantrySync, HouseholdSnapshotSync } from "./types";

export async function fetchHouseholdPantrySync(revision?: string): Promise<HouseholdPantrySync> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
  return (await requestJson<{ sync: HouseholdPantrySync }>(`/household/sync${query}`)).sync;
}

export async function fetchHouseholdSnapshot(revision?: string): Promise<HouseholdSnapshotSync> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
  return (await requestJson<{ sync: HouseholdSnapshotSync }>(`/household/snapshot${query}`)).sync;
}
