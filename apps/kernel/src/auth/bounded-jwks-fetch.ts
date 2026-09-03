import type { FetchImplementation } from "jose";

export const OIDC_JWKS_MAX_RESPONSE_BYTES = 128 * 1024;
export const OIDC_JWKS_MAX_KEYS = 32;
export const OIDC_JWK_MAX_MEMBERS = 24;
export const OIDC_JWK_MAX_MEMBER_NAME_BYTES = 64;
export const OIDC_JWK_MAX_STRING_BYTES = 8 * 1024;
export const OIDC_JWK_MAX_ARRAY_ITEMS = 8;
export const OIDC_JWKS_DEPENDENCY_ERROR_CODE = "DURBASH_JWKS_RESPONSE_INVALID";

const utf8 = new TextEncoder();

interface BoundedJwksFetchOptions {
  readonly transport?: FetchImplementation;
  readonly failureCooldownMs?: number;
  readonly currentTime?: () => number;
}

function jwksDependencyFailure(): Error {
  return Object.assign(new Error("Remote JWKS dependency unavailable"), {
    code: OIDC_JWKS_DEPENDENCY_ERROR_CODE,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasBoundedUtf8Length(value: string, maximum: number): boolean {
  return utf8.encode(value).byteLength <= maximum;
}

function validateJwkMember(value: unknown): void {
  if (typeof value === "string") {
    if (!hasBoundedUtf8Length(value, OIDC_JWK_MAX_STRING_BYTES)) {
      throw jwksDependencyFailure();
    }
    return;
  }
  if (typeof value === "boolean") return;
  if (
    Array.isArray(value) &&
    value.length <= OIDC_JWK_MAX_ARRAY_ITEMS &&
    value.every(
      (entry) =>
        typeof entry === "string" &&
        hasBoundedUtf8Length(entry, OIDC_JWK_MAX_STRING_BYTES),
    )
  ) {
    return;
  }
  throw jwksDependencyFailure();
}

function validateJwk(value: unknown): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw jwksDependencyFailure();
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > OIDC_JWK_MAX_MEMBERS) {
    throw jwksDependencyFailure();
  }
  for (const [name, member] of entries) {
    if (
      name.length === 0 ||
      !hasBoundedUtf8Length(name, OIDC_JWK_MAX_MEMBER_NAME_BYTES)
    ) {
      throw jwksDependencyFailure();
    }
    validateJwkMember(member);
  }
}

function parseBoundedJwks(body: Uint8Array): {
  keys: Record<string, unknown>[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw jwksDependencyFailure();
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["keys"])) {
    throw jwksDependencyFailure();
  }
  const keys = parsed["keys"];
  if (keys.length > OIDC_JWKS_MAX_KEYS) {
    throw jwksDependencyFailure();
  }
  const boundedKeys = keys.map((key) => {
    validateJwk(key);
    return key;
  });

  // Only the RFC 7517 key-set member is forwarded. Unrecognized top-level
  // extensions are not part of key selection and need not enter jose's cache.
  return { keys: boundedKeys };
}

async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body === null || response.body.locked) return;
  await response.body.cancel().catch(() => undefined);
}

async function readBoundedBody(response: Response): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^(0|[1-9]\d*)$/.test(declaredLength)) {
      await cancelResponseBody(response);
      throw jwksDependencyFailure();
    }
    const parsedLength = Number(declaredLength);
    if (
      !Number.isSafeInteger(parsedLength) ||
      parsedLength > OIDC_JWKS_MAX_RESPONSE_BYTES
    ) {
      await cancelResponseBody(response);
      throw jwksDependencyFailure();
    }
  }

  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const result: unknown = await reader.read();
      if (!isRecord(result) || typeof result["done"] !== "boolean") {
        throw jwksDependencyFailure();
      }
      if (result["done"]) break;
      const value = result["value"];
      if (!(value instanceof Uint8Array)) throw jwksDependencyFailure();
      received += value.byteLength;
      if (received > OIDC_JWKS_MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw jwksDependencyFailure();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (response.body.locked) {
      await reader.cancel().catch(() => undefined);
    }
    throw error;
  }

  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export function createBoundedJwksFetch(
  options: BoundedJwksFetchOptions = {},
): FetchImplementation {
  const transport = options.transport ?? fetch;
  const failureCooldownMs = options.failureCooldownMs ?? 30_000;
  const currentTime = options.currentTime ?? Date.now;
  if (!Number.isInteger(failureCooldownMs) || failureCooldownMs < 0) {
    throw new RangeError(
      "JWKS failure cooldown must be a non-negative integer",
    );
  }
  let retryAfter = 0;
  const markUnavailable = (): void => {
    retryAfter = currentTime() + failureCooldownMs;
  };

  return async (url, requestOptions) => {
    if (currentTime() < retryAfter) throw jwksDependencyFailure();

    let response: Response;
    try {
      response = await transport(url, requestOptions);
    } catch {
      markUnavailable();
      if (requestOptions.signal.aborted) throw requestOptions.signal.reason;
      throw jwksDependencyFailure();
    }
    if (response.status !== 200) {
      markUnavailable();
      await cancelResponseBody(response);
      return response;
    }

    let bounded: ReturnType<typeof parseBoundedJwks>;
    try {
      bounded = parseBoundedJwks(await readBoundedBody(response));
    } catch (error) {
      markUnavailable();
      if (requestOptions.signal.aborted) {
        throw requestOptions.signal.reason ?? error;
      }
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === OIDC_JWKS_DEPENDENCY_ERROR_CODE
      ) {
        throw error;
      }
      throw jwksDependencyFailure();
    }
    retryAfter = 0;
    return new Response(JSON.stringify(bounded), {
      status: 200,
      headers: { "content-type": "application/jwk-set+json" },
    });
  };
}
