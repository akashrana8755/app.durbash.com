import { fileURLToPath } from "node:url";
import path from "node:path";

import pg from "pg";

import { OPENAI_STATELESS_RESPONSES_MODELS } from "@durbash/llm";

const PINNED_OPENAI_MODELS = new Set<string>(OPENAI_STATELESS_RESPONSES_MODELS);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type AgentModelMutationTarget = "openai" | "fake";

export interface AgentModelMutationInput {
  readonly workspaceId: string;
  readonly agentId: string;
  /** Active OWNER/OPERATOR approval reference; this command does not authenticate it. */
  readonly actorId: string;
  readonly expectedCurrentVersion: number;
  readonly provider: AgentModelMutationTarget;
  readonly model: string;
}

export interface AgentModelMutationCommand {
  readonly databaseUrl: string;
  readonly input: AgentModelMutationInput;
}

export interface AgentModelMutationResult {
  readonly configVersionId: string;
  readonly configVersion: number;
  readonly provider: AgentModelMutationTarget;
  readonly model: string;
}

interface ActiveAgentConfigRow {
  readonly active_config_version_id: string;
  readonly current_config_version: string | number;
  readonly system_prompt: string;
  readonly model_provider: string;
  readonly model_name: string;
  readonly config: Record<string, unknown>;
}

export class AgentModelMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentModelMutationError";
  }
}

/**
 * Parses the operator-only command without touching the database. Keeping this
 * boundary pure makes every billing/egress guard testable without credentials.
 */
export function parseAgentModelMutationCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): AgentModelMutationCommand {
  const [target, ...rawArguments] = argv.filter((value) => value !== "--");
  if (target !== "openai" && target !== "fake") {
    throw new AgentModelMutationError(
      "The command target must be exactly openai or fake",
    );
  }
  if (env["NODE_ENV"] !== "development" && env["NODE_ENV"] !== "test") {
    throw new AgentModelMutationError(
      "Agent model mutation requires NODE_ENV=development or NODE_ENV=test",
    );
  }
  if (env["ALLOW_AGENT_MODEL_CONFIG_MUTATION"] !== "true") {
    throw new AgentModelMutationError(
      "ALLOW_AGENT_MODEL_CONFIG_MUTATION=true is required",
    );
  }

  const argumentsByName = parseNamedArguments(rawArguments);
  const workspaceId = requiredUuid(argumentsByName, "workspace-id");
  const agentId = requiredUuid(argumentsByName, "agent-id");
  const actorId = requiredUuid(argumentsByName, "actor-id");
  const expectedCurrentVersion = requiredPositiveInteger(
    argumentsByName,
    "expected-current-version",
  );
  const databaseUrl = requiredEnvironment(env, "MIGRATION_DATABASE_URL");
  assertPostgresUrl(databaseUrl);

  let model = "scripted-phase1";
  if (target === "openai") {
    if (
      env["LLM_PROVIDER"] !== "openai" ||
      env["ALLOW_LIVE_LLM"] !== "true" ||
      env["OPENAI_DATA_EGRESS_ACKNOWLEDGED"] !== "true"
    ) {
      throw new AgentModelMutationError(
        "OpenAI publication requires the live-provider and data-egress opt-ins",
      );
    }
    model = requiredEnvironment(env, "LLM_MODEL");
    if (!PINNED_OPENAI_MODELS.has(model)) {
      throw new AgentModelMutationError(
        "LLM_MODEL must be a pinned Phase 11 GPT-4.1 snapshot",
      );
    }
  }

  return Object.freeze({
    databaseUrl,
    input: Object.freeze({
      workspaceId,
      agentId,
      actorId,
      expectedCurrentVersion,
      provider: target,
      model,
    }),
  });
}

/**
 * Publishes a new immutable snapshot and switches the active pointer under one
 * row lock. It never edits seed data or mutates an existing config version.
 */
