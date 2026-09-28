import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadLoanWhatsappCloudConfig } from "./config.js";
import {
  encryptCloudSecrets,
  decryptCloudSecrets,
  cloudConfigurationFingerprint,
} from "./crypto.js";
import { encryptApiKey } from "../loan-ai-provider/crypto.js";
describe("WhatsApp Cloud configuration and secret storage", () => {
  it("defaults to no writable storage and no live requests", () => {
    expect(loadLoanWhatsappCloudConfig({})).toEqual({
      graphVersion: "v23.0",
      allowLive: false,
    });
  });
  it("accepts a dedicated key or the existing AI wrapping key", () => {
    const key = randomBytes(32);
    expect(
      loadLoanWhatsappCloudConfig({
        LOAN_AI_PROVIDER_ENCRYPTION_KEY: key.toString("base64"),
      }).encryptionKey,
    ).toEqual(key);
    expect(
      loadLoanWhatsappCloudConfig({
        LOAN_WHATSAPP_CLOUD_ENCRYPTION_KEY: key.toString("base64"),
        LOAN_AI_PROVIDER_ENCRYPTION_KEY: "invalid",
      }).encryptionKey,
    ).toEqual(key);
  });
  it.each([
    "invalid",
    Buffer.alloc(31).toString("base64"),
    `${Buffer.alloc(32).toString("base64")}\n`,
  ])("rejects malformed key without echoing it", (value) => {
    expect(() =>
      loadLoanWhatsappCloudConfig({
        LOAN_WHATSAPP_CLOUD_ENCRYPTION_KEY: value,
      }),
    ).toThrow(
      "WhatsApp Cloud encryption key must be a canonical base64-encoded 32-byte secret",
    );
  });
  it.each([
    "http://example.com",
    "https://private:secret@example.com",
    "https://example.com/path",
    "https://example.com?token=secret",
  ])("rejects unsafe callback origin %s", (value) => {
    expect(() =>
      loadLoanWhatsappCloudConfig({
        LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL: value,
      }),
    ).toThrow(/public HTTPS origin/);
  });
  it("binds encryption to workspace, connection and purpose with fresh nonces", () => {
    const key = randomBytes(32),
      value = {
        accessToken: "private-access-token",
        appSecret: "private-app-secret",
        verifyToken: "private-verify-token",
      };
    const a = encryptCloudSecrets(key, "workspace-a", "connection-a", value);
    expect(
      encryptCloudSecrets(key, "workspace-a", "connection-a", value),
    ).not.toBe(a);
    expect(decryptCloudSecrets(key, "workspace-a", "connection-a", a)).toEqual(
      value,
    );
    expect(() =>
      decryptCloudSecrets(key, "workspace-b", "connection-a", a),
    ).toThrow();
    expect(() =>
      decryptCloudSecrets(key, "workspace-a", "connection-b", a),
    ).toThrow();
    expect(() =>
      decryptCloudSecrets(randomBytes(32), "workspace-a", "connection-a", a),
    ).toThrow();
    expect(() =>
      decryptCloudSecrets(
        key,
        "workspace-a",
        "connection-a",
        encryptApiKey(key, "workspace-a", JSON.stringify(value)),
      ),
    ).toThrow();
    const pieces = a.split(":");
    pieces[3] = Buffer.alloc(64).toString("base64");
    expect(() =>
      decryptCloudSecrets(key, "workspace-a", "connection-a", pieces.join(":")),
    ).toThrow();
  });
  it("invalidates validation when any provider identity, secret or Graph version changes", () => {
    const key = randomBytes(32),
      value = {
        phoneNumberId: "1",
        wabaId: "2",
        appId: "3",
        accessToken: "private-token",
        appSecret: "private-app-secret",
        graphVersion: "v23.0",
      };
    const original = cloudConfigurationFingerprint(
      key,
      "workspace",
      "connection",
      value,
    );
    for (const field of Object.keys(value))
      expect(
        cloudConfigurationFingerprint(key, "workspace", "connection", {
          ...value,
          [field]: "changed",
        }),
      ).not.toBe(original);
  });
});
