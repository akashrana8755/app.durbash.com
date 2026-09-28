import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import type { LoanAiRuntimeCredentials } from "./contracts.js";
const aad = (workspace: string) =>
  Buffer.from(`durbash:loan-ai-provider:v1:${workspace}`);
/** Versioned AEAD binds ciphertext to its workspace; the wrapping key stays outside PostgreSQL. */
export function encryptApiKey(
  key: Buffer,
  workspace: string,
  secret: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(workspace));
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}
export function decryptApiKey(
  key: Buffer,
  workspace: string,
  envelope: string,
): string {
  const [version, nonce, tag, encoded, extra] = envelope.split(":");
  if (version !== "v1" || !nonce || !tag || !encoded || extra !== undefined)
    throw new Error("Invalid encrypted provider credential");
  const iv = Buffer.from(nonce, "base64"),
    authTag = Buffer.from(tag, "base64");
  if (iv.length !== 12 || authTag.length !== 16)
    throw new Error("Invalid encrypted provider credential");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad(workspace));
  decipher.setAuthTag(authTag);
  return Buffer.concat([
    decipher.update(Buffer.from(encoded, "base64")),
    decipher.final(),
  ]).toString("utf8");
}
export function configurationFingerprint(
  key: Buffer,
  workspace: string,
  value: LoanAiRuntimeCredentials,
): string {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "v1",
        workspace,
        value.apiKey,
        value.conversationModel,
        value.documentModel,
      ]),
    )
    .digest("hex");
}
