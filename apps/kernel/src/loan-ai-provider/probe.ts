import type {
  LoanAiProviderErrorCode,
  LoanAiRuntimeCredentials,
} from "./contracts.js";
export interface LoanAiProviderProbeResult {
  readonly success: boolean;
  readonly errorCode: LoanAiProviderErrorCode | null;
}
export interface LoanAiProviderProbe {
  test(
    credentials: LoanAiRuntimeCredentials,
  ): Promise<LoanAiProviderProbeResult>;
}
let activeTests = 0;
const SYNTHETIC_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
/** Sends only synthetic input, never documents, conversation history or customer data. */
export class OpenAiProviderProbe implements LoanAiProviderProbe {
  constructor(private readonly request: typeof fetch = globalThis.fetch) {}
  async test(
    credentials: LoanAiRuntimeCredentials,
  ): Promise<LoanAiProviderProbeResult> {
    if (activeTests >= 2) return { success: false, errorCode: "RATE_LIMITED" };
    activeTests++;
    try {
      const signal = AbortSignal.timeout(30_000);
      const outcomes = await Promise.all([
        this.check(
          credentials.apiKey,
          credentials.conversationModel,
          false,
          signal,
        ),
        this.check(credentials.apiKey, credentials.documentModel, true, signal),
      ]);
      const errorCode = outcomes.find((value) => value !== null) ?? null;
      return { success: errorCode === null, errorCode };
    } finally {
      activeTests--;
    }
  }
  private async check(
    apiKey: string,
    model: string,
    vision: boolean,
    signal: AbortSignal,
  ): Promise<LoanAiProviderErrorCode | null> {
    try {
      const response = await this.request(
        "https://api.openai.com/v1/responses",
        {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            model,
            store: false,
            stream: false,
            max_output_tokens: 32,
            tools: [],
            input: [
              {
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: vision
                      ? "This is a synthetic connectivity test image. Reply only OK if you can inspect the image."
                      : "This is a synthetic connectivity test. Reply only OK.",
                  },
                  ...(vision
                    ? [
                        {
                          type: "input_image",
                          image_url: SYNTHETIC_PNG,
                          detail: "low",
                        },
                      ]
                    : []),
                ],
              },
            ],
          }),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) return "INVALID_KEY";
        if (response.status === 403 || response.status === 404)
          return "MODEL_UNAVAILABLE";
        if (response.status === 429) return "RATE_LIMITED";
        return "PROVIDER_UNAVAILABLE";
      }
      const reader = response.body?.getReader();
      if (!reader) return "INVALID_RESPONSE";
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const next = (await reader.read()) as {
            done: boolean;
            value: Uint8Array;
          };
          if (next.done) break;
          size += next.value.byteLength;
          if (size > 16_384) {
            await reader.cancel();
            return "INVALID_RESPONSE";
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (
        !record(value) ||
        value["status"] !== "completed" ||
        !Array.isArray(value["output"])
      )
        return "INVALID_RESPONSE";
      const output: unknown[] = value["output"];
      const hasText = output.some(
        (item) =>
          record(item) &&
          item["type"] === "message" &&
          Array.isArray(item["content"]) &&
          (item["content"] as unknown[]).some(
            (part) =>
              record(part) &&
              part["type"] === "output_text" &&
              typeof part["text"] === "string" &&
              part["text"].trim() === "OK",
          ),
      );
      return hasText ? null : "INVALID_RESPONSE";
    } catch {
      return signal.aborted ? "TIMEOUT" : "PROVIDER_UNAVAILABLE";
    }
  }
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