export async function publishAgentModel(
  databaseUrl: string,
  input: AgentModelMutationInput,
): Promise<AgentModelMutationResult> {
  assertPostgresUrl(databaseUrl);
  // Capture every caller-owned field before validation and before the first
  // asynchronous boundary. Database writes and audit evidence must describe
  // the exact provider/model tuple that passed the allowlist.
  const mutation = snapshotMutationInput(input);
  assertMutationInput(mutation);
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const current = await client.query<ActiveAgentConfigRow>(
      `SELECT agent_row.active_config_version_id,
              agent_row.current_config_version,
              config.system_prompt,
              config.model_provider,
              config.model_name,
              config.config
         FROM agent.agents AS agent_row
         JOIN agent.agent_config_versions AS config
           ON config.workspace_id = agent_row.workspace_id
          AND config.agent_id = agent_row.agent_id
          AND config.agent_config_version_id = agent_row.active_config_version_id
         JOIN iam.workspace_memberships AS membership
           ON membership.workspace_id = agent_row.workspace_id
          AND membership.principal_id = $3::uuid
          AND membership.status = 'ACTIVE'
          AND membership.role IN ('OWNER', 'OPERATOR')
         JOIN iam.principals AS principal
           ON principal.principal_id = membership.principal_id
          AND principal.status = 'ACTIVE'
        WHERE agent_row.workspace_id = $1::uuid
          AND agent_row.agent_id = $2::uuid
          AND config.lifecycle_status = 'PUBLISHED'
        FOR UPDATE OF agent_row`,
      [mutation.workspaceId, mutation.agentId, mutation.actorId],
    );
    const row = current.rows[0];
    if (row === undefined) {
      throw new AgentModelMutationError(
        "The active agent or authorized operator was not found",
      );
    }
    const currentVersion = Number(row.current_config_version);
    if (currentVersion !== mutation.expectedCurrentVersion) {
      throw new AgentModelMutationError(
        "The active agent configuration version did not match the expected version",
      );
    }
    const nextVersion = currentVersion + 1;
    if (!Number.isSafeInteger(nextVersion)) {
      throw new AgentModelMutationError(
        "The next agent configuration version is outside the safe range",
      );
    }
    const nextConfig = structuredClone(row.config);
    nextConfig["temperature"] = 0;

    const inserted = await client.query<{ agent_config_version_id: string }>(
      `INSERT INTO agent.agent_config_versions (
         workspace_id, agent_id, version, lifecycle_status, system_prompt,
         model_provider, model_name, config, created_by_principal_id,
         published_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::integer, 'PUBLISHED', $4,
         $5, $6, $7::jsonb, NULL, pg_catalog.clock_timestamp()
       )
       RETURNING agent_config_version_id`,
      [
        mutation.workspaceId,
        mutation.agentId,
        nextVersion,
        row.system_prompt,
        mutation.provider,
        mutation.model,
        JSON.stringify(nextConfig),
      ],
    );
    const configVersionId = inserted.rows[0]?.agent_config_version_id;
    if (configVersionId === undefined) {
      throw new AgentModelMutationError(
        "The new agent configuration was not created",
      );
    }
    const updated = await client.query(
      `UPDATE agent.agents
          SET active_config_version_id = $3::uuid,
              current_config_version = $4::bigint,
              version = version + 1
        WHERE workspace_id = $1::uuid
          AND agent_id = $2::uuid
          AND active_config_version_id = $5::uuid
          AND current_config_version = $6::bigint`,
      [
        mutation.workspaceId,
        mutation.agentId,
        configVersionId,
        nextVersion,
        row.active_config_version_id,
        currentVersion,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new AgentModelMutationError(
        "The active agent configuration changed during publication",
      );
    }

    await client.query(
      `INSERT INTO audit.audit_events (
         workspace_id, actor_type, actor_principal_id, action, target_type,
         target_id, before_state, after_state, metadata
       ) VALUES (
         $1::uuid, 'SYSTEM', NULL, 'agent.model_config.published', 'agent',
         $2, $3::jsonb, $4::jsonb,
         '{"source":"phase11-operator-command","executor":"durbash_migrator"}'::jsonb
       )`,
      [
        mutation.workspaceId,
        mutation.agentId,
        JSON.stringify({
          configVersion: currentVersion,
          provider: row.model_provider,
          model: row.model_name,
        }),
        JSON.stringify({
          configVersion: nextVersion,
          provider: mutation.provider,
          model: mutation.model,
        }),
      ],
    );
    await client.query("COMMIT");
    return Object.freeze({
      configVersionId,
      configVersion: nextVersion,
      provider: mutation.provider,
      model: mutation.model,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

function snapshotMutationInput(
  input: AgentModelMutationInput,
): AgentModelMutationInput {
  return Object.freeze({
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    actorId: input.actorId,
    expectedCurrentVersion: input.expectedCurrentVersion,
    provider: input.provider,
    model: input.model,
  });
}

function parseNamedArguments(values: readonly string[]): Map<string, string> {
  if (values.length % 2 !== 0) {
    throw new AgentModelMutationError(
      "Every command argument must have a value",
    );
  }
  const result = new Map<string, string>();
  for (let index = 0; index < values.length; index += 2) {
    const name = values[index];
    const value = values[index + 1];
    if (
      name === undefined ||
      value === undefined ||
      !name.startsWith("--") ||
      value.startsWith("--")
    ) {
      throw new AgentModelMutationError("Command arguments are malformed");
    }
    const normalizedName = name.slice(2);
    if (
      ![
        "workspace-id",
        "agent-id",
        "actor-id",
        "expected-current-version",
      ].includes(normalizedName) ||
      result.has(normalizedName)
    ) {
      throw new AgentModelMutationError(
        "The command contains an unknown or duplicate argument",
      );
    }
    result.set(normalizedName, value);
  }
  return result;
}

function requiredUuid(
  values: ReadonlyMap<string, string>,
  name: string,
): string {
  const value = values.get(name);
  if (value === undefined || !UUID_PATTERN.test(value)) {
    throw new AgentModelMutationError(`--${name} must be a UUID`);
  }
  return value.toLowerCase();
}

function requiredPositiveInteger(
  values: ReadonlyMap<string, string>,
  name: string,
): number {
  const value = values.get(name);
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) {
    throw new AgentModelMutationError(`--${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed >= 2_147_483_647) {
    throw new AgentModelMutationError(`--${name} is outside the safe range`);
  }
  return parsed;
}

function requiredEnvironment(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new AgentModelMutationError(`${name} is required`);
  }
  return value;
}

function assertPostgresUrl(value: string): void {
  if (typeof value !== "string") {
    throw new AgentModelMutationError(
      "MIGRATION_DATABASE_URL must be a PostgreSQL URL",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AgentModelMutationError(
      "MIGRATION_DATABASE_URL must be a PostgreSQL URL",
    );
  }
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(
      parsed.hostname.toLowerCase(),
    ) ||
    parsed.username !== "durbash_migrator" ||
    parsed.port === "" ||
    parsed.pathname !== "/durbash" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new AgentModelMutationError(
      "MIGRATION_DATABASE_URL must identify the explicit loopback durbash database through durbash_migrator without a query or fragment",
    );
  }
}

function assertMutationInput(input: AgentModelMutationInput): void {
  for (const [value, name] of [
    [input.workspaceId, "workspaceId"],
    [input.agentId, "agentId"],
    [input.actorId, "actorId"],
  ] as const) {
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
      throw new AgentModelMutationError(`${name} must be a UUID`);
    }
  }
  if (
    !Number.isSafeInteger(input.expectedCurrentVersion) ||
    input.expectedCurrentVersion < 1 ||
    input.expectedCurrentVersion >= 2_147_483_647
  ) {
    throw new AgentModelMutationError(
      "expectedCurrentVersion is outside the safe range",
    );
  }
  if (
    (input.provider === "fake" && input.model !== "scripted-phase1") ||
    (input.provider === "openai" && !PINNED_OPENAI_MODELS.has(input.model)) ||
    (input.provider !== "fake" && input.provider !== "openai")
  ) {
    throw new AgentModelMutationError(
      "The requested provider and model combination is not allowed",
    );
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    path.resolve(entry) === fileURLToPath(import.meta.url)
  );
}

if (isMain()) {
  try {
    const command = parseAgentModelMutationCommand(
      process.argv.slice(2),
      process.env,
    );
    const result = await publishAgentModel(command.databaseUrl, command.input);
    process.stdout.write(
      `published ${result.provider}/${result.model} as immutable agent config version ${String(result.configVersion)}\n`,
    );
  } catch (error) {
    const message =
      error instanceof AgentModelMutationError
        ? error.message
        : "Unexpected database failure while publishing the agent model";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
