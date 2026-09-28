import { describe, expect, it } from "vitest";

import { loadLoanWhatsappConfig, localWhapBaseUrl } from "./config.js";

const env = {
  LOAN_WHATSAPP_ENABLED: "true",
  LOAN_WHATSAPP_PROVIDER: "whap",
  WHAP_WEBHOOK_SECRET: "local-whap-test-secret-at-least-32-bytes",
  WHAP_ACCOUNTS_JSON: JSON.stringify([
    { accountId: "15550000000", workspaceId: "workspace-a" },
  ]),
};

describe("Whap opt-in configuration", () => {
  it("stays disabled by default and requires explicit simulator selection", () => {
    expect(loadLoanWhatsappConfig({})).toBeUndefined();
    expect(
      loadLoanWhatsappConfig({ LOAN_WHATSAPP_ENABLED: "false" }),
    ).toBeUndefined();
    expect(() =>
      loadLoanWhatsappConfig({ ...env, LOAN_WHATSAPP_ENABLED: "yes" }),
    ).toThrow();
    expect(() =>
      loadLoanWhatsappConfig({ ...env, LOAN_WHATSAPP_PROVIDER: "meta" }),
    ).toThrow();
    expect(() =>
      loadLoanWhatsappConfig({ ...env, NODE_ENV: "production" }),
    ).toThrow();
  });

  it("loads an immutable explicit account mapping and bounded defaults", () => {
    const config = loadLoanWhatsappConfig(env);
    expect(config).toEqual({
      enabled: true,
      provider: "whap",
      baseUrl: "http://127.0.0.1:3010",
      webhookSecret: env.WHAP_WEBHOOK_SECRET,
      requestTimeoutMs: 3000,
      accounts: [{ accountId: "15550000000", workspaceId: "workspace-a" }],
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config?.accounts)).toBe(true);
  });

  it.each([
    "https://127.0.0.1:3010",
    "http://graph.facebook.com",
    "http://localhost.evil.test",
    "http://127.0.0.1@evil.test",
    "http://user:password@localhost:3010",
    "http://0.0.0.0:3010",
    "http://169.254.169.254",
    "http://localhost:3010/path",
    "http://localhost:3010?next=evil",
    "http://localhost:3010#fragment",
    "file:///tmp/whap",
    "invalid",
  ])("rejects unsafe simulator origin %s", (baseUrl) => {
    expect(() => localWhapBaseUrl(baseUrl)).toThrow();
  });

  it("accepts literal loopback addresses and removes localhost DNS resolution", () => {
    expect(localWhapBaseUrl("http://localhost:3010")).toBe(
      "http://127.0.0.1:3010",
    );
    expect(localWhapBaseUrl("http://[::1]:3010")).toBe("http://[::1]:3010");
  });

  it.each([
    { WHAP_WEBHOOK_SECRET: "short" },
    { WHAP_WEBHOOK_SECRET: "a".repeat(1025) },
    { WHAP_ACCOUNTS_JSON: "[]" },
    { WHAP_ACCOUNTS_JSON: "not json" },
    {
      WHAP_ACCOUNTS_JSON: JSON.stringify([
        { accountId: "a", workspaceId: "b" },
        { accountId: "a", workspaceId: "c" },
      ]),
    },
    {
      WHAP_ACCOUNTS_JSON: JSON.stringify([
        { accountId: "bad/account", workspaceId: "a" },
      ]),
    },
    { WHAP_REQUEST_TIMEOUT_MS: "NaN" },
    { WHAP_REQUEST_TIMEOUT_MS: "0" },
    { WHAP_REQUEST_TIMEOUT_MS: "10001" },
  ])(
    "fails closed for invalid credentials, mappings, and bounds %#",
    (override) => {
      expect(() => loadLoanWhatsappConfig({ ...env, ...override })).toThrow();
    },
  );
});
