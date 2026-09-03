import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadTestConfig } from "../testing/test-environment.js";
import {
  AgentModelMutationError,
  publishAgentModel,
} from "./publish-agent-model.js";

const config = loadTestConfig();
const workspaceId = "30000000-0000-7000-8000-000000000011";
const actorId = "30000000-0000-7000-8000-000000000101";
const agentId = "30000000-0000-7000-8000-000000000201";
const initialConfigId = "30000000-0000-7000-8000-000000000301";

describe("Phase 11 agent model publication", () => {
  beforeAll(async () => {
    await removeFixture();
    await installFixture();
  });

  afterAll(async () => {
    await removeFixture();
  });

  it("publishes immutable live and rollback snapshots with optimistic audit evidence", async () => {
    await expect(
      publishAgentModel(config.database.migrationUrl!, {
        workspaceId,
        agentId,
        actorId: "30000000-0000-7000-8000-000000000199",
        expectedCurrentVersion: 1,
        provider: "openai",
        model: "gpt-4.1-mini-2025-04-14",
      }),
    ).rejects.toThrow(AgentModelMutationError);

    const liveInput = {
      workspaceId,
      agentId,
      actorId,
      expectedCurrentVersion: 1,
      provider: "openai" as const,
      model: "gpt-4.1-mini-2025-04-14",
    };
    const livePublication = publishAgentModel(
      config.database.migrationUrl!,
      liveInput,
    );
    liveInput.model = "mutated-after-validation";
    const live = await livePublication;
    expect(live).toMatchObject({
      configVersion: 2,
      provider: "openai",
      model: "gpt-4.1-mini-2025-04-14",
    });

    await expect(
      publishAgentModel(config.database.migrationUrl!, {
        workspaceId,
        agentId,
        actorId,
        expectedCurrentVersion: 1,
        provider: "fake",
        model: "scripted-phase1",
      }),
    ).rejects.toThrow(/did not match the expected version/u);

    const rollback = await publishAgentModel(config.database.migrationUrl!, {
      workspaceId,
      agentId,
      actorId,
      expectedCurrentVersion: 2,
      provider: "fake",
      model: "scripted-phase1",
    });
    expect(rollback).toMatchObject({
      configVersion: 3,
      provider: "fake",
      model: "scripted-phase1",
    });

    const evidence = await readEvidence();
    expect(evidence.agent).toEqual({
      active_config_version_id: rollback.configVersionId,
      current_config_version: 3,
    });
    expect(evidence.configs).toEqual([
      {
        agent_config_version_id: initialConfigId,
        version: 1,
        model_provider: "fake",
        model_name: "scripted-phase1",
        system_prompt: "Phase 11 immutable publication fixture.",
        config: { allowed_tools: [], temperature: 0 },
        created_by_principal_id: actorId,
      },
      {
        agent_config_version_id: live.configVersionId,
        version: 2,
        model_provider: "openai",
        model_name: "gpt-4.1-mini-2025-04-14",
        system_prompt: "Phase 11 immutable publication fixture.",
        config: { allowed_tools: [], temperature: 0 },
        created_by_principal_id: null,
      },
      {
        agent_config_version_id: rollback.configVersionId,
        version: 3,
        model_provider: "fake",
        model_name: "scripted-phase1",
        system_prompt: "Phase 11 immutable publication fixture.",
        config: { allowed_tools: [], temperature: 0 },
        created_by_principal_id: null,
      },
    ]);
    expect(evidence.audit).toEqual([
      {
        actor_type: "SYSTEM",
        actor_principal_id: null,
        action: "agent.model_config.published",
        before_state: {
          configVersion: 1,
          model: "scripted-phase1",
          provider: "fake",
        },
        after_state: {
          configVersion: 2,
          model: "gpt-4.1-mini-2025-04-14",
          provider: "openai",
        },
        metadata: {
          executor: "durbash_migrator",
          source: "phase11-operator-command",
        },
      },
      {
        actor_type: "SYSTEM",
        actor_principal_id: null,
        action: "agent.model_config.published",
        before_state: {
          configVersion: 2,
          model: "gpt-4.1-mini-2025-04-14",
          provider: "openai",
        },
        after_state: {
          configVersion: 3,
          model: "scripted-phase1",
          provider: "fake",
        },
        metadata: {
          executor: "durbash_migrator",
          source: "phase11-operator-command",
        },
      },
    ]);
  });
});

