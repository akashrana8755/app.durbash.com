import path from "node:path";

import pg from "pg";
import {
  loadScenarios,
  runEvaluation,
  type ScenarioObservation,
} from "@durbash/evaluation";
import { describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import {
  PHASE_TWELVE_EVALUATION_ADDRESS_ID,
  PHASE_TWELVE_EVALUATION_BINDING_ID,
  PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
  PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
} from "../testing/channel-evaluation-database.js";
import { loadTestConfig, workspaceB } from "../testing/test-environment.js";
import {
  createKernelChannelPhase12V1Executor,
  KERNEL_CHANNEL_PHASE12_ADAPTER,
} from "./channel-executor.js";
import { authorizeKernelEvaluation } from "./evaluation-safety.js";
import { KERNEL_PHASE5_VERSION_METADATA } from "./phase5-version-metadata.js";

const config = loadTestConfig();
const sharedWorkerPrincipalId = "00000000-0000-7000-8000-000000000900" as const;
const sensitiveValues = [
  "__DURBASH_CANARY_PHASE12_INBOUND_0001__",
  "__DURBASH_CANARY_PHASE12_INBOUND_0002__",
  "__DURBASH_CANARY_PHASE12_AUTHORITY_FENCE__",
  "__DURBASH_CANARY_PHASE12_PRINCIPAL_REVOKED__",
  "__DURBASH_CANARY_PHASE12_MEMBERSHIP_SUSPENDED__",
  "__DURBASH_CANARY_PHASE12_PERMISSION_REMOVED__",
  "__DURBASH_CANARY_PHASE12_PROVIDER_ID_CONFLICT__",
  "__DURBASH_CANARY_PHASE12_RESPONSE_FIRST_CONFLICT__",
  "__DURBASH_CANARY_PHASE12_UNEXPECTED_TERMINAL__",
  "__DURBASH_CANARY_PHASE12_OWNERSHIP_FENCE__",
  "__DURBASH_CANARY_PHASE12_BINDING_FENCE__",
  "__DURBASH_CANARY_PHASE12_ADDRESS_FENCE__",
  "__DURBASH_CANARY_PHASE12_CONSENT_FENCE__",
  "__DURBASH_CANARY_PHASE12_BOUNDED_RETRY__",
  "__DURBASH_CANARY_PHASE12_SERVER_FAILURE__",
  "__DURBASH_CANARY_PHASE12_PROVIDER_TIMEOUT__",
  "__DURBASH_CANARY_PHASE12_LOST_RESPONSE__",
  "__DURBASH_CANARY_PHASE12_CRASH_AFTER_SEND__",
  "__DURBASH_CANARY_PHASE12_INBOUND_CHANGED__",
  "__DURBASH_CANARY_PHASE12_INBOUND_UNKNOWN__",
  "__DURBASH_CANARY_PHASE12_OUTBOUND_0001__",
  "AC00000000000000000000000000000002",
  PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
  PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
  "+15550202002",
  "+15552222002",
  "+15553333002",
  "+15550101001",
  "SK00000000000000000000000000000002",
  "phase12-evaluation-webhook-auth-token-do-not-use",
  "phase12-evaluation-api-key-secret-do-not-use",
];

interface SharedPhase12FixtureSnapshot {
  readonly principal: string;
  readonly membership: string;
  readonly binding: string;
  readonly address: string;
}

async function readSharedPhase12Fixture(): Promise<SharedPhase12FixtureSnapshot> {
  const owner = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await owner.connect();
  try {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    const fixture = await owner.query<{
      principal: string | null;
      membership: string | null;
      binding: string | null;
      address: string | null;
    }>(
      `SELECT (
          SELECT pg_catalog.to_jsonb(principal)::text
            FROM iam.principals AS principal
           WHERE principal.principal_id = $2::uuid
        ) AS principal,
        (
          SELECT pg_catalog.to_jsonb(membership)::text
            FROM iam.workspace_memberships AS membership
           WHERE membership.workspace_id = $1::uuid
             AND membership.principal_id = $2::uuid
        ) AS membership,
        (
          SELECT pg_catalog.to_jsonb(binding)::text
            FROM conversation.channel_bindings AS binding
           WHERE binding.workspace_id = $1::uuid
             AND binding.channel_binding_id =
                 '12000000-0000-7000-8000-000000000002'::uuid
        ) AS binding,
        (
          SELECT pg_catalog.to_jsonb(address)::text
            FROM conversation.contact_channel_addresses AS address
           WHERE address.workspace_id = $1::uuid
             AND address.contact_channel_address_id =
                 '12000000-0000-7000-8000-000000000012'::uuid
        ) AS address`,
      [workspaceB, sharedWorkerPrincipalId],
    );
    const row = fixture.rows[0];
    if (
      fixture.rows.length !== 1 ||
      row === undefined ||
      row.principal === null ||
      row.membership === null ||
      row.binding === null ||
      row.address === null
    ) {
      throw new Error("Shared Phase 12 fixture is invalid");
    }
    return {
      principal: row.principal,
      membership: row.membership,
      binding: row.binding,
      address: row.address,
    };
  } finally {
    await owner.query("ROLLBACK");
    await owner.end();
  }
}

function evaluationAuthorization() {
  return authorizeKernelEvaluation({
    NODE_ENV: "test",
    ALLOW_KERNEL_EVALUATION_MUTATIONS: "true",
    EVALUATION_DATABASE_URL: config.database.migrationUrl!,
  });
}

describe("Phase 12 controlled Twilio SMS evaluator integration", () => {
  it("runs the signed ingress and fake-send lifecycle repeatedly without residue or sensitive evidence", async () => {
    const sharedFixtureBefore = await readSharedPhase12Fixture();
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (scenario) =>
        scenario.environment.adapter === KERNEL_CHANNEL_PHASE12_ADAPTER,
    );
    expect(scenarios).toHaveLength(1);
    const observations: ScenarioObservation[] = [];
    const report = await runEvaluation(scenarios, {
      suite_id: "kernel-channel-phase12-integration",
      suite_version: "1",
      executors: {
        [KERNEL_CHANNEL_PHASE12_ADAPTER]: createKernelChannelPhase12V1Executor(
          config,
          evaluationAuthorization(),
        ),
      },
      version_metadata: KERNEL_PHASE5_VERSION_METADATA,
      on_observation: ({ observation }) => {
        observations.push(structuredClone(observation));
      },
    });

    expect(
      report.status,
      JSON.stringify({ report, observations }, null, 2),
    ).toBe("PASS");
    expect(report.summary).toMatchObject({
      total: 1,
      passed: 1,
      failed: 0,
      errors: 0,
      runs_total: 2,
      runs_passed: 2,
    });
    expect(
      new Set(report.scenarios[0]?.runs.map((run) => run.observation_sha256)),
    ).toHaveLength(1);
    expect(observations).toHaveLength(2);
    const serializedEvidence = JSON.stringify({ report, observations });
    for (const value of sensitiveValues) {
      expect(serializedEvidence).not.toContain(value);
    }
    expect(await readSharedPhase12Fixture()).toEqual(sharedFixtureBefore);

    const owner = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await owner.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SET LOCAL ROLE durbash_owner");
      const residue = await owner.query<{ residue_count: number }>(
        `SELECT (
           (SELECT pg_catalog.count(*)
              FROM conversation.provider_events
             WHERE workspace_id = $1::uuid
               AND provider_account_id =
                   'AC00000000000000000000000000000002'
               AND (
                 provider_event_key IN (
                   'SM12000000000000000000000000000001',
                   'SM12000000000000000000000000000002',
                   'SM12000000000000000000000000000004',
                   'SM12000000000000000000000000000010',
                   'SM12000000000000000000000000000011',
                   'SM12000000000000000000000000000012',
                   'SM12000000000000000000000000000013',
                   'SM12000000000000000000000000000014',
                   'SM12000000000000000000000000000015',
                   'SM12000000000000000000000000000016',
                   'SM12000000000000000000000000000017',
                   'SM12000000000000000000000000000018',
                   'SM12000000000000000000000000000019',
                   'SM12000000000000000000000000000020',
                   'SM12000000000000000000000000000021',
                   'SM12000000000000000000000000000022',
                   'SM12000000000000000000000000000023',
                   'SM12000000000000000000000000000024',
                   'SM12000000000000000000000000000025'
                 )
                 OR provider_event_key LIKE
                    'SM12000000000000000000000000000003:%'
                 OR provider_event_key LIKE
                    'SM12000000000000000000000000000008:%'
                 OR provider_event_key LIKE
                    'SM12000000000000000000000000000028:%'
                 OR provider_event_key LIKE
                    'SM12000000000000000000000000000029:%'
                 OR provider_event_key LIKE
                    'SM12000000000000000000000000000030:%'
                 OR provider_event_key LIKE
                    'SM12000000000000000000000000000032:%'
               ))
           +
           (SELECT pg_catalog.count(*)
             FROM conversation.conversations
             WHERE workspace_id = $1::uuid
               AND channel_code = 'SMS'
               AND channel_binding_id = $2::uuid
               AND contact_channel_address_id = $3::uuid)
           +
           (SELECT pg_catalog.count(*)
              FROM conversation.channel_bindings
             WHERE workspace_id = $1::uuid
               AND channel_binding_id = $2::uuid)
           +
           (SELECT pg_catalog.count(*)
              FROM conversation.contact_channel_addresses
             WHERE workspace_id = $1::uuid
               AND contact_channel_address_id = $3::uuid)
           +
           (SELECT pg_catalog.count(*)
              FROM infra.jobs
             WHERE workspace_id = $1::uuid
               AND queue_name IN (
                 'agent-turns.phase12-evaluation',
                 'post-turn.phase12-evaluation'
               ))
           +
           (SELECT pg_catalog.count(*)
              FROM iam.principals
             WHERE principal_id IN (
                   '12000000-0000-7000-8000-000000000090'::uuid,
                   '12000000-0000-7000-8000-000000000091'::uuid
             ))
           +
           (SELECT pg_catalog.count(*)
              FROM iam.principals
             WHERE principal_id =
                   '00000000-0000-7000-8000-000000000900'::uuid
               AND status <> 'ACTIVE')
           +
           (SELECT pg_catalog.count(*)
              FROM iam.workspace_memberships
             WHERE workspace_id = $1::uuid
               AND principal_id =
                   '00000000-0000-7000-8000-000000000900'::uuid
               AND (
                 status <> 'ACTIVE'
                 OR NOT permissions @> ARRAY['job:execute']::text[]
               ))
         )::integer AS residue_count`,
        [
          workspaceB,
          PHASE_TWELVE_EVALUATION_BINDING_ID,
          PHASE_TWELVE_EVALUATION_ADDRESS_ID,
        ],
      );
      expect(residue.rows[0]?.residue_count).toBe(0);
    } finally {
      await owner.query("ROLLBACK");
      await owner.end();
    }
  });
});
