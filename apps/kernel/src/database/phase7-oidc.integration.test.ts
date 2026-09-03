import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresFederatedIdentityRepository } from "@durbash/iam/postgres";
import { PostgresConnection } from "@durbash/infra/postgres";
import { workspaceId } from "@durbash/shared";

import {
  loadTestConfig,
  principalA,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const config = loadTestConfig();
let connection: PostgresConnection;
let identities: PostgresFederatedIdentityRepository;

describe("Phase 7 federated identity resolution", () => {
  beforeAll(async () => {
    connection = new PostgresConnection({
      url: config.database.url,
      poolMin: 0,
      poolMax: 1,
      applicationName: "durbash-phase7-oidc-test",
      statementTimeoutMs: config.database.statementTimeoutMs,
      lockTimeoutMs: config.database.lockTimeoutMs,
    });
    await connection.assertRuntimeRole("durbash_app");
    identities = new PostgresFederatedIdentityRepository(connection);
  });

  afterAll(async () => connection?.destroy());

  it("maps the exact external subject through an active tenant membership", async () => {
    await expect(
      identities.findActive({
        workspaceId: workspaceId(workspaceA),
        issuer: "development",
        subject: "durbash-demo-owner",
      }),
    ).resolves.toEqual({
      principalId: principalA,
      principalType: "HUMAN",
    });
  });

  it("cannot reuse a valid external subject in a foreign workspace", async () => {
    await expect(
      identities.findActive({
        workspaceId: workspaceId(workspaceB),
        issuer: "development",
        subject: "durbash-demo-owner",
      }),
    ).resolves.toBeNull();
  });

  it("requires the exact configured issuer and subject", async () => {
    await expect(
      identities.findActive({
        workspaceId: workspaceId(workspaceA),
        issuer: "https://identity.example.test",
        subject: "durbash-demo-owner",
      }),
    ).resolves.toBeNull();
    await expect(
      identities.findActive({
        workspaceId: workspaceId(workspaceA),
        issuer: "development",
        subject: "unknown-subject",
      }),
    ).resolves.toBeNull();
  });
});
