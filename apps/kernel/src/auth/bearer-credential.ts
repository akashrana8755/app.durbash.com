import { applicationFailure } from "@durbash/shared";

const maximumBearerTokenLength = 16_384;

export function authenticationFailure(): Error {
  return applicationFailure({
    code: "AUTHENTICATION_REQUIRED",
    category: "AUTHENTICATION",
    retryable: false,
    safeMessage: "A valid bearer credential is required",
  });
}

export function parseBearerToken(authorization: string | undefined): string {
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(authorization ?? "");
  const token = match?.[1];
  if (token === undefined || token.length > maximumBearerTokenLength) {
    throw authenticationFailure();
  }
  return token;
}