async function installFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `INSERT INTO platform.workspaces (
         workspace_id, slug, display_name, status, settings
       ) VALUES ($1::uuid, 'phase11-model-publisher',
                 'Phase 11 model publisher', 'ACTIVE', '{}'::jsonb)`,
      [workspaceId],
    );
    await client.query(
      `INSERT INTO iam.principals (
         principal_id, principal_type, identity_provider, external_subject,
         display_name, status, metadata
       ) VALUES ($1::uuid, 'HUMAN', 'phase11-test',
                 'phase11-model-publisher', 'Phase 11 operator', 'ACTIVE',
                 '{}'::jsonb)`,
      [actorId],
    );
    await client.query(
      `INSERT INTO iam.workspace_memberships (
         workspace_id, principal_id, role, permissions, status
       ) VALUES ($1::uuid, $2::uuid, 'OPERATOR', '{}'::text[], 'ACTIVE')`,
      [workspaceId, actorId],
    );
    await client.query(
      `INSERT INTO agent.agents (
         workspace_id, agent_id, slug, display_name, status,
         current_config_version, active_config_version_id,
         created_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, 'phase11-publisher-agent',
                 'Phase 11 publisher agent', 'ACTIVE', 1, $3::uuid, $4::uuid)`,
      [workspaceId, agentId, initialConfigId, actorId],
    );
    await client.query(
      `INSERT INTO agent.agent_config_versions (
         workspace_id, agent_config_version_id, agent_id, version,
         lifecycle_status, system_prompt, model_provider, model_name, config,
         created_by_principal_id, published_at
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'PUBLISHED',
                 'Phase 11 immutable publication fixture.', 'fake',
                 'scripted-phase1',
                 '{"allowed_tools":[],"temperature":0}'::jsonb,
                 $4::uuid, pg_catalog.clock_timestamp())`,
      [workspaceId, initialConfigId, agentId, actorId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      "DELETE FROM audit.audit_events WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    await client.query(
      "DELETE FROM platform.workspaces WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    await client.query(
      "DELETE FROM iam.principals WHERE principal_id = $1::uuid",
      [actorId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function readEvidence(): Promise<{
  readonly agent: {
    readonly active_config_version_id: string;
    readonly current_config_version: number;
  };
  readonly configs: readonly {
    readonly agent_config_version_id: string;
    readonly version: number;
    readonly model_provider: string;
    readonly model_name: string;
    readonly system_prompt: string;
    readonly config: Record<string, unknown>;
    readonly created_by_principal_id: string | null;
  }[];
  readonly audit: readonly {
    readonly actor_type: string;
    readonly actor_principal_id: string | null;
    readonly action: string;
    readonly before_state: Record<string, unknown>;
    readonly after_state: Record<string, unknown>;
    readonly metadata: Record<string, unknown>;
  }[];
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const agent = await client.query<{
      active_config_version_id: string;
      current_config_version: number;
    }>(
      `SELECT active_config_version_id, current_config_version::integer
           FROM agent.agents
          WHERE workspace_id = $1::uuid AND agent_id = $2::uuid`,
      [workspaceId, agentId],
    );
    const configs = await client.query<{
      agent_config_version_id: string;
      version: number;
      model_provider: string;
      model_name: string;
      system_prompt: string;
      config: Record<string, unknown>;
      created_by_principal_id: string | null;
    }>(
      `SELECT agent_config_version_id, version, model_provider, model_name,
                system_prompt, config, created_by_principal_id
           FROM agent.agent_config_versions
          WHERE workspace_id = $1::uuid AND agent_id = $2::uuid
          ORDER BY version`,
      [workspaceId, agentId],
    );
    const audit = await client.query<{
      actor_type: string;
      actor_principal_id: string | null;
      action: string;
      before_state: Record<string, unknown>;
      after_state: Record<string, unknown>;
      metadata: Record<string, unknown>;
    }>(
      `SELECT actor_type, actor_principal_id, action, before_state, after_state,
              metadata
           FROM audit.audit_events
          WHERE workspace_id = $1::uuid
          ORDER BY occurred_at, audit_event_id`,
      [workspaceId],
    );
    await client.query("COMMIT");
    if (agent.rows[0] === undefined) throw new Error("fixture agent missing");
    return {
      agent: agent.rows[0],
      configs: configs.rows,
      audit: audit.rows,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
