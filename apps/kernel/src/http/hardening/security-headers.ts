import type { onRequestHookHandler } from "fastify";

export interface SecurityHeadersOptions {
  /** HSTS is effective only over HTTPS and should be enabled at one trusted layer. */
  readonly includeStrictTransportSecurity?: boolean;
}

export interface ResponseHeaderWriter {
  header(name: string, value: string): unknown;
}

export const DEFAULT_API_SECURITY_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), geolocation=(), microphone=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });

const STRICT_TRANSPORT_SECURITY = "max-age=31536000; includeSubDomains";

export function securityHeaders(
  options: SecurityHeadersOptions = {},
): Readonly<Record<string, string>> {
  if (options.includeStrictTransportSecurity !== true) {
    return DEFAULT_API_SECURITY_HEADERS;
  }

  return Object.freeze({
    ...DEFAULT_API_SECURITY_HEADERS,
    "strict-transport-security": STRICT_TRANSPORT_SECURITY,
  });
}

export function applySecurityHeaders(
  reply: ResponseHeaderWriter,
  headers: Readonly<Record<string, string>> = DEFAULT_API_SECURITY_HEADERS,
): void {
  for (const [name, value] of Object.entries(headers)) {
    reply.header(name, value);
  }
}

export function createSecurityHeadersHook(
  options: SecurityHeadersOptions = {},
): onRequestHookHandler {
  const headers = securityHeaders(options);

  return (_request, reply, done) => {
    applySecurityHeaders(reply, headers);
    done();
  };
}
