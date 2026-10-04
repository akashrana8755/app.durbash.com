export interface LoanObservabilityConfig {
  readonly enabled: boolean;
  readonly endpoint?: string;
  readonly metricsToken?: string;
  readonly pricing: Record<
    string,
    {
      inputPerMillionUsd: number;
      outputPerMillionUsd: number;
      cachedInputPerMillionUsd: number;
    }
  >;
}

/** Deployment-only configuration. Rates are snapshots, never inferred usage. */
export function loadLoanObservabilityConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanObservabilityConfig {
  const flag = env["LOAN_OBSERVABILITY_ENABLED"] ?? "true";
  if (!["true", "false"].includes(flag))
    throw new Error("LOAN_OBSERVABILITY_ENABLED must be true or false");
  const endpoint = env["LOAN_OTLP_TRACES_ENDPOINT"] || undefined;
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error(
        "LOAN_OTLP_TRACES_ENDPOINT must be an HTTP(S) traces endpoint",
      );
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/v1/traces"
    )
      throw new Error(
        "LOAN_OTLP_TRACES_ENDPOINT must end in /v1/traces without credentials or a query",
      );
  }
  const metricsToken = env["LOAN_METRICS_TOKEN"] || undefined;
  if (metricsToken && !/^[A-Za-z0-9_-]{32,128}$/u.test(metricsToken))
    throw new Error(
      "LOAN_METRICS_TOKEN must contain 32–128 URL-safe characters",
    );
  let pricing: LoanObservabilityConfig["pricing"] = {};
  const raw = env["LOAN_AI_PRICING_JSON"];
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !parsed ||
        Array.isArray(parsed) ||
        typeof parsed !== "object" ||
        Object.keys(parsed).length > 20
      )
        throw new Error();
      const rates = [
        "inputPerMillionUsd",
        "outputPerMillionUsd",
        "cachedInputPerMillionUsd",
      ];
      for (const [model, rate] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        if (
          !/^[a-zA-Z0-9._-]{1,128}$/u.test(model) ||
          !rate ||
          Array.isArray(rate) ||
          typeof rate !== "object" ||
          Object.keys(rate).length !== rates.length ||
          !rates.every((key) => {
            const value = (rate as Record<string, unknown>)[key];
            return (
              typeof value === "number" &&
              Number.isFinite(value) &&
              value >= 0 &&
              value <= 10_000
            );
          })
        )
          throw new Error();
      }
      pricing = parsed as LoanObservabilityConfig["pricing"];
    } catch {
      throw new Error(
        "LOAN_AI_PRICING_JSON must map model names to three nonnegative USD rates per million tokens",
      );
    }
  }
  return {
    enabled: flag === "true",
    pricing,
    ...(endpoint ? { endpoint } : {}),
    ...(metricsToken ? { metricsToken } : {}),
  };
}
