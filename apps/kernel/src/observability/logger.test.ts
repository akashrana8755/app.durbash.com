import { Writable } from "node:stream";

import { describe, expect, it } from "vitest";

import { loadConfig } from "../config/index.js";
import { createLogger } from "./logger.js";

describe("logging redaction", () => {
  it("removes configured secret canaries", async () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const logger = createLogger(
      loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: "postgres://app:test@localhost:5432/test",
        DEV_JWT_SECRET: "a-test-secret-that-is-at-least-32-bytes",
        LOG_PRETTY: "false",
      }),
      sink,
    );
    const canary = "ONLY_SECRET_CANARY";

    logger.info({
      authorization: canary,
      headers: { authorization: canary },
      openaiApiKey: canary,
      KNOWLEDGE_QA_OPENAI_API_KEY: canary,
      config: { knowledgeGeneration: { apiKey: canary } },
      nested: {
        databaseUrl: canary,
        apiKey: canary,
        deeper: { token: canary, openaiApiKey: canary },
      },
    });
    await new Promise<void>((resolve) => sink.end(resolve));

    expect(chunks.join("")).not.toContain(canary);
    expect(chunks.join("")).toContain("[REDACTED]");
  });
});
