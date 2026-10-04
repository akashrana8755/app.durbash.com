import {
  providerThrottled,
  type PostgresLoanProviderBudget,
} from "../composition/postgres-loan-provider-budget.js";
import type { LoanResponseSender } from "../loan-response/contracts.js";
import type { LoanWorkerConfig } from "./worker-config.js";
import { sha256 } from "@durbash/shared";
import { markLoanProviderDispatch } from "../loan-observability/provider-dispatch.js";

type ProviderBudget = Pick<PostgresLoanProviderBudget, "reserve" | "block">;

/** Conservative reservation, not a tokenizer. Binary OCR input is budgeted
 * separately; its base64 byte count is not a meaningful text token estimate. */
export function estimateLoanProviderTokens(body: string): number {
  let binaryTokens = 0;
  const parsed: unknown = JSON.parse(body);
  const text = JSON.stringify(parsed, (key, value: unknown) => {
    if (
      (key === "image_url" || key === "file_data") &&
      typeof value === "string" &&
      value.startsWith("data:")
    ) {
      binaryTokens += key === "file_data" ? 90000 : 6000;
      return "[binary input]";
    }
    return value;
  });
  const output =
    typeof parsed === "object" &&
    parsed !== null &&
    "max_output_tokens" in parsed
      ? Number(parsed.max_output_tokens)
      : 16384;
  return (
    Buffer.byteLength(text, "utf8") +
    binaryTokens +
    (Number.isSafeInteger(output) && output > 0 ? output : 16384)
  );
}
export function createBudgetedOpenAiFetch(
  budget: ProviderBudget,
  config: LoanWorkerConfig,
  request: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (
      url !== "https://api.openai.com/v1/responses" ||
      typeof init?.body !== "string"
    ) {
      const error = new Error("Unsupported budgeted provider request");
      markLoanProviderDispatch(error, false);
      throw error;
    }
    // Repairs and second rounds both use this fetch, so every physical request
    // consumes a reservation. OCR shares the same workspace-wide allowance.
    try {
      await budget.reserve(
        "openai",
        { requests: 1, tokens: estimateLoanProviderTokens(init.body) },
        {
          windowMs: 60000,
          requests: config.aiRequestsPerMinute,
          tokens: config.aiTokensPerMinute,
        },
      );
    } catch (error) {
      markLoanProviderDispatch(error, false);
      throw error;
    }
    let response: Response;
    try {
      response = await request(input, init);
    } catch (error) {
      markLoanProviderDispatch(error, true);
      throw error;
    }
    if (response.status === 429) {
      const raw = response.headers.get("retry-after");
      const seconds =
        raw && /^\d+(?:\.\d+)?$/u.test(raw)
          ? Number(raw) * 1000
          : raw
            ? Date.parse(raw) - Date.now()
            : 60000;
      const retryAfterMs = Number.isFinite(seconds)
        ? Math.max(1000, Math.min(300000, Math.ceil(seconds)))
        : 60000;
      try {
        await budget.block("openai", retryAfterMs);
      } catch (error) {
        markLoanProviderDispatch(error, true, 429);
        await response.body?.cancel().catch(() => {});
        throw error;
      }
      try {
        await response.body?.cancel();
      } catch (error) {
        markLoanProviderDispatch(error, true, 429);
        throw error;
      }
      throw Object.assign(providerThrottled(retryAfterMs), {
        providerAttempted: true,
        httpStatus: 429,
      });
    }
    return response;
  };
}
export function withLoanSendBudget<T extends LoanResponseSender>(
  sender: T,
  budget: ProviderBudget,
  config: LoanWorkerConfig,
): T {
  const beforeDispatch: NonNullable<
    LoanResponseSender["beforeDispatch"]
  > = async (input) => {
    await sender.beforeDispatch?.(input);
    const key = `send:${sha256(input.accountId)}`;
    // This is a message budget; a media upload is not a second sent message.
    const cost = 1;
    // Reserve part of each account's allowance for customer/advisor replies.
    if (input.kind === "LAUNCH" || input.kind === "FOLLOW_UP")
      await budget.reserve(
        `${key}:bulk`,
        { requests: cost },
        { windowMs: 1000, requests: Math.max(cost, config.sendsPerSecond - 2) },
      );
    await budget.reserve(
      key,
      { requests: cost },
      { windowMs: 1000, requests: config.sendsPerSecond },
    );
  };
  // The same transport also exposes media lookup/download methods. Bind every
  // method/getter to its original receiver so class-private fields keep working.
  return new Proxy(sender, {
    get(target, property) {
      if (property === "beforeDispatch") return beforeDispatch;
      const value: unknown = Reflect.get(target, property, target);
      const bound: unknown =
        typeof value === "function" ? value.bind(target) : value;
      return bound;
    },
  });
}
