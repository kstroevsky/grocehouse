import * as SecureStore from "expo-secure-store";
import { API_BASE, ApiRequestError, ApiRequestTimeoutError, requestResponseJson } from "../api/request";
import type { MobileSessionIdentity } from "./requestIdentity";

const SESSION_KEY = "grocehouse.household-session.v1";

type StoredSession = MobileSessionIdentity & { apiBase?: string };

export type PendingClaim = { joining: true; token: string; apiBase: string };

function parseStoredSession(value: string): StoredSession | PendingClaim | null {
  try {
    const session = JSON.parse(value) as Partial<StoredSession & PendingClaim>;
    if (session.joining === true) {
      return typeof session.token === "string" && /^[\w-]{43}$/.test(session.token) && typeof session.apiBase === "string"
        ? { joining: true, token: session.token, apiBase: session.apiBase } : null;
    }
    if (
      (session.apiBase !== undefined && typeof session.apiBase !== "string") ||
      typeof session.token !== "string" || !session.token.trim() ||
      typeof session.householdId !== "string" || !session.householdId.trim() ||
      typeof session.memberId !== "string" || !session.memberId.trim()
    ) {
      return null;
    }
    return {
      token: session.token,
      householdId: session.householdId,
      memberId: session.memberId,
      ...(typeof session.apiBase === "string" ? { apiBase: session.apiBase } : {}),
      ...(typeof session.expiresAt === "string" ? { expiresAt: session.expiresAt } : {}),
    };
  } catch {
    return null;
  }
}

function authorizationHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function validateMobileSession(token: string): Promise<StoredSession> {
  const access = await requestResponseJson<unknown>(`${API_BASE}/session`, {
    headers: authorizationHeaders(token),
  });
  if (!access || typeof access !== "object"
    || !("householdId" in access) || typeof access.householdId !== "string" || !access.householdId.trim()
    || !("memberId" in access) || typeof access.memberId !== "string" || !access.memberId.trim()) {
    throw new Error("Invalid household session response.");
  }
  const identity = { token, householdId: access.householdId, memberId: access.memberId, apiBase: API_BASE };
  if (!("expiresAt" in access)) return identity;
  if (typeof access.expiresAt !== "string" || !validExpiry(access.expiresAt)) {
    throw new Error("Invalid household session expiry.");
  }
  return { ...identity, expiresAt: access.expiresAt };
}

function validExpiry(value: string): boolean {
  const expiry = Date.parse(value);
  return Number.isFinite(expiry) && new Date(expiry).toISOString() === value;
}

export interface InvitationPreview {
  householdName: string;
  memberName: string;
  token: string;
}

export async function previewInvitation(code: string): Promise<InvitationPreview> {
  const result = await requestResponseJson<unknown>(`${API_BASE}/session/invitation`, {
    method: "POST", headers: authorizationHeaders(code.trim()),
  });
  if (!result || typeof result !== "object"
    || !("token" in result) || typeof result.token !== "string" || !/^[\w-]{43}$/.test(result.token)
    || !("householdName" in result) || typeof result.householdName !== "string" || !result.householdName.trim()
    || !("memberName" in result) || typeof result.memberName !== "string" || !result.memberName.trim()) {
    throw new Error("Invalid invitation response.");
  }
  return { token: result.token, householdName: result.householdName, memberName: result.memberName };
}

export async function joinHousehold(preview: InvitationPreview): Promise<MobileSessionIdentity> {
  const token = preview.token;
  // Save the prospective device credential before consuming the one-time invitation.
  // Pending credentials have no identity or expiry and can never authorize offline access.
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify({ joining: true, token, apiBase: API_BASE }));
  try {
    await requestResponseJson(`${API_BASE}/session/join`, { method: "POST", headers: authorizationHeaders(token) });
  } catch (error) {
    // A previous response may have been lost. Only GET /session proves activation.
    if (!(error instanceof ApiRequestError && error.status === 401)) throw error;
  }
  return installMobileSession(token);
}

export async function forgetPendingJoin(preview: InvitationPreview | PendingClaim): Promise<"cleared" | "unconfirmed" | "not-pending"> {
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  const pending = stored && parseStoredSession(stored);
  if (!pending || !("joining" in pending) || pending.apiBase !== API_BASE || pending.token !== preview.token) {
    return "not-pending";
  }
  // Cancel must not silently sign the user in on restart if the network is down.
  await clearMobileSession();
  try {
    const result = await requestResponseJson<{ cancelled: boolean }>(`${API_BASE}/session/join`, {
      method: "DELETE", headers: authorizationHeaders(pending.token),
    });
    if (result?.cancelled === true) return "cleared";
  } catch {
    // The local credential is gone but the server may have accepted the original join.
  }
  return "unconfirmed";
}

export async function clearMobileSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

export async function loadMobileSession(allowOffline = false): Promise<MobileSessionIdentity | PendingClaim | null> {
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  if (!stored) return null;
  const session = parseStoredSession(stored);
  if (!session) {
    await clearMobileSession();
    return null;
  }
  if (session.apiBase !== undefined && session.apiBase !== API_BASE) return null;
  let validatedSession: StoredSession;
  try {
    validatedSession = await validateMobileSession(session.token);
  } catch (error) {
    // A restart may race an outstanding join. Keep its token for explicit retry
    // or cancellation, even when the session is not visible to the server yet.
    if ("joining" in session) return session;
    if (error instanceof ApiRequestError && error.status === 401) {
      await clearMobileSession();
      return null;
    }
    const unavailable = error instanceof ApiRequestTimeoutError
      || (error instanceof TypeError && error.message === "Network request failed");
    if (allowOffline && unavailable && session.apiBase === API_BASE && session.expiresAt
      && validExpiry(session.expiresAt) && Date.parse(session.expiresAt) > Date.now()) {
      return session;
    }
    throw error;
  }
  if ("joining" in session || validatedSession.householdId !== session.householdId || validatedSession.memberId !== session.memberId
    || validatedSession.expiresAt !== session.expiresAt || validatedSession.apiBase !== session.apiBase) {
    await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(validatedSession));
  }
  return validatedSession;
}

export async function installMobileSession(tokenInput: string): Promise<MobileSessionIdentity> {
  const token = tokenInput.trim();
  if (!token) throw new Error("Session token is required.");
  const session = await validateMobileSession(token);
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
  return session;
}

export async function revokeAndClearMobileSession(session: MobileSessionIdentity): Promise<void> {
  let revokeError: unknown;
  try {
    await requestResponseJson<{ revoked: true }>(`${API_BASE}/session`, {
      method: "DELETE",
      headers: authorizationHeaders(session.token),
    });
  } catch (error) {
    revokeError = error;
  }
  await clearMobileSession();
  if (revokeError !== undefined) throw revokeError;
}
