import assert from "node:assert/strict";
import test from "node:test";
import { resolveServerConfig } from "../serverConfig.js";

test("server configuration keeps loopback development access compatible", () => {
  assert.deepEqual(resolveServerConfig({}), {
    host: "127.0.0.1",
    port: 4310,
    allowLegacyAccess: true,
    requireAuthenticatedSession: false,
  });

  assert.equal(resolveServerConfig({ HOST: "localhost" }).allowLegacyAccess, true);
  assert.equal(resolveServerConfig({ HOST: "::1" }).allowLegacyAccess, true);
});

test("server configuration rejects accidental non-loopback exposure", () => {
  assert.throws(
    () => resolveServerConfig({ HOST: "0.0.0.0" }),
    /GROCERIES_TRUSTED_NETWORK=true/,
  );
});

test("trusted network opt-in disables headerless legacy access", () => {
  assert.deepEqual(
    resolveServerConfig({
      HOST: "0.0.0.0",
      PORT: "8080",
      GROCERIES_TRUSTED_NETWORK: "true",
    }),
    {
      host: "0.0.0.0",
      port: 8080,
      allowLegacyAccess: false,
      requireAuthenticatedSession: false,
    },
  );
});

test("authenticated session mode keeps the non-loopback trusted-network guard", () => {
  assert.throws(
    () => resolveServerConfig({
      HOST: "0.0.0.0",
      GROCERIES_AUTHENTICATED_SESSIONS: "true",
    }),
    /GROCERIES_TRUSTED_NETWORK=true/,
  );

  assert.deepEqual(
    resolveServerConfig({
      HOST: "0.0.0.0",
      PORT: "8080",
      GROCERIES_TRUSTED_NETWORK: "true",
      GROCERIES_AUTHENTICATED_SESSIONS: "true",
    }),
    {
      host: "0.0.0.0",
      port: 8080,
      allowLegacyAccess: false,
      requireAuthenticatedSession: true,
    },
  );
});
