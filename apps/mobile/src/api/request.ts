import {
  activeMobileRequestIdentity,
  mobileRequestHeaders,
  rejectMobileSession,
} from "../household/requestIdentity";

declare const __DEV__: boolean;

const DEFAULT_API_BASE = "http://127.0.0.1:4310";

function loopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "localhost" || normalized === "::1" || normalized.startsWith("127.");
}

export function resolveApiBaseUrl(
  configuredValue: string | undefined,
  allowRemoteCleartext = false,
): string {
  const value = configuredValue?.trim() || DEFAULT_API_BASE;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("EXPO_PUBLIC_API_BASE_URL must be an absolute http:// or https:// URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("EXPO_PUBLIC_API_BASE_URL must use http:// or https://");
  }
  if (parsed.protocol === "http:" && !allowRemoteCleartext && !loopbackHostname(parsed.hostname)) {
    throw new Error("EXPO_PUBLIC_API_BASE_URL must use https:// outside local development");
  }
  return value;
}

export const API_BASE = resolveApiBaseUrl(
  process.env.EXPO_PUBLIC_API_BASE_URL,
  typeof __DEV__ !== "undefined" && __DEV__,
);
export const API_REQUEST_TIMEOUT_MS = 20_000;

export class ApiRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export class ApiRequestTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`API request timed out after ${timeoutMs}ms`);
    this.name = "ApiRequestTimeoutError";
  }
}

function parseResponseBody(text: string, response: Response): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (response.ok) throw error;
    return {};
  }
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return requestMobileResponseJson<T>(`${API_BASE}${path}`, {
    ...init,
    headers,
  });
}

export async function requestMobileResponseJson<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = API_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const requestIdentity = activeMobileRequestIdentity();
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(mobileRequestHeaders())) headers.set(name, value);
  try {
    return await requestResponseJson<T>(input, { ...init, headers }, timeoutMs);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) rejectMobileSession(requestIdentity, error);
    throw error;
  }
}

export async function responseJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  const body = parseResponseBody(text, response);
  if (!response.ok) {
    const message = typeof body === "object" && body !== null && "message" in body
      ? String((body as { message: unknown }).message)
      : `${response.status} ${response.statusText}`;
    throw new ApiRequestError(message, response.status);
  }
  return body as T;
}

export async function requestResponseJson<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = API_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const callerSignal = init?.signal;
  let timedOut = false;
  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });

  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    return await responseJson<T>(response);
  } catch (error) {
    if (timedOut) throw new ApiRequestTimeoutError(timeoutMs);
    throw error;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}
