import { acceptInvitation, cancelInvitationClaim, prepareInvitation } from "../../household/invitations.js";
import type { FastifyInstance } from "fastify";
import type { Database } from "../../db/client.js";
import {
  householdSessionBearerToken,
  revokeHouseholdSession,
  reviewOtherSessions,
  revokeOtherSessions,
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
  app.post("/session/invitation", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const code = householdSessionBearerToken(request.headers.authorization);
    const preview = code && await prepareInvitation(db, code);
    if (!preview) throw apiError(401, "Invitation is invalid, expired or already used");
    return preview;
  });

  app.post("/session/join", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = householdSessionBearerToken(request.headers.authorization);
    if (!token || !await acceptInvitation(db, token)) throw apiError(401, "Invitation is no longer available");
    return { joined: true };
  });

  app.delete("/session/join", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = householdSessionBearerToken(request.headers.authorization);
    if (!token || !await cancelInvitationClaim(db, token)) throw apiError(401, "Device credential required");
    return { cancelled: true };
  });

  app.get("/session/others", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = householdSessionBearerToken(request.headers.authorization);
    const review = token && await reviewOtherSessions(db, token);
    if (!review) throw apiError(401, "Authenticated session is required");
    return reply.header("etag", `"${review.revision}"`).send(review);
  });

  app.delete("/session/others", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = householdSessionBearerToken(request.headers.authorization);
    if (!token) throw apiError(401, "Authenticated session is required");
    const match = /^"([a-f0-9]{64})"$/.exec(request.headers["if-match"] ?? "");
    if (!match) throw apiError(428, "Review your other sessions first");
    const result = await revokeOtherSessions(db, token, match[1]!);
    if (!result) throw apiError(401, "Authenticated session is invalid or expired");
    if (result === "stale") throw apiError(412, "Your sessions changed. Check again before signing out.");
    return result;
  });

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
