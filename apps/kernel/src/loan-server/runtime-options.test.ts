import { describe, expect, it } from "vitest";
import { loadLoanServerConfig } from "./config.js";
import { loadLoanRuntimeOptions } from "./runtime-options.js";

const now = Date.parse("2026-09-20T12:00:00Z");
const base: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://durbash_app:fixture@postgres:5432/durbash",
  LOAN_WORKSPACE_ID: "00000000-0000-7000-8000-000000000001",
  LOAN_PRINCIPAL_ID: "00000000-0000-7000-8000-000000000101",
  LOAN_ACCESS_TOKEN_SHA256: "a".repeat(64),
  LOAN_ACCESS_TOKEN_EXPIRES_AT: "2026-10-20T12:00:00Z",
};
const staff: NodeJS.ProcessEnv = {
  ...base,
  LOAN_STAFF_ENABLED: "true",
  LOAN_STAFF_APPLICATION_ORIGIN: "https://app.example.test",
  LOAN_STAFF_OIDC_ISSUER: "https://auth.example.test/",
  LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT: "https://auth.example.test/authorize",
  LOAN_STAFF_OIDC_TOKEN_ENDPOINT: "https://auth.example.test/token",
  LOAN_STAFF_OIDC_JWKS_URL: "https://auth.example.test/jwks",
  LOAN_STAFF_OIDC_CLIENT_ID: "fixture-client",
  LOAN_STAFF_OIDC_CLIENT_SECRET: "fixture-client-secret",
  LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL: "owner@example.test",
  LOAN_AUTOMATION_PRINCIPAL_ID: "00000000-0000-7000-8000-000000000103",
  LOAN_DOCUMENT_STORAGE_DIR: "/data/loan-private",
  LOAN_WHATSAPP_CLOUD_ENABLED: "false",
  LOAN_WHATSAPP_CLOUD_ALLOW_LIVE: "false",
};
const managedOcr: NodeJS.ProcessEnv = {
  ...staff,
  LOAN_AI_PROVIDER_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  ALLOW_LIVE_LLM: "true",
  LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
  LOAN_DOCUMENT_OCR_PROVIDER: "openai",
};
const options = (env: NodeJS.ProcessEnv) =>
  loadLoanRuntimeOptions(loadLoanServerConfig(env, now), env);

