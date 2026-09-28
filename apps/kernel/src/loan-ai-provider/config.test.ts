import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadLoanAiProviderConfig } from "./config.js";
import {
  configurationFingerprint,
  decryptApiKey,
  encryptApiKey,
} from "./crypto.js";
describe("AI provider private configuration and encrypted storage", () => {
  it("keeps write storage unavailable without a wrapping key", () => {
    expect(loadLoanAiProviderConfig({})).toMatchObject({
      allowLive: false,
      fallbackConversationModel: "gpt-4.1-mini-2025-04-14",
    });
    expect(loadLoanAiProviderConfig({}).encryptionKey).toBeUndefined();
    expect(
      loadLoanAiProviderConfig({ LOAN_AI_PROVIDER_ENCRYPTION_KEY: "" })
        .encryptionKey,
    ).toBeUndefined();
  });
  it.each([
    "not-base64",
    Buffer.alloc(31).toString("base64"),
    Buffer.alloc(33).toString("base64"),
    Buffer.alloc(32).toString("base64") + "\n",
  ])("rejects invalid wrapping key %s", (value) => {
    expect(() =>
      loadLoanAiProviderConfig({ LOAN_AI_PROVIDER_ENCRYPTION_KEY: value }),
    ).toThrow(/32-byte/);
  });
  it("never includes invalid fallback secrets in errors", () => {
    expect(() =>
      loadLoanAiProviderConfig({ OPENAI_API_KEY: "private-short-key" }),
    ).toThrow("Invalid OpenAI provider fallback configuration");
  });
  it("rejects arbitrary model names", () => {
    expect(() =>
      loadLoanAiProviderConfig({ LOAN_RESPONSE_MODEL: "unapproved" }),
    ).toThrow(/fallback configuration/);
  });
  it("authenticates workspace, ciphertext and wrapping key while using fresh nonces", () => {
    const key = randomBytes(32),
      secret = "test-only-key-12345678901234567890";
    const a = encryptApiKey(key, "workspace-a", secret),
      b = encryptApiKey(key, "workspace-a", secret);
    expect(a).not.toBe(b);
    expect(a).not.toContain(secret);
    expect(decryptApiKey(key, "workspace-a", a)).toBe(secret);
    expect(() => decryptApiKey(key, "workspace-b", a)).toThrow();
    expect(() => decryptApiKey(randomBytes(32), "workspace-a", a)).toThrow();
    const parts = a.split(":");
    parts[3] = Buffer.alloc(40).toString("base64");
    expect(() => decryptApiKey(key, "workspace-a", parts.join(":"))).toThrow();
  });
  it("binds connection results to key, both models and workspace", () => {
    const key = randomBytes(32),
      value = {
        apiKey: "test-only-private-1234567890",
        conversationModel: "model-a",
        documentModel: "model-b",
      };
    const hash = configurationFingerprint(key, "workspace-a", value);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    for (const changed of [
      { ...value, apiKey: "changed" },
      { ...value, conversationModel: "changed" },
      { ...value, documentModel: "changed" },
    ])
      expect(configurationFingerprint(key, "workspace-a", changed)).not.toBe(
        hash,
      );
    expect(configurationFingerprint(key, "workspace-b", value)).not.toBe(hash);
  });
});
