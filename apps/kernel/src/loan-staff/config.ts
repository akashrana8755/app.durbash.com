export interface LoanStaffConfig {
  readonly applicationOrigin: string;
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly bootstrapOwnerEmail: string;
  readonly secureCookies: boolean;
  readonly sessionSeconds: number;
  readonly requiredAcr?: string;
}

/** Explicit opt-in: incomplete production identity configuration fails closed. */
export function loadLoanStaffConfig(
  env: NodeJS.ProcessEnv = process.env,
): LoanStaffConfig | undefined {
  if (env["LOAN_STAFF_ENABLED"] !== "true") return undefined;
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`Missing staff authentication setting: ${key}`);
    return value;
  };
  const endpoint = (key: string) => {
    const value = required(key);
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      (url.protocol !== "https:" &&
        !(
          env["NODE_ENV"] !== "production" &&
          local &&
          url.protocol === "http:"
        ))
    ) {
      throw new Error(
        `Staff authentication requires a trusted HTTPS URL: ${key}`,
      );
    }
    return value;
  };
  const applicationOrigin = endpoint("LOAN_STAFF_APPLICATION_ORIGIN");
  if (new URL(applicationOrigin).origin !== applicationOrigin)
    throw new Error(
      "LOAN_STAFF_APPLICATION_ORIGIN must be an origin without a path",
    );
  const bootstrapOwnerEmail = required(
    "LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL",
  ).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bootstrapOwnerEmail))
    throw new Error("Invalid bootstrap owner email");
  const sessionSeconds = Number(env["LOAN_STAFF_SESSION_SECONDS"] ?? 28800);
  if (
    !Number.isInteger(sessionSeconds) ||
    sessionSeconds < 300 ||
    sessionSeconds > 43200
  )
    throw new Error("Staff session duration must be 300–43200 seconds");
  return {
    applicationOrigin,
    issuer: endpoint("LOAN_STAFF_OIDC_ISSUER"),
    authorizationEndpoint: endpoint("LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT"),
    tokenEndpoint: endpoint("LOAN_STAFF_OIDC_TOKEN_ENDPOINT"),
    jwksUrl: endpoint("LOAN_STAFF_OIDC_JWKS_URL"),
    clientId: required("LOAN_STAFF_OIDC_CLIENT_ID"),
    clientSecret: required("LOAN_STAFF_OIDC_CLIENT_SECRET"),
    bootstrapOwnerEmail,
    secureCookies: applicationOrigin.startsWith("https:"),
    sessionSeconds,
    ...(env["LOAN_STAFF_REQUIRED_ACR"]
      ? { requiredAcr: env["LOAN_STAFF_REQUIRED_ACR"] }
      : {}),
  };
}
