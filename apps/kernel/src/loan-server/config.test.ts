import { describe, expect, it } from "vitest";

import { loadLoanServerConfig } from "./config.js";

const now = Date.parse("2026-09-20T12:00:00Z");
const valid = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://durbash_app:secret@postgres:5432/durbash",
  LOAN_WORKSPACE_ID: "00000000-0000-7000-8000-000000000001",
  LOAN_PRINCIPAL_ID: "00000000-0000-7000-8000-000000000101",
  LOAN_ACCESS_TOKEN_SHA256: "a".repeat(64),
  LOAN_ACCESS_TOKEN_EXPIRES_AT: "2026-10-20T12:00:00Z",
};

describe("dedicated production loan server configuration", () => {
  it("defaults to loopback and permits an explicit private container listener", () => {
    expect(loadLoanServerConfig(valid, now)).toMatchObject({
      host: "127.0.0.1",
      port: 3000,
    });
    expect(
      loadLoanServerConfig({ ...valid, HOST: "0.0.0.0", PORT: "3010" }, now),
    ).toMatchObject({ host: "0.0.0.0", port: 3010 });
  });

  it.each([
    { NODE_ENV: "development" },
    { KNOWLEDGE_QA_PROVIDER: "openai" },
    { DATABASE_URL: "postgres://postgres:super-secret@postgres/durbash" },
    { DATABASE_URL: "not-a-database" },
    { HOST: "public.example.com" },
    { PORT: "3000x" },
    { PORT: "65536" },
    { LOAN_WORKSPACE_ID: "not-a-uuid" },
    { LOAN_PRINCIPAL_ID: "" },
    { LOAN_ACCESS_TOKEN_SHA256: "short" },
    { LOAN_ACCESS_TOKEN_EXPIRES_AT: "2026-09-20T12:00:00Z" },
    { LOAN_ACCESS_TOKEN_EXPIRES_AT: "2027-01-20T12:00:00Z" },
    { LOAN_ACCESS_TOKEN_EXPIRES_AT: "2026-10-20" },
  ])("rejects unsafe or missing configuration %j", (override) => {
    expect(() =>
      loadLoanServerConfig({ ...valid, ...override }, now),
    ).toThrow();
  });

  it("does not disclose credentials through malformed URL errors", () => {
    expect(() =>
      loadLoanServerConfig(
        {
          ...valid,
          DATABASE_URL: "postgres://postgres:super-secret@postgres/durbash",
        },
        now,
      ),
    ).toThrow(/^DATABASE_URL must identify/);
  });

  it("removes shared credentials from staff-mode configuration", () => {
    const staff = loadLoanServerConfig(
      {
        ...valid,
        LOAN_STAFF_ENABLED: "true",
        LOAN_ACCESS_TOKEN_SHA256: undefined,
        LOAN_ACCESS_TOKEN_EXPIRES_AT: undefined,
        LOAN_AUTOMATION_PRINCIPAL_ID: "00000000-0000-7000-8000-000000000103",
      },
      now,
    );
    expect(staff.staffEnabled).toBe(true);
    expect(staff.tokenSha256).toBeUndefined();
    expect(staff.tokenExpiresAt).toBeUndefined();
    expect(staff.automationPrincipalId).toBe(
      "00000000-0000-7000-8000-000000000103",
    );
  });

  it("configures private files for staff before WhatsApp activation", () => {
    const staff = loadLoanServerConfig(
      {
        ...valid,
        LOAN_STAFF_ENABLED: "true",
        LOAN_WHATSAPP_CLOUD_ENABLED: "false",
        LOAN_DOCUMENT_STORAGE_DIR: "/data/loan-private",
      },
      now,
    );
    expect(staff.documentStorageDirectory).toBe("/data/loan-private");
    expect(
      loadLoanServerConfig(valid, now).documentStorageDirectory,
    ).toBeUndefined();
  });

  it.each([
    "",
    "relative/files",
    "/app/public/files",
    "/app/static",
    "/data/../public/files",
  ])("rejects a nonprivate document storage path %j", (directory) => {
    expect(() =>
      loadLoanServerConfig(
        { ...valid, LOAN_DOCUMENT_STORAGE_DIR: directory },
        now,
      ),
    ).toThrow("Loan files require an absolute private storage directory");
  });

  it("rejects ambiguous auth modes and a human identity reused for automation", () => {
    expect(() =>
      loadLoanServerConfig({ ...valid, LOAN_STAFF_ENABLED: "yes" }, now),
    ).toThrow();
    expect(() =>
      loadLoanServerConfig(
        { ...valid, LOAN_AUTOMATION_PRINCIPAL_ID: valid.LOAN_PRINCIPAL_ID },
        now,
      ),
    ).toThrow();
  });
});
