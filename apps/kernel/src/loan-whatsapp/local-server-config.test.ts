import { describe, expect, it } from "vitest";
import { loadLocalLoanWhatsappServerConfig } from "./local-server-config.js";
const now = Date.parse("2026-09-25T00:00:00Z");
const env = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://durbash_app:local@127.0.0.1:5432/whap_test",
  LOAN_WORKSPACE_ID: "00000000-0000-7000-8000-000000000001",
  LOAN_PRINCIPAL_ID: "00000000-0000-7000-8000-000000000101",
  LOAN_ACCESS_TOKEN_SHA256: "a".repeat(64),
  LOAN_ACCESS_TOKEN_EXPIRES_AT: "2026-09-26T00:00:00Z",
  LOAN_WHATSAPP_ENABLED: "true",
  LOAN_WHATSAPP_PROVIDER: "whap",
  WHAP_WEBHOOK_SECRET: "local-test-secret-at-least-32-bytes",
  WHAP_ACCOUNTS_JSON: JSON.stringify([
    {
      accountId: "account",
      workspaceId: "00000000-0000-7000-8000-000000000001",
    },
  ]),
};
describe("separate local Whap server configuration", () => {
  it("reuses strict credentials without changing environment or production loader", () => {
    expect(loadLocalLoanWhatsappServerConfig(env, now)).toMatchObject({
      server: { host: "127.0.0.1", port: 3000 },
      whatsapp: { provider: "whap" },
    });
    expect(env.NODE_ENV).toBe("test");
  });
  it.each([
    { NODE_ENV: "production" },
    { NODE_ENV: undefined },
    { HOST: "0.0.0.0" },
    { DATABASE_URL: "postgres://durbash_app:local@production.example/db" },
    { DATABASE_URL: "postgres://postgres:local@localhost/db" },
    { LOAN_WHATSAPP_ENABLED: "false" },
    { LOAN_ACCESS_TOKEN_SHA256: "invalid" },
    { LOAN_ACCESS_TOKEN_EXPIRES_AT: "2026-09-24T00:00:00Z" },
    {
      WHAP_ACCOUNTS_JSON: JSON.stringify([
        {
          accountId: "account",
          workspaceId: "00000000-0000-7000-8000-000000000002",
        },
      ]),
    },
  ])("rejects unsafe or mismatched configuration %j", (patch) => {
    expect(() =>
      loadLocalLoanWhatsappServerConfig({ ...env, ...patch }, now),
    ).toThrow();
  });
});
