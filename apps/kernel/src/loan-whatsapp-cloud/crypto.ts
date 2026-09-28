import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import type { LoanWhatsappCloudCredentials } from "./contracts.js";
export interface CloudSecrets {
  readonly accessToken: string;
  readonly appSecret: string;
  readonly verifyToken: string;
}
const aad = (workspace: string, connectionId: string) =>
  Buffer.from(`durbash:loan-whatsapp-cloud:v1:${workspace}:${connectionId}`);
export function encryptCloudSecrets(
  key: Buffer,
  workspace: string,
  connectionId: string,
  secrets: CloudSecrets,
): string {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(workspace, connectionId));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(secrets), "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}
export function decryptCloudSecrets(
  key: Buffer,
  workspace: string,
  connectionId: string,
  envelope: string,
): CloudSecrets {
  const [version, nonce, tag, encoded, extra] = envelope.split(":");
  if (version !== "v1" || !nonce || !tag || !encoded || extra !== undefined)
    throw new Error("Invalid encrypted WhatsApp credential");
  const iv = Buffer.from(nonce, "base64"),
    authTag = Buffer.from(tag, "base64");
  if (iv.length !== 12 || authTag.length !== 16)
    throw new Error("Invalid encrypted WhatsApp credential");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad(workspace, connectionId));
  decipher.setAuthTag(authTag);
  const secrets: unknown = JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(encoded, "base64")),
      decipher.final(),
    ]).toString("utf8"),
  );
  if (
    !secrets ||
    typeof secrets !== "object" ||
    !("accessToken" in secrets) ||
    typeof secrets.accessToken !== "string" ||
    !("appSecret" in secrets) ||
    typeof secrets.appSecret !== "string" ||
    !("verifyToken" in secrets) ||
    typeof secrets.verifyToken !== "string"
  )
    throw new Error("Invalid encrypted WhatsApp credential");
  return {
    accessToken: secrets.accessToken,
    appSecret: secrets.appSecret,
    verifyToken: secrets.verifyToken,
  };
}
export function cloudConfigurationFingerprint(
  key: Buffer,
  workspace: string,
  connectionId: string,
  credentials: LoanWhatsappCloudCredentials,
): string {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "loan-whatsapp-cloud:v1",
        workspace,
        connectionId,
        credentials.phoneNumberId,
        credentials.wabaId,
        credentials.appId,
        credentials.accessToken,
        credentials.appSecret,
        credentials.graphVersion,
      ]),
    )
    .digest("hex");
}