describe("production loan runtime configuration", () => {
  it("starts native PDF extraction without enabling AI or customer messaging", () => {
    const result = options({
      ...staff,
      LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
    });
    expect(result.extraction).toEqual({});
    expect(result.documents).toEqual({
      storageDirectory: "/data/loan-private",
    });
    expect(result.aiProvider?.allowLive).toBe(false);
    expect(result.response).toBeUndefined();
    expect(result.whatsappCloud?.allowLive).toBe(false);
  });

  it("starts managed OCR with the saved workspace key while WhatsApp stays disabled", () => {
    const result = options(managedOcr);
    expect(result.extraction).toEqual({ managedOpenai: { timeoutMs: 60000 } });
    expect(result.aiProvider?.allowLive).toBe(true);
    expect(result.aiProvider?.fallbackApiKey).toBeUndefined();
    expect(result.response).toBeUndefined();
    expect(result.whatsappCloud?.allowLive).toBe(false);
  });

  it("keeps the response model gated by the Cloud runtime even when OCR is enabled", () => {
    expect(
      options({
        ...managedOcr,
        LOAN_RESPONSE_ENABLED: "true",
        LOAN_RESPONSE_PROVIDER: "openai",
      }).response,
    ).toBeUndefined();
  });

  it.each([
    { LOAN_STAFF_ENABLED: "false" },
    { LOAN_AUTOMATION_PRINCIPAL_ID: undefined },
    { LOAN_DOCUMENT_STORAGE_DIR: undefined },
  ])("requires independent private extraction prerequisites %j", (patch) => {
    expect(() =>
      options({
        ...staff,
        LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
        ...patch,
      }),
    ).toThrow(
      "Document extraction requires staff, an independent automation identity and private files",
    );
  });

  it("does not bypass explicit permission for a live OCR provider", () => {
    expect(() => options({ ...managedOcr, ALLOW_LIVE_LLM: "false" })).toThrow(
      "OpenAI document extraction requires ALLOW_LIVE_LLM=true",
    );
  });

  it("keeps Library management available with extraction and messaging disabled", () => {
    const result = options(staff);
    expect(result.documents).toEqual({
      storageDirectory: "/data/loan-private",
    });
    expect(result.extraction).toBeUndefined();
    expect(result.response).toBeUndefined();
  });

  it("preserves legacy portal mode without starting workers", () => {
    const result = options(base);
    expect(result.workers?.responseConcurrency).toBe(1);
    expect(result.response).toBeUndefined();
    expect(result.extraction).toBeUndefined();
  });

  it("retains Cloud response configuration when all its prerequisites are present", () => {
    const result = options({
      ...managedOcr,
      LOAN_WHATSAPP_CLOUD_ENABLED: "true",
      LOAN_RESPONSE_ENABLED: "true",
      LOAN_RESPONSE_PROVIDER: "openai",
    });
    expect(result.response).toEqual({
      enabled: true,
      provider: "managed-openai",
      timeoutMs: 45000,
    });
    expect(result.extraction).toEqual({ managedOpenai: { timeoutMs: 60000 } });
    expect(result.whatsappCloud?.allowLive).toBe(false);
  });

  it.each([
    { LOAN_AUTOMATION_PRINCIPAL_ID: undefined },
    { LOAN_DOCUMENT_STORAGE_DIR: undefined },
    { LOAN_RESPONSE_ENABLED: "false" },
  ])("retains Cloud startup safeguards %j", (patch) => {
    expect(() =>
      options({
        ...managedOcr,
        LOAN_DOCUMENT_EXTRACTION_ENABLED: "false",
        LOAN_DOCUMENT_OCR_PROVIDER: "disabled",
        LOAN_WHATSAPP_CLOUD_ENABLED: "true",
        LOAN_RESPONSE_ENABLED: "true",
        LOAN_RESPONSE_PROVIDER: "openai",
        ...patch,
      }),
    ).toThrow(
      "Cloud messaging requires staff, automation identity, response model and private files",
    );
  });
});

describe("hosted simulation configuration", () => {
  const enabled = {
    ...managedOcr,
    LOAN_SIMULATOR_ENABLED: "true",
    LOAN_RESPONSE_ENABLED: "true",
    LOAN_RESPONSE_PROVIDER: "openai",
  };
  it("enables managed replies for signed-in simulation without enabling Meta", () => {
    const result = options(enabled);
    expect(result.simulator).toBe(true);
    expect(result.response).toEqual({
      enabled: true,
      provider: "managed-openai",
      timeoutMs: 45000,
    });
    expect(result.whatsappCloud?.allowLive).toBe(false);
  });
  it("fails closed on an invalid simulator flag", () => {
    expect(() =>
      options({ ...enabled, LOAN_SIMULATOR_ENABLED: "yes" }),
    ).toThrow("LOAN_SIMULATOR_ENABLED");
  });
  it.each([
    { LOAN_AUTOMATION_PRINCIPAL_ID: undefined },
    { LOAN_DOCUMENT_STORAGE_DIR: undefined },
    { LOAN_RESPONSE_ENABLED: "false" },
  ])("requires the complete protected runtime %j", (patch) => {
    expect(() =>
      options({
        ...enabled,
        LOAN_DOCUMENT_EXTRACTION_ENABLED: "false",
        LOAN_DOCUMENT_OCR_PROVIDER: "disabled",
        ...patch,
      }),
    ).toThrow("Hosted simulation requires staff");
  });
  it("does not allow unauthenticated or fake production responses", () => {
    expect(() =>
      options({ ...enabled, LOAN_STAFF_ENABLED: "false" }),
    ).toThrow();
    expect(() =>
      options({ ...enabled, LOAN_RESPONSE_PROVIDER: "local" }),
    ).toThrow("explicit response provider");
    expect(() => options({ ...enabled, ALLOW_LIVE_LLM: "false" })).toThrow(
      "ALLOW_LIVE_LLM",
    );
  });
});
