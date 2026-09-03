import { describe, expect, it } from "vitest";

import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import { PrincipalRateLimiter } from "./principal-rate-limiter.js";

function actor(workspace: string, principal: string): ActorContext {
  return Object.freeze({
    requestId: requestId("00000000-0000-7000-8000-000000000901"),
    traceId: traceId("00000000-0000-7000-8000-000000000902"),
    workspaceId: workspaceId(workspace),
    principalId: principalId(principal),
    principalType: "HUMAN",
    authenticationMethod: "DEV_JWT",
    membershipRole: "OWNER",
    grantedPermissions: [],
    permissionsVersion: 1,
  });
}

const actorA = actor(
  "00000000-0000-7000-8000-000000000001",
  "00000000-0000-7000-8000-000000000101",
);
const actorB = actor(
  "00000000-0000-7000-8000-000000000002",
  "00000000-0000-7000-8000-000000000102",
);

describe("PrincipalRateLimiter", () => {
  it("separates read, write, and tenant-principal buckets", () => {
    let now = 1000;
    const limiter = new PrincipalRateLimiter({
      windowMs: 10_000,
      readLimit: 2,
      writeLimit: 1,
      maxPrincipals: 10,
      now: () => now,
    });

    limiter.consume(actorA, "GET");
    limiter.consume(actorA, "GET");
    expect(() => limiter.consume(actorA, "GET")).toThrow(
      /rate limit was exceeded/,
    );
    limiter.consume(actorA, "POST");
    expect(() => limiter.consume(actorA, "POST")).toThrow(
      /rate limit was exceeded/,
    );
    expect(() => limiter.consume(actorB, "GET")).not.toThrow();

    now += 10_000;
    expect(() => limiter.consume(actorA, "GET")).not.toThrow();
    expect(() => limiter.consume(actorA, "POST")).not.toThrow();
  });

  it("bounds remembered principals with least-recently-used eviction", () => {
    const limiter = new PrincipalRateLimiter({
      windowMs: 10_000,
      readLimit: 1,
      writeLimit: 1,
      maxPrincipals: 1,
      now: () => 1000,
    });

    limiter.consume(actorA, "GET");
    limiter.consume(actorB, "GET");
    expect(limiter.size()).toBe(1);
    expect(() => limiter.consume(actorA, "GET")).not.toThrow();
  });
});
