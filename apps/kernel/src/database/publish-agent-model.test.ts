import { describe, expect, it } from "vitest";

import {
  AgentModelMutationError,
  parseAgentModelMutationCommand,
  publishAgentModel,
} from "./publish-agent-model.js";

const identifiers = [
  "--workspace-id",
  "00000000-0000-7000-8000-000000000001",
  "--agent-id",
  "00000000-0000-7000-8000-000000000201",
  "--actor-id",
  "00000000-0000-7000-8000-000000000101",
  "--expected-current-version",
  "7",
] as const;

function baseEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "development",
    ALLOW_AGENT_MODEL_CONFIG_MUTATION: "true",
    MIGRATION_DATABASE_URL:
      "postgresql://durbash_migrator@localhost:5432/durbash",
    LLM_PROVIDER: "openai",
    LLM_MODEL: "gpt-4.1-mini-2025-04-14",
    ALLOW_LIVE_LLM: "true",
    OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
  };
}

describe("parseAgentModelMutationCommand", () => {
  it("admits only an explicitly opted-in pinned OpenAI publication", () => {
    expect(
      parseAgentModelMutationCommand(
        ["openai", "--", ...identifiers],
        baseEnvironment(),
      ),
    ).toEqual({
      databaseUrl: "postgresql://durbash_migrator@localhost:5432/durbash",
      input: {
        workspaceId: "00000000-0000-7000-8000-000000000001",
        agentId: "00000000-0000-7000-8000-000000000201",
        actorId: "00000000-0000-7000-8000-000000000101",
        expectedCurrentVersion: 7,
        provider: "openai",
        model: "gpt-4.1-mini-2025-04-14",
      },
    });
  });

  it("publishes a new fake rollback snapshot without retaining live selection", () => {
    const env = baseEnvironment();
    delete env["LLM_PROVIDER"];
    delete env["LLM_MODEL"];
    delete env["ALLOW_LIVE_LLM"];
    delete env["OPENAI_DATA_EGRESS_ACKNOWLEDGED"];

    expect(
      parseAgentModelMutationCommand(["fake", ...identifiers], env).input,
    ).toMatchObject({ provider: "fake", model: "scripted-phase1" });
  });

  it.each([
    ["missing environment", { NODE_ENV: undefined }],
    ["production", { NODE_ENV: "production" }],
    ["environment alias", { NODE_ENV: "prod" }],
    ["mutation opt-in", { ALLOW_AGENT_MODEL_CONFIG_MUTATION: "false" }],
    ["provider opt-in", { LLM_PROVIDER: "fake" }],
    ["live opt-in", { ALLOW_LIVE_LLM: "false" }],
    ["egress acknowledgment", { OPENAI_DATA_EGRESS_ACKNOWLEDGED: "false" }],
    ["pinned model", { LLM_MODEL: "gpt-4.1-mini" }],
    ["migration credential", { MIGRATION_DATABASE_URL: undefined }],
  ])("fails closed when %s is invalid", (_label, override) => {
    const env = { ...baseEnvironment(), ...override };
    expect(() =>
      parseAgentModelMutationCommand(["openai", ...identifiers], env),
    ).toThrow(AgentModelMutationError);
  });

  it.each([
    [
      "remote host",
      "postgresql://durbash_migrator@database.example.com:5432/durbash",
    ],
    ["wrong role", "postgresql://operator@localhost:5432/durbash"],
    ["implicit port", "postgresql://durbash_migrator@localhost/durbash"],
    [
      "different database",
      "postgresql://durbash_migrator@localhost:5432/production_clone",
    ],
    [
      "query override",
      "postgresql://durbash_migrator@localhost:5432/durbash?options=-c%20role%3Dpostgres",
    ],
    [
      "fragment",
      "postgresql://durbash_migrator@localhost:5432/durbash#production",
    ],
  ])("rejects a %s migration target", (_label, databaseUrl) => {
    expect(() =>
      parseAgentModelMutationCommand(["openai", ...identifiers], {
        ...baseEnvironment(),
        MIGRATION_DATABASE_URL: databaseUrl,
      }),
    ).toThrow(AgentModelMutationError);
  });

  it.each([
    ["unknown target", ["anthropic", ...identifiers]],
    ["unknown argument", ["openai", ...identifiers, "--force", "true"]],
    ["duplicate argument", ["openai", ...identifiers, ...identifiers]],
    ["invalid UUID", ["openai", ...identifiers.slice(0, 1), "not-a-uuid"]],
    ["unsafe version", ["openai", ...identifiers.slice(0, -1), "2147483647"]],
  ])("rejects %s", (_label, args) => {
    expect(() =>
      parseAgentModelMutationCommand(args, baseEnvironment()),
    ).toThrow(AgentModelMutationError);
  });
});

describe("publishAgentModel input boundary", () => {
  const input = {
    workspaceId: "00000000-0000-7000-8000-000000000001",
    agentId: "00000000-0000-7000-8000-000000000201",
    actorId: "00000000-0000-7000-8000-000000000101",
    expectedCurrentVersion: 7,
    provider: "openai" as const,
    model: "gpt-4.1-mini-2025-04-14",
  };

  it("rejects an unsafe database target before opening a connection", async () => {
    await expect(
      publishAgentModel(
        "postgresql://durbash_migrator@database.example.com:5432/durbash",
        input,
      ),
    ).rejects.toThrow(AgentModelMutationError);
  });

  it("rejects a provider/model mismatch before opening a connection", async () => {
    await expect(
      publishAgentModel(
        "postgresql://durbash_migrator@localhost:5432/durbash",
        { ...input, model: "gpt-4.1-mini" },
      ),
    ).rejects.toThrow(AgentModelMutationError);
  });

  it("rejects coercible database and UUID objects without invoking coercion", async () => {
    let coercions = 0;
    const coercible = {
      toString() {
        coercions += 1;
        return "postgresql://durbash_migrator@localhost:5432/durbash";
      },
    };

    await expect(
      publishAgentModel(coercible as unknown as string, input),
    ).rejects.toThrow(AgentModelMutationError);
    await expect(
      publishAgentModel(
        "postgresql://durbash_migrator@localhost:5432/durbash",
        { ...input, workspaceId: coercible as unknown as string },
      ),
    ).rejects.toThrow(AgentModelMutationError);
    expect(coercions).toBe(0);
  });
});
