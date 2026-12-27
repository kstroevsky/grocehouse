import * as SecureStore from "expo-secure-store";
import { API_BASE, ApiRequestError, ApiRequestTimeoutError, requestResponseJson } from "../api/request";
import type { MobileSessionIdentity } from "./requestIdentity";

const SESSION_KEY = "grocehouse.household-session.v1";

type StoredSession = MobileSessionIdentity & { expiresAt?: string; apiBase?: string };

function parseStoredSession(value: string): StoredSession | null {
  try {
    const session = JSON.parse(value) as Partial<StoredSession>;
    if (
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
      ...(typeof session.expiresAt === "string" && typeof session.apiBase === "string"
        ? { expiresAt: session.expiresAt, apiBase: session.apiBase } : {}),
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
  const identity = { token, householdId: access.householdId, memberId: access.memberId };
  if (!("expiresAt" in access)) return identity;
  if (typeof access.expiresAt !== "string" || !validExpiry(access.expiresAt)) {
    throw new Error("Invalid household session expiry.");
  }
  return { ...identity, expiresAt: access.expiresAt, apiBase: API_BASE };
}

function validExpiry(value: string): boolean {
  const expiry = Date.parse(value);
  return Number.isFinite(expiry) && new Date(expiry).toISOString() === value;
}

export async function clearMobileSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

export async function loadMobileSession(allowOffline = false): Promise<MobileSessionIdentity | null> {
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  if (!stored) return null;
  const session = parseStoredSession(stored);
  if (!session) {
    await clearMobileSession();
    return null;
  }
  if (session.apiBase && session.apiBase !== API_BASE) return null;
  let validatedSession: StoredSession;
  try {
    validatedSession = await validateMobileSession(session.token);
  } catch (error) {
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
  if (validatedSession.householdId !== session.householdId || validatedSession.memberId !== session.memberId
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
