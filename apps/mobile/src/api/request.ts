import { accessHeaders } from "../household/accessContext";

export const API_BASE = process.env.EXPO_PUBLIC_API_BASE_URL?.trim() || "http://127.0.0.1:4310";

export class ApiRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ApiRequestError";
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
  for (const [name, value] of Object.entries(accessHeaders())) headers.set(name, value);
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });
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
