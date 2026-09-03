import { parse } from "pg-connection-string";

const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);

export function assertSafeResetTarget(databaseUrl: string): void {
  const parsedUrl = new URL(databaseUrl);
  const parsed = parse(databaseUrl);
  const hasOverrides = [...parsedUrl.searchParams].length > 0;

  if (
    hasOverrides ||
    parsed.database !== "durbash" ||
    parsed.user !== "durbash_migrator" ||
    typeof parsed.host !== "string" ||
    !localHosts.has(parsed.host)
  ) {
    throw new Error(
      "db:reset is restricted to the loopback durbash database through durbash_migrator without connection overrides",
    );
  }
}
