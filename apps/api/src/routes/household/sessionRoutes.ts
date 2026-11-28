import type { FastifyInstance } from "fastify";
import type { Database } from "../../db/client.js";
import {
  householdSessionBearerToken,
  revokeHouseholdSession,
  resolveHouseholdSession,
} from "../../household/sessionAccess.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };

interface SessionRouteDependencies {
  db: Database;
  apiError: ApiError;
}

export function registerSessionRoutes(
  app: FastifyInstance,
  { db, apiError }: SessionRouteDependencies,
): void {
  app.get("/session", async (request) => {
    const token = householdSessionBearerToken(request.headers.authorization);
    if (!token) throw apiError(401, "Authenticated session is required");
    const access = await resolveHouseholdSession(db, token);
    if (!access) throw apiError(401, "Authenticated session is invalid or expired");
    return access;
  });

  app.delete("/session", async (request) => {
    const token = householdSessionBearerToken(request.headers.authorization);
    if (!token) throw apiError(401, "Authenticated session is required");
    if (!await revokeHouseholdSession(db, token)) {
      throw apiError(401, "Authenticated session is invalid or expired");
    }
    return { revoked: true };
  });
}
