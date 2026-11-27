import * as SecureStore from "expo-secure-store";
import { API_BASE, ApiRequestError, requestResponseJson } from "../api/request";
import type { AccessContext } from "./accessContext";
import type { MobileSessionIdentity } from "./requestIdentity";

const SESSION_KEY = "grocehouse.household-session.v1";

function parseStoredSession(value: string): MobileSessionIdentity | null {
  try {
    const session = JSON.parse(value) as Partial<MobileSessionIdentity>;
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
    };
  } catch {
    return null;
  }
}

function authorizationHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function validateMobileSession(token: string): Promise<MobileSessionIdentity> {
  const access = await requestResponseJson<AccessContext>(`${API_BASE}/session`, {
    headers: authorizationHeaders(token),
  });
  return { token, ...access };
}

export async function clearMobileSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

export async function loadMobileSession(): Promise<MobileSessionIdentity | null> {
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  if (!stored) return null;
  const session = parseStoredSession(stored);
  if (!session) {
    await clearMobileSession();
    return null;
  }
  try {
    const validatedSession = await validateMobileSession(session.token);
    if (
      validatedSession.householdId !== session.householdId ||
      validatedSession.memberId !== session.memberId
    ) {
      await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(validatedSession));
    }
    return validatedSession;
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      await clearMobileSession();
      return null;
    }
    throw error;
  }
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
