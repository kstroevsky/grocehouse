import { accessHeaders, getMobileAccessContext, type AccessContext } from "./accessContext";

export interface MobileSessionIdentity extends AccessContext {
  token: string;
  expiresAt?: string;
}

export type MobileRequestIdentity =
  | { kind: "legacy"; access: AccessContext }
  | { kind: "session"; session: MobileSessionIdentity };

type MobileSessionRejectedListener = (
  identity: Extract<MobileRequestIdentity, { kind: "session" }>,
  reason: unknown,
) => void;

let activeIdentity: MobileRequestIdentity | null = null;
const mobileSessionRejectedListeners = new Set<MobileSessionRejectedListener>();

export function authenticatedMobileSessionsRequired(): boolean {
  return process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS?.trim().toLowerCase() === "true";
}

export function legacyMobileRequestIdentity(): MobileRequestIdentity {
  return { kind: "legacy", access: getMobileAccessContext() };
}

export function sessionMobileRequestIdentity(session: MobileSessionIdentity): MobileRequestIdentity {
  return { kind: "session", session };
}

export function mobileRequestAccess(identity: MobileRequestIdentity): AccessContext {
  if (identity.kind === "legacy") return identity.access;
  return {
    householdId: identity.session.householdId,
    memberId: identity.session.memberId,
  };
}

export function activateMobileRequestIdentity(identity: MobileRequestIdentity): void {
  activeIdentity = identity;
}

export function clearMobileRequestIdentity(identity?: MobileRequestIdentity): void {
  if (identity === undefined || activeIdentity === identity) activeIdentity = null;
}

export function activeMobileRequestIdentity(): MobileRequestIdentity | null {
  return activeIdentity;
}

export function subscribeMobileSessionRejected(listener: MobileSessionRejectedListener): () => void {
  mobileSessionRejectedListeners.add(listener);
  return () => mobileSessionRejectedListeners.delete(listener);
}

export function rejectMobileSession(identity: MobileRequestIdentity | null, reason: unknown): void {
  if (identity?.kind !== "session" || activeIdentity !== identity) return;
  for (const listener of mobileSessionRejectedListeners) listener(identity, reason);
}

export function rejectActiveMobileSession(reason: unknown): void {
  rejectMobileSession(activeIdentity, reason);
}

export function mobileRequestHeaders(): Record<string, string> {
  if (activeIdentity?.kind === "session") {
    return { authorization: `Bearer ${activeIdentity.session.token}` };
  }
  if (activeIdentity?.kind === "legacy") return accessHeaders(activeIdentity.access);
  if (authenticatedMobileSessionsRequired()) {
    throw new Error("Authenticated mobile session is not active.");
  }
  return accessHeaders();
}
