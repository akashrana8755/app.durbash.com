import type { FetchImplementation } from "jose";
import { describe, expect, it, vi } from "vitest";

import {
  createBoundedJwksFetch,
  OIDC_JWK_MAX_MEMBERS,
  OIDC_JWK_MAX_STRING_BYTES,
  OIDC_JWKS_DEPENDENCY_ERROR_CODE,
  OIDC_JWKS_MAX_KEYS,
  OIDC_JWKS_MAX_RESPONSE_BYTES,
} from "./bounded-jwks-fetch.js";

const requestOptions = {
  headers: new Headers(),
  method: "GET",
  redirect: "manual",
  signal: new AbortController().signal,
} as const;

function fetchResponse(response: Response): Promise<Response> {
  const transport: FetchImplementation = vi.fn().mockResolvedValue(response);
  return createBoundedJwksFetch({ transport })(
    "https://identity.example.test/jwks.json",
    requestOptions,
  );
}

function openResponse(
  status: number,
  headers?: Record<string, string>,
): { readonly response: Response; readonly cancel: ReturnType<typeof vi.fn> } {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{}"));
    },
    cancel,
  });
  return {
    response: new Response(body, {
      status,
      ...(headers === undefined ? {} : { headers }),
    }),
    cancel,
  };
}

describe("createBoundedJwksFetch", () => {
  it("accepts the exact body-byte boundary and removes root extensions", async () => {
    const empty = JSON.stringify({ keys: [], padding: "" });
    const body = JSON.stringify({
      keys: [],
      padding: "x".repeat(OIDC_JWKS_MAX_RESPONSE_BYTES - empty.length),
    });
    expect(new TextEncoder().encode(body)).toHaveLength(
      OIDC_JWKS_MAX_RESPONSE_BYTES,
    );

    const response = await fetchResponse(new Response(body, { status: 200 }));
    await expect(response.json()).resolves.toEqual({ keys: [] });
  });

  it("rejects declared and streamed bodies above the byte boundary", async () => {
    await expect(
      fetchResponse(
        new Response("{}", {
          status: 200,
          headers: {
            "content-length": String(OIDC_JWKS_MAX_RESPONSE_BYTES + 1),
          },
        }),
      ),
    ).rejects.toMatchObject({ code: OIDC_JWKS_DEPENDENCY_ERROR_CODE });

    await expect(
      fetchResponse(
        new Response("x".repeat(OIDC_JWKS_MAX_RESPONSE_BYTES + 1), {
          status: 200,
        }),
      ),
    ).rejects.toMatchObject({ code: OIDC_JWKS_DEPENDENCY_ERROR_CODE });
  });

  it("accepts exact key, member, and member-size limits", async () => {
    const keys = Array.from({ length: OIDC_JWKS_MAX_KEYS }, (_, index) => ({
      kty: "RSA",
      kid: `key-${index}`,
    }));
    await expect(
      (await fetchResponse(Response.json({ keys }))).json(),
    ).resolves.toEqual({ keys });

    const members = Object.fromEntries(
      Array.from({ length: OIDC_JWK_MAX_MEMBERS }, (_, index) => [
        `member-${index}`,
        index === 0 ? "x".repeat(OIDC_JWK_MAX_STRING_BYTES) : "x",
      ]),
    );
    await expect(
      (await fetchResponse(Response.json({ keys: [members] }))).json(),
    ).resolves.toEqual({ keys: [members] });
  });

  it("rejects excessive key counts, member counts, and member sizes", async () => {
    const invalidKeySets = [
      {
        keys: Array.from({ length: OIDC_JWKS_MAX_KEYS + 1 }, () => ({
          kty: "RSA",
        })),
      },
      {
        keys: [
          Object.fromEntries(
            Array.from({ length: OIDC_JWK_MAX_MEMBERS + 1 }, (_, index) => [
              `member-${index}`,
              "x",
            ]),
          ),
        ],
      },
      {
        keys: [{ kty: "RSA", n: "x".repeat(OIDC_JWK_MAX_STRING_BYTES + 1) }],
      },
    ];

    for (const jwks of invalidKeySets) {
      await expect(fetchResponse(Response.json(jwks))).rejects.toMatchObject({
        code: OIDC_JWKS_DEPENDENCY_ERROR_CODE,
      });
    }
  });

  it("cancels non-success and declared-overlimit response bodies", async () => {
    const unavailable = openResponse(503);
    await expect(fetchResponse(unavailable.response)).resolves.toBe(
      unavailable.response,
    );
    expect(unavailable.cancel).toHaveBeenCalledOnce();

    const overLimit = openResponse(200, {
      "content-length": String(OIDC_JWKS_MAX_RESPONSE_BYTES + 1),
    });
    await expect(fetchResponse(overLimit.response)).rejects.toMatchObject({
      code: OIDC_JWKS_DEPENDENCY_ERROR_CODE,
    });
    expect(overLimit.cancel).toHaveBeenCalledOnce();
  });

  it("wraps transport failures without exposing provider detail", async () => {
    const transport: FetchImplementation = vi
      .fn()
      .mockRejectedValue(new TypeError("getaddrinfo identity.internal"));
    await expect(
      createBoundedJwksFetch({ transport })(
        "https://identity.example.test/jwks.json",
        requestOptions,
      ),
    ).rejects.toMatchObject({ code: OIDC_JWKS_DEPENDENCY_ERROR_CODE });
  });

  it("suppresses repeated dependency fetches during the failure cooldown", async () => {
    let time = 1_000;
    const transport: FetchImplementation = vi
      .fn()
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const boundedFetch = createBoundedJwksFetch({
      transport,
      failureCooldownMs: 2_000,
      currentTime: () => time,
    });

    await expect(
      boundedFetch("https://identity.example.test/jwks.json", requestOptions),
    ).resolves.toMatchObject({ status: 503 });
    await expect(
      boundedFetch("https://identity.example.test/jwks.json", requestOptions),
    ).rejects.toMatchObject({ code: OIDC_JWKS_DEPENDENCY_ERROR_CODE });
    expect(transport).toHaveBeenCalledTimes(1);

    time += 2_000;
    await expect(
      boundedFetch("https://identity.example.test/jwks.json", requestOptions),
    ).resolves.toMatchObject({ status: 503 });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
