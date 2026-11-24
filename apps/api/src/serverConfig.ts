export interface ServerConfig {
  host: string;
  port: number;
  allowLegacyAccess: boolean;
}

const loopbackHosts = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

function trustedNetworkEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function resolveServerConfig(
  env: Readonly<Record<string, string | undefined>>,
): ServerConfig {
  const host = env.HOST?.trim() || "127.0.0.1";
  const port = Number(env.PORT ?? 4310);
  const loopback = loopbackHosts.has(host.toLowerCase());

  if (!loopback && !trustedNetworkEnabled(env.GROCERIES_TRUSTED_NETWORK)) {
    throw new Error(
      "Non-loopback HOST requires GROCERIES_TRUSTED_NETWORK=true. Use this mode only on a trusted network until authenticated remote identity is implemented.",
    );
  }

  return {
    host,
    port,
    allowLegacyAccess: loopback,
  };
}
