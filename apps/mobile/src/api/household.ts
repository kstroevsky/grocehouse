import { requestJson } from "./request";
import type { HouseholdPantrySync, HouseholdSnapshotSync } from "./types";

export interface PendingInvitation {
  id: string;
  displayName: string;
  expiresAt: string;
}

export interface HouseholdMember {
  owner?: boolean;
  canInvite?: boolean;
  pendingInvitation?: PendingInvitation;
  memberId: string;
  displayName: string;
}

export async function fetchHouseholdMembers(): Promise<HouseholdMember[]> {
  return (await requestJson<{ members: HouseholdMember[] }>("/household/members")).members;
}

export async function inviteHouseholdMember(displayName: string): Promise<PendingInvitation & { code: string }> {
  const result = await requestJson<PendingInvitation & { code: string }>("/household/invitations", {
    method: "POST", body: JSON.stringify({ displayName }),
  });
  if (!result || typeof result.id !== "string" || !result.id || result.displayName !== displayName
    || typeof result.code !== "string" || !/^invite_[\w-]{43}$/.test(result.code)
    || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error("Invalid invitation response");
  return result;
}

export async function cancelHouseholdInvitation(id: string): Promise<void> {
  const result = await requestJson<{ cancelled: boolean }>(`/household/invitations/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (result?.cancelled !== true) throw new Error("Cancellation was not confirmed");
}

export async function fetchHouseholdPantrySync(revision?: string): Promise<HouseholdPantrySync> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
  return (await requestJson<{ sync: HouseholdPantrySync }>(`/household/sync${query}`)).sync;
}

export async function fetchHouseholdSnapshot(revision?: string): Promise<HouseholdSnapshotSync> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
  return (await requestJson<{ sync: HouseholdSnapshotSync }>(`/household/snapshot${query}`)).sync;
}
