export const LEGACY_HOUSEHOLD_ID = "household:legacy";
export const LEGACY_MEMBER_ID = "member:legacy";

export interface AccessContext {
  householdId: string;
  memberId: string;
}

export function getMobileAccessContext(): AccessContext {
  const householdId = process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID?.trim();
  const memberId = process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID?.trim();
  if (Boolean(householdId) !== Boolean(memberId)) {
    throw new Error("Household and member identity must be configured together.");
  }
  return {
    householdId: householdId || LEGACY_HOUSEHOLD_ID,
    memberId: memberId || LEGACY_MEMBER_ID,
  };
}

export function accessHeaders(access = getMobileAccessContext()): Record<string, string> {
  return {
    "x-groceries-household-id": access.householdId,
    "x-groceries-member-id": access.memberId,
  };
}
