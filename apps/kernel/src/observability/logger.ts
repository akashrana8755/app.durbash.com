import pino, { type DestinationStream, type Logger } from "pino";

import type { KernelConfig } from "../config/index.js";

export function createLogger(
  config: KernelConfig,
  destination?: DestinationStream,
): Logger {
  const transport = config.logging.pretty
    ? pino.transport({
        target: "pino-pretty",
        options: {
          colorize: true,
          singleLine: true,
          translateTime: "SYS:standard",
        },
      })
    : undefined;

  return pino(
    {
      level: config.logging.level,
      base: {
        service: "durbash-kernel",
        environment: config.environment,
      },
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "authorization",
          "cookie",
          "token",
          "secret",
          "password",
          "apiKey",
          "openaiApiKey",
          "OPENAI_API_KEY",
          "KNOWLEDGE_QA_OPENAI_API_KEY",
          "headers.authorization",
          "request.headers.authorization",
          "databaseUrl",
          "prompt",
          "messageText",
          "toolArguments",
          "toolResult",
          "*.authorization",
          "*.databaseUrl",
          "*.password",
          "*.secret",
          "*.token",
          "*.apiKey",
          "*.openaiApiKey",
          "*.*.authorization",
          "*.*.databaseUrl",
          "*.*.password",
          "*.*.secret",
          "*.*.token",
          "*.*.apiKey",
          "*.*.openaiApiKey",
        ],
        censor: "[REDACTED]",
      },
      serializers: {
        req(request: {
          id?: string;
          method?: string;
          routeOptions?: { url?: string };
        }) {
          return {
            requestId: request.id,
            method: request.method,
            route: request.routeOptions?.url,
          };
        },
        res(response: { statusCode?: number }) {
          return { statusCode: response.statusCode };
        },
        err(error: { name?: string; code?: string; retryable?: boolean }) {
          return {
            type: error.name,
            code: error.code,
            retryable: error.retryable,
          };
        },
      },
    },
    transport ?? destination,
  );
}
