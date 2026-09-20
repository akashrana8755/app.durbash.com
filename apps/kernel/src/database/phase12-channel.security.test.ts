import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  agentA,
  agentB,
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const SERVICE_PRINCIPAL_ID = "00000000-0000-7000-8000-000000000900";
const CONTACT_ID = "10000000-0000-7000-8000-000000000001";
const CONVERSATION_ID = "12000000-0000-7000-8000-000000000061";
const MESSAGE_ID = "12000000-0000-7000-8000-000000000062";
const DELIVERY_ATTEMPT_ID = "12000000-0000-7000-8000-000000000063";
const PROVIDER_EVENT_ID = "12000000-0000-7000-8000-000000000064";
const MISMATCH_PROVIDER_EVENT_ID = "12000000-0000-7000-8000-000000000065";
const RESOLVER_BINDING_ID = "12000000-0000-7000-8000-000000000066";
const APP_DELIVERY_EVENT_ID = "12000000-0000-7000-8000-000000000068";
const OWNER_DELIVERY_EVENT_ID = "12000000-0000-7000-8000-000000000069";
const BINDING_A = "12000000-0000-7000-8000-000000000001";
const BINDING_B = "12000000-0000-7000-8000-000000000002";
const ADDRESS_A = "12000000-0000-7000-8000-000000000011";
const ADDRESS_B = "12000000-0000-7000-8000-000000000012";
const ACCOUNT_A = "AC00000000000000000000000000000001";
const ACCOUNT_B = "AC00000000000000000000000000000002";
const BUSINESS_ADDRESS_A = "+15550101001";
const RESOLVER_BUSINESS_ADDRESS = "+15550109961";
const CONTACT_ADDRESS_A = "+15551111001";
const CONTACT_ADDRESS_B = "+15552222002";
const PROVIDER_MESSAGE_A = `SM${"a".repeat(32)}`;
const PROVIDER_MESSAGE_B = `SM${"b".repeat(32)}`;

const reviewedTables = [
  "conversation.channel_bindings",
  "conversation.contact_channel_addresses",
  "conversation.conversations",
  "conversation.messages",
  "conversation.provider_events",
  "conversation.delivery_attempts",
  "conversation.delivery_events",
] as const;

const expectedTablePrivileges = {
  "durbash_app:conversation.channel_bindings": ["SELECT"],
  "durbash_app:conversation.contact_channel_addresses": ["SELECT"],
  "durbash_app:conversation.conversations": ["INSERT", "SELECT"],
  "durbash_app:conversation.messages": ["INSERT", "SELECT"],
  "durbash_app:conversation.provider_events": ["INSERT", "SELECT"],
  "durbash_app:conversation.delivery_attempts": ["SELECT"],
  "durbash_app:conversation.delivery_events": ["INSERT", "SELECT"],
  "durbash_worker:conversation.channel_bindings": ["SELECT"],
  "durbash_worker:conversation.contact_channel_addresses": ["SELECT"],
  "durbash_worker:conversation.conversations": ["SELECT"],
  "durbash_worker:conversation.messages": ["INSERT", "SELECT"],
  "durbash_worker:conversation.provider_events": ["SELECT"],
  "durbash_worker:conversation.delivery_attempts": ["INSERT", "SELECT"],
  "durbash_worker:conversation.delivery_events": ["INSERT", "SELECT"],
} as const;

const appDeliveryAttemptUpdates = [
  "UPDATE:accepted_at",
  "UPDATE:completed_at",
  "UPDATE:conflicting_provider_message_id",
  "UPDATE:error_code",
  "UPDATE:provider_message_id",
  "UPDATE:provider_status",
  "UPDATE:retryable",
  "UPDATE:started_at",
  "UPDATE:status",
] as const;

const expectedColumnPrivileges = {
  "durbash_app:conversation.channel_bindings": [],
  "durbash_app:conversation.contact_channel_addresses": [],
  "durbash_app:conversation.conversations": [
    "UPDATE:last_message_sequence",
    "UPDATE:version",
  ],
  "durbash_app:conversation.messages": [
    "UPDATE:delivery_status",
    "UPDATE:provider_message_id",
  ],
  "durbash_app:conversation.provider_events": [
    "UPDATE:conversation_id",
    "UPDATE:failure_code",
    "UPDATE:message_id",
    "UPDATE:processed_at",
    "UPDATE:processing_status",
  ],
  "durbash_app:conversation.delivery_attempts": appDeliveryAttemptUpdates,
  "durbash_app:conversation.delivery_events": [],
  "durbash_worker:conversation.channel_bindings": [],
  "durbash_worker:conversation.contact_channel_addresses": [],
  "durbash_worker:conversation.conversations": [
    "UPDATE:automation_mode",
    "UPDATE:last_message_sequence",
    "UPDATE:ownership",
    "UPDATE:status",
    "UPDATE:version",
  ],
  "durbash_worker:conversation.messages": [
    "UPDATE:delivery_status",
    "UPDATE:provider_message_id",
  ],
  "durbash_worker:conversation.provider_events": [],
  "durbash_worker:conversation.delivery_attempts": [
    "UPDATE:accepted_at",
    "UPDATE:completed_at",
    "UPDATE:conflicting_provider_message_id",
    "UPDATE:error_code",
    "UPDATE:provider_message_id",
    "UPDATE:provider_request_id",
    "UPDATE:provider_response_fingerprint",
    "UPDATE:provider_status",
    "UPDATE:retryable",
    "UPDATE:started_at",
    "UPDATE:status",
  ],
  "durbash_worker:conversation.delivery_events": [],
} as const;

let owner: pg.Client;
let app: pg.Client;
let worker: pg.Client;
let resolverBindingDisabled = false;

describe.sequential("Phase 12 SMS channel database security", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    app = new pg.Client({ connectionString: config.database.url });
    worker = new pg.Client({ connectionString: config.database.workerUrl });
    await Promise.all([owner.connect(), app.connect(), worker.connect()]);
    await owner.query("SET ROLE durbash_owner");
    await cleanupFixtures();
    await installFixtures();
  });

  afterAll(async () => {
    try {
      if (owner !== undefined) {
        if (resolverBindingDisabled) {
          await owner.query(
            `UPDATE conversation.channel_bindings
                SET status = 'ACTIVE'
              WHERE workspace_id = $1::uuid
                AND channel_binding_id = $2::uuid`,
            [workspaceA, RESOLVER_BINDING_ID],
          );
        }
        await cleanupFixtures();
      }
    } finally {
      await Promise.all([owner?.end(), app?.end(), worker?.end()]);
    }
  });

  it("exposes exactly the reviewed table and column capabilities", async () => {
    const tablePrivileges = await directTablePrivileges();
    const columnPrivileges = await directColumnPrivileges();

    expect(tablePrivileges).toEqual(expectedTablePrivileges);
    expect(columnPrivileges).toEqual(expectedColumnPrivileges);
  });

  it("keeps response fields worker-only and attempt timestamps trigger-owned", async () => {
    for (const statement of [
      `UPDATE conversation.delivery_attempts
          SET provider_request_id = 'RQphase12appforbidden'
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
      `UPDATE conversation.delivery_attempts
          SET provider_response_fingerprint = '${"d".repeat(64)}'
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
      `UPDATE conversation.delivery_attempts
          SET updated_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
    ]) {
      await expectTenantError(
        app,
        SERVICE_PRINCIPAL_ID,
        statement,
        [workspaceA, DELIVERY_ATTEMPT_ID],
        "42501",
      );
    }

    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `UPDATE conversation.delivery_attempts
          SET updated_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
      [workspaceA, DELIVERY_ATTEMPT_ID],
      "42501",
    );

    await worker.query("BEGIN");
    try {
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        SERVICE_PRINCIPAL_ID,
      ]);
      const retained = await worker.query<{
        provider_request_id: string;
        provider_response_fingerprint: string;
      }>(
        `UPDATE conversation.delivery_attempts
            SET provider_request_id = 'RQphase12workerretained',
                provider_response_fingerprint = $3
          WHERE workspace_id = $1::uuid
            AND delivery_attempt_id = $2::uuid
        RETURNING provider_request_id, provider_response_fingerprint`,
        [workspaceA, DELIVERY_ATTEMPT_ID, "e".repeat(64)],
      );
      expect(retained.rows).toEqual([
        {
          provider_request_id: "RQphase12workerretained",
          provider_response_fingerprint: "e".repeat(64),
        },
      ]);
    } finally {
      await worker.query("ROLLBACK");
    }
  });

  it("forces the same tenant policy on every Phase 12 relation", async () => {
    const policies = await owner.query<{
      table_name: string;
      row_security: boolean;
      force_row_security: boolean;
      tenant_policy_present: boolean;
      owner_policy_present: boolean;
      tenant_qual: string | null;
      tenant_with_check: string | null;
    }>(
      `SELECT namespace.nspname || '.' || class.relname AS table_name,
              class.relrowsecurity AS row_security,
              class.relforcerowsecurity AS force_row_security,
              pg_catalog.bool_or(
                policy.polname = namespace.nspname || '_' || class.relname
                    || '_tenant_access'
                AND policy.polcmd = '*'
                AND policy.polroles @> ARRAY[
                  (SELECT oid FROM pg_catalog.pg_roles
                    WHERE rolname = 'durbash_app'),
                  (SELECT oid FROM pg_catalog.pg_roles
                    WHERE rolname = 'durbash_worker')
                ]::oid[]
              ) AS tenant_policy_present,
              pg_catalog.bool_or(
                policy.polname = namespace.nspname || '_' || class.relname
                    || '_owner_maintenance'
                AND policy.polcmd = '*'
              ) AS owner_policy_present,
              pg_catalog.max(pg_catalog.pg_get_expr(
                policy.polqual,
                policy.polrelid
              )) FILTER (
                WHERE policy.polname = namespace.nspname || '_'
                    || class.relname || '_tenant_access'
              ) AS tenant_qual,
              pg_catalog.max(pg_catalog.pg_get_expr(
                policy.polwithcheck,
                policy.polrelid
              )) FILTER (
                WHERE policy.polname = namespace.nspname || '_'
                    || class.relname || '_tenant_access'
              ) AS tenant_with_check
         FROM pg_catalog.pg_class AS class
         JOIN pg_catalog.pg_namespace AS namespace
           ON namespace.oid = class.relnamespace
         LEFT JOIN pg_catalog.pg_policy AS policy
           ON policy.polrelid = class.oid
        WHERE class.oid = ANY($1::regclass[])
        GROUP BY namespace.nspname, class.relname,
                 class.relrowsecurity, class.relforcerowsecurity
        ORDER BY table_name`,
      [reviewedTables],
    );

    expect(policies.rows).toHaveLength(reviewedTables.length);
    for (const policy of policies.rows) {
      expect(policy).toMatchObject({
        row_security: true,
        force_row_security: true,
        tenant_policy_present: true,
        owner_policy_present: true,
      });
      expect(policy.tenant_qual).toContain(
        "workspace_id = platform.current_workspace_id()",
      );
      expect(policy.tenant_with_check).toContain(
        "workspace_id = platform.current_workspace_id()",
      );
    }
  });

  it("isolates channel reads and rejects cross-tenant writes", async () => {
    for (const client of [app, worker]) {
      await client.query("BEGIN");
      try {
        const withoutContext = await client.query<{ count: string }>(
          `SELECT (
                    SELECT count(*)
                      FROM conversation.channel_bindings
                   ) + (
                    SELECT count(*)
                      FROM conversation.contact_channel_addresses
                   ) + (
                    SELECT count(*)
                      FROM conversation.provider_events
                   ) + (
                    SELECT count(*)
                      FROM conversation.delivery_attempts
                   ) + (
                    SELECT count(*)
                      FROM conversation.delivery_events
                   ) AS count`,
        );
        expect(withoutContext.rows[0]?.count).toBe("0");
      } finally {
        await client.query("ROLLBACK");
      }

      await client.query("BEGIN");
      try {
        await client.query("SELECT platform.set_tenant_context($1, $2)", [
          workspaceA,
          SERVICE_PRINCIPAL_ID,
        ]);
        const own = await client.query<{
          source: string;
          workspace_id: string;
        }>(
          `SELECT 'binding' AS source, workspace_id::text
             FROM conversation.channel_bindings
            WHERE channel_binding_id = $1::uuid
           UNION ALL
           SELECT 'address', workspace_id::text
             FROM conversation.contact_channel_addresses
            WHERE contact_channel_address_id = $2::uuid
           UNION ALL
           SELECT 'provider_event', workspace_id::text
             FROM conversation.provider_events
            WHERE provider_event_id = $3::uuid
           UNION ALL
           SELECT 'delivery_attempt', workspace_id::text
             FROM conversation.delivery_attempts
            WHERE delivery_attempt_id = $4::uuid
           ORDER BY source`,
          [BINDING_A, ADDRESS_A, PROVIDER_EVENT_ID, DELIVERY_ATTEMPT_ID],
        );
        expect(own.rows).toEqual([
          { source: "address", workspace_id: workspaceA },
          { source: "binding", workspace_id: workspaceA },
          { source: "delivery_attempt", workspace_id: workspaceA },
          { source: "provider_event", workspace_id: workspaceA },
        ]);

        const foreign = await client.query(
          `SELECT 1
             FROM conversation.delivery_attempts
            WHERE workspace_id = $1::uuid
              AND delivery_attempt_id = $2::uuid`,
          [workspaceB, DELIVERY_ATTEMPT_ID],
        );
        expect(foreign.rowCount).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }
    }

    await expectTenantError(
      app,
      principalA,
      `INSERT INTO conversation.provider_events (
         workspace_id, provider_event_id, channel_binding_id,
         provider_code, provider_account_id, event_kind,
         provider_event_key, provider_message_id, source_address_e164,
         payload_fingerprint
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'TWILIO', $4,
         'INBOUND_MESSAGE', $5, $5, $6, $7
       )`,
      [
        workspaceB,
        "12000000-0000-7000-8000-000000000071",
        BINDING_B,
        ACCOUNT_B,
        `SM${"c".repeat(32)}`,
        CONTACT_ADDRESS_B,
        "c".repeat(64),
      ],
      "42501",
    );
    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 2, $6
       )`,
      [
        workspaceB,
        "12000000-0000-7000-8000-000000000072",
        MESSAGE_ID,
        CONVERSATION_ID,
        BINDING_B,
        "phase12-cross-tenant-attempt",
      ],
      "42501",
    );
    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `INSERT INTO conversation.delivery_events (
         workspace_id, delivery_event_id, delivery_attempt_id,
         event_number, event_type, from_status, to_status
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 1,
         'ATTEMPT_CREATED', NULL, 'PENDING'
       )`,
      [workspaceB, "12000000-0000-7000-8000-000000000073", DELIVERY_ATTEMPT_ID],
      "42501",
    );
  });

  it("makes provider routes and replay identities globally unique", async () => {
    await owner.query("BEGIN");
    try {
      await expect(
        owner.query(
          `INSERT INTO conversation.channel_bindings (
             workspace_id, channel_binding_id, provider_account_id,
             business_address, credential_reference, agent_id,
             service_principal_id, created_by_principal_id
           ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
          [
            workspaceB,
            "12000000-0000-7000-8000-000000000074",
            ACCOUNT_A,
            RESOLVER_BUSINESS_ADDRESS,
            "SK00000000000000000000000000000002",
            agentB,
            SERVICE_PRINCIPAL_ID,
            principalB,
          ],
        ),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "channel_bindings_provider_route_unique",
      });
    } finally {
      await owner.query("ROLLBACK");
    }

    await owner.query("BEGIN");
    try {
      const temporaryBindingId = "12000000-0000-7000-8000-000000000075";
      await owner.query(
        `INSERT INTO conversation.channel_bindings (
           workspace_id, channel_binding_id, provider_account_id,
           business_address, credential_reference, agent_id,
           service_principal_id, created_by_principal_id
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
        [
          workspaceB,
          temporaryBindingId,
          ACCOUNT_A,
          "+15550109962",
          "SK00000000000000000000000000000002",
          agentB,
          SERVICE_PRINCIPAL_ID,
          principalB,
        ],
      );
      await expect(
        owner.query(
          `INSERT INTO conversation.provider_events (
             workspace_id, provider_event_id, channel_binding_id,
             provider_account_id, event_kind, provider_event_key,
             provider_message_id, source_address_e164, payload_fingerprint
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4,
             'INBOUND_MESSAGE', $5, $5, $6, $7
           )`,
          [
            workspaceB,
            "12000000-0000-7000-8000-000000000076",
            temporaryBindingId,
            ACCOUNT_A,
            PROVIDER_MESSAGE_A,
            CONTACT_ADDRESS_B,
            "d".repeat(64),
          ],
        ),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "provider_events_global_replay_unique",
      });
    } finally {
      await owner.query("ROLLBACK");
    }
  });

  it("keeps resolver and admission fences app-only and the send fence worker-only", async () => {
    const privileges = await owner.query<{
      app_can_resolve: boolean;
      worker_can_resolve: boolean;
      public_can_resolve: boolean;
      app_can_inbound_binding_fence: boolean;
      worker_can_inbound_binding_fence: boolean;
      public_can_inbound_binding_fence: boolean;
      app_can_inbound_contact_fence: boolean;
      worker_can_inbound_contact_fence: boolean;
      public_can_inbound_contact_fence: boolean;
      app_can_fence: boolean;
      worker_can_fence: boolean;
      public_can_fence: boolean;
    }>(
      `SELECT pg_catalog.has_function_privilege(
                'durbash_app',
                'conversation.resolve_twilio_sms_binding(text,text)',
                'EXECUTE'
              ) AS app_can_resolve,
              pg_catalog.has_function_privilege(
                'durbash_worker',
                'conversation.resolve_twilio_sms_binding(text,text)',
                'EXECUTE'
              ) AS worker_can_resolve,
              EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_proc AS procedure
                  CROSS JOIN LATERAL pg_catalog.aclexplode(
                    COALESCE(
                      procedure.proacl,
                      pg_catalog.acldefault('f', procedure.proowner)
                    )
                  ) AS acl
                 WHERE procedure.oid =
                       'conversation.resolve_twilio_sms_binding(text,text)'::regprocedure
                   AND acl.grantee = 0
                   AND acl.privilege_type = 'EXECUTE'
              ) AS public_can_resolve,
              pg_catalog.has_function_privilege(
                'durbash_app',
                'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)',
                'EXECUTE'
              ) AS app_can_inbound_binding_fence,
              pg_catalog.has_function_privilege(
                'durbash_worker',
                'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)',
                'EXECUTE'
              ) AS worker_can_inbound_binding_fence,
              EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_proc AS procedure
                  CROSS JOIN LATERAL pg_catalog.aclexplode(
                    COALESCE(
                      procedure.proacl,
                      pg_catalog.acldefault('f', procedure.proowner)
                    )
                  ) AS acl
                 WHERE procedure.oid =
                       'conversation.lock_twilio_sms_inbound_binding_authority(uuid,uuid,uuid,uuid,text,text)'::regprocedure
                   AND acl.grantee = 0
                   AND acl.privilege_type = 'EXECUTE'
              ) AS public_can_inbound_binding_fence,
              pg_catalog.has_function_privilege(
                'durbash_app',
                'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)',
                'EXECUTE'
              ) AS app_can_inbound_contact_fence,
              pg_catalog.has_function_privilege(
                'durbash_worker',
                'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)',
                'EXECUTE'
              ) AS worker_can_inbound_contact_fence,
              EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_proc AS procedure
                  CROSS JOIN LATERAL pg_catalog.aclexplode(
                    COALESCE(
                      procedure.proacl,
                      pg_catalog.acldefault('f', procedure.proowner)
                    )
                  ) AS acl
                 WHERE procedure.oid =
                       'conversation.lock_twilio_sms_inbound_contact_address(uuid,uuid,uuid,text)'::regprocedure
                   AND acl.grantee = 0
                   AND acl.privilege_type = 'EXECUTE'
              ) AS public_can_inbound_contact_fence,
              pg_catalog.has_function_privilege(
                'durbash_app',
                'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)',
                'EXECUTE'
              ) AS app_can_fence,
              pg_catalog.has_function_privilege(
                'durbash_worker',
                'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)',
                'EXECUTE'
              ) AS worker_can_fence,
              EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_proc AS procedure
                  CROSS JOIN LATERAL pg_catalog.aclexplode(
                    COALESCE(
                      procedure.proacl,
                      pg_catalog.acldefault('f', procedure.proowner)
                    )
                  ) AS acl
                 WHERE procedure.oid =
                       'conversation.lock_twilio_sms_send_fence(uuid,uuid,uuid)'::regprocedure
                   AND acl.grantee = 0
                   AND acl.privilege_type = 'EXECUTE'
              ) AS public_can_fence`,
    );
    expect(privileges.rows[0]).toEqual({
      app_can_resolve: true,
      worker_can_resolve: false,
      public_can_resolve: false,
      app_can_inbound_binding_fence: true,
      worker_can_inbound_binding_fence: false,
      public_can_inbound_binding_fence: false,
      app_can_inbound_contact_fence: true,
      worker_can_inbound_contact_fence: false,
      public_can_inbound_contact_fence: false,
      app_can_fence: false,
      worker_can_fence: true,
      public_can_fence: false,
    });

    await app.query("BEGIN");
    try {
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        SERVICE_PRINCIPAL_ID,
      ]);
      const fences = await app.query<{
        binding_authorized: boolean;
        contact_authorized: boolean;
        cross_tenant_authorized: boolean;
      }>(
        `SELECT conversation.lock_twilio_sms_inbound_binding_authority(
                  $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6
                ) AS binding_authorized,
                conversation.lock_twilio_sms_inbound_contact_address(
                  $1::uuid, $2::uuid, $3::uuid, $7
                ) AS contact_authorized,
                conversation.lock_twilio_sms_inbound_contact_address(
                  $1::uuid, $8::uuid, $3::uuid, $9
                ) AS cross_tenant_authorized`,
        [
          workspaceA,
          BINDING_A,
          SERVICE_PRINCIPAL_ID,
          agentA,
          ACCOUNT_A,
          BUSINESS_ADDRESS_A,
          CONTACT_ADDRESS_A,
          BINDING_B,
          CONTACT_ADDRESS_B,
        ],
      );
      expect(fences.rows).toEqual([
        {
          binding_authorized: true,
          contact_authorized: true,
          cross_tenant_authorized: false,
        },
      ]);
    } finally {
      await app.query("ROLLBACK");
    }

    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `SELECT conversation.lock_twilio_sms_inbound_binding_authority(
                $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6
              )`,
      [
        workspaceA,
        BINDING_A,
        SERVICE_PRINCIPAL_ID,
        agentA,
        ACCOUNT_A,
        BUSINESS_ADDRESS_A,
      ],
      "42501",
    );
    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `SELECT conversation.lock_twilio_sms_inbound_contact_address(
                $1::uuid, $2::uuid, $3::uuid, $4
              )`,
      [workspaceA, BINDING_A, SERVICE_PRINCIPAL_ID, CONTACT_ADDRESS_A],
      "42501",
    );

    await worker.query("BEGIN");
    try {
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        SERVICE_PRINCIPAL_ID,
      ]);
      const fence = await worker.query<{ authorized: boolean }>(
        `SELECT conversation.lock_twilio_sms_send_fence(
                  $1::uuid,
                  $2::uuid,
                  $3::uuid
                ) AS authorized`,
        [workspaceA, MESSAGE_ID, SERVICE_PRINCIPAL_ID],
      );
      expect(fence.rows).toEqual([{ authorized: true }]);
    } finally {
      await worker.query("ROLLBACK");
    }
    await expectTenantError(
      app,
      principalA,
      `SELECT conversation.lock_twilio_sms_send_fence(
                $1::uuid,
                $2::uuid,
                $3::uuid
              )`,
      [workspaceA, MESSAGE_ID, SERVICE_PRINCIPAL_ID],
      "42501",
    );

    await owner.query(
      `UPDATE conversation.channel_bindings
          SET status = 'DISABLED'
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, RESOLVER_BINDING_ID],
    );
    resolverBindingDisabled = true;
    try {
      const resolved = await app.query<{
        workspace_id: string;
        channel_binding_id: string;
        service_principal_id: string;
        agent_id: string;
      }>(
        `SELECT workspace_id::text,
                channel_binding_id::text,
                service_principal_id::text,
                agent_id::text
           FROM conversation.resolve_twilio_sms_binding($1, $2)`,
        [ACCOUNT_A, RESOLVER_BUSINESS_ADDRESS],
      );
      expect(resolved.rows).toEqual([
        {
          workspace_id: workspaceA,
          channel_binding_id: RESOLVER_BINDING_ID,
          service_principal_id: SERVICE_PRINCIPAL_ID,
          agent_id: agentA,
        },
      ]);

      await app.query("BEGIN");
      try {
        await app.query("SELECT platform.set_tenant_context($1, $2)", [
          workspaceA,
          SERVICE_PRINCIPAL_ID,
        ]);
        const admissionFence = await app.query<{ authorized: boolean }>(
          `SELECT conversation.lock_twilio_sms_inbound_binding_authority(
                    $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6
                  ) AS authorized`,
          [
            workspaceA,
            RESOLVER_BINDING_ID,
            SERVICE_PRINCIPAL_ID,
            agentA,
            ACCOUNT_A,
            RESOLVER_BUSINESS_ADDRESS,
          ],
        );
        expect(admissionFence.rows).toEqual([{ authorized: false }]);
      } finally {
        await app.query("ROLLBACK");
      }

      await expect(
        worker.query(
          "SELECT * FROM conversation.resolve_twilio_sms_binding($1, $2)",
          [ACCOUNT_A, RESOLVER_BUSINESS_ADDRESS],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await owner.query(
        `UPDATE conversation.channel_bindings
            SET status = 'ACTIVE'
          WHERE workspace_id = $1::uuid
            AND channel_binding_id = $2::uuid`,
        [workspaceA, RESOLVER_BINDING_ID],
      );
      resolverBindingDisabled = false;
    }
  });

  it("requires complete bidirectional evidence for provider SID conflicts", async () => {
    await expectTenantError(
      app,
      SERVICE_PRINCIPAL_ID,
      `UPDATE conversation.delivery_attempts
          SET provider_message_id = $3,
              conflicting_provider_message_id = $4,
              status = 'RECONCILIATION_REQUIRED',
              error_code = 'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT',
              retryable = false,
              started_at = pg_catalog.clock_timestamp(),
              completed_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
      [workspaceA, DELIVERY_ATTEMPT_ID, PROVIDER_MESSAGE_A, PROVIDER_MESSAGE_B],
      "23514",
    );
    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `UPDATE conversation.delivery_attempts
          SET provider_message_id = $3,
              provider_response_fingerprint = $4,
              status = 'RECONCILIATION_REQUIRED',
              error_code = 'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT',
              retryable = false,
              started_at = pg_catalog.clock_timestamp(),
              completed_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
      [workspaceA, DELIVERY_ATTEMPT_ID, PROVIDER_MESSAGE_A, "f".repeat(64)],
      "23514",
    );
  });

  it("prevents runtime roles from rewriting server-owned channel identity", async () => {
    await expectTenantError(
      app,
      principalA,
      `UPDATE conversation.conversations
          SET channel_thread_key = 'attacker-controlled'
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid`,
      [workspaceA, CONVERSATION_ID],
      "42501",
    );
    await expectTenantError(
      worker,
      SERVICE_PRINCIPAL_ID,
      `UPDATE conversation.conversations
          SET contact_channel_address_id = $3::uuid
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid`,
      [workspaceA, CONVERSATION_ID, ADDRESS_B],
      "42501",
    );
    await expectTenantError(
      app,
      principalA,
      `UPDATE conversation.provider_events
          SET conversation_id = $3::uuid,
              message_id = $4::uuid
        WHERE workspace_id = $1::uuid
          AND provider_event_id = $2::uuid`,
      [workspaceA, MISMATCH_PROVIDER_EVENT_ID, CONVERSATION_ID, MESSAGE_ID],
      "23503",
    );
    await expectTenantError(
      app,
      principalA,
      `UPDATE conversation.channel_bindings
          SET business_address = '+15550109999'
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, BINDING_A],
      "42501",
    );

    const identity = await owner.query<{
      channel_code: string;
      channel_thread_key: string;
      channel_binding_id: string;
      contact_channel_address_id: string;
    }>(
      `SELECT channel_code,
              channel_thread_key,
              channel_binding_id::text,
              contact_channel_address_id::text
         FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid`,
      [workspaceA, CONVERSATION_ID],
    );
    expect(identity.rows[0]).toEqual({
      channel_code: "SMS",
      channel_thread_key: "phase12-security-a",
      channel_binding_id: BINDING_A,
      contact_channel_address_id: ADDRESS_A,
    });
  });

  it("makes provider identity immutable and delivery evidence append-only", async () => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      const allowed = await app.query(
        `UPDATE conversation.provider_events
            SET processing_status = 'IGNORED',
                processed_at = pg_catalog.clock_timestamp()
          WHERE workspace_id = $1::uuid
            AND provider_event_id = $2::uuid`,
        [workspaceA, PROVIDER_EVENT_ID],
      );
      expect(allowed.rowCount).toBe(1);
    } finally {
      await app.query("ROLLBACK");
    }

    await expectTenantError(
      app,
      principalA,
      `UPDATE conversation.provider_events
          SET provider_event_key = 'attacker-controlled'
        WHERE workspace_id = $1::uuid
          AND provider_event_id = $2::uuid`,
      [workspaceA, PROVIDER_EVENT_ID],
      "42501",
    );
    await expectOwnerMutationRejected(
      `UPDATE conversation.provider_events
          SET payload_fingerprint = $3
        WHERE workspace_id = $1::uuid
          AND provider_event_id = $2::uuid`,
      [workspaceA, PROVIDER_EVENT_ID, "e".repeat(64)],
      "55000",
    );

    await worker.query("BEGIN");
    try {
      await worker.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        SERVICE_PRINCIPAL_ID,
      ]);
      await worker.query(
        `INSERT INTO conversation.delivery_events (
           workspace_id, delivery_event_id, delivery_attempt_id,
           event_number, event_type, from_status, to_status
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 1,
           'ATTEMPT_CREATED', NULL, 'PENDING'
         )`,
        [workspaceA, APP_DELIVERY_EVENT_ID, DELIVERY_ATTEMPT_ID],
      );
      await worker.query("SAVEPOINT update_denied");
      try {
        await expect(
          worker.query(
            `UPDATE conversation.delivery_events
                SET to_status = 'SENDING'
              WHERE workspace_id = $1::uuid
                AND delivery_event_id = $2::uuid`,
            [workspaceA, APP_DELIVERY_EVENT_ID],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await worker.query("ROLLBACK TO SAVEPOINT update_denied");
      }
      await expect(
        worker.query(
          `DELETE FROM conversation.delivery_events
            WHERE workspace_id = $1::uuid
              AND delivery_event_id = $2::uuid`,
          [workspaceA, APP_DELIVERY_EVENT_ID],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await worker.query("ROLLBACK");
    }

    await owner.query("BEGIN");
    try {
      await owner.query(
        `INSERT INTO conversation.delivery_events (
           workspace_id, delivery_event_id, delivery_attempt_id,
           event_number, event_type, from_status, to_status
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 1,
           'ATTEMPT_CREATED', NULL, 'PENDING'
         )`,
        [workspaceA, OWNER_DELIVERY_EVENT_ID, DELIVERY_ATTEMPT_ID],
      );
      await owner.query("SAVEPOINT owner_update_denied");
      try {
        await expect(
          owner.query(
            `UPDATE conversation.delivery_events
                SET to_status = 'SENDING'
              WHERE workspace_id = $1::uuid
                AND delivery_event_id = $2::uuid`,
            [workspaceA, OWNER_DELIVERY_EVENT_ID],
          ),
        ).rejects.toMatchObject({ code: "55000" });
      } finally {
        await owner.query("ROLLBACK TO SAVEPOINT owner_update_denied");
      }
      await expect(
        owner.query(
          `DELETE FROM conversation.delivery_events
            WHERE workspace_id = $1::uuid
              AND delivery_event_id = $2::uuid`,
          [workspaceA, OWNER_DELIVERY_EVENT_ID],
        ),
      ).rejects.toMatchObject({ code: "55000" });
    } finally {
      await owner.query("ROLLBACK");
    }
  });
});

async function directTablePrivileges(): Promise<
  Record<string, readonly string[]>
> {
  const result = await owner.query<{
    table_name: string;
    role_name: string;
    privileges: string[];
  }>(
    `SELECT namespace.nspname || '.' || class.relname AS table_name,
            role.rolname AS role_name,
            pg_catalog.array_agg(
              DISTINCT acl.privilege_type::text
              ORDER BY acl.privilege_type::text
            ) AS privileges
       FROM pg_catalog.pg_class AS class
       JOIN pg_catalog.pg_namespace AS namespace
         ON namespace.oid = class.relnamespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           class.relacl,
           pg_catalog.acldefault('r', class.relowner)
         )
       ) AS acl
       JOIN pg_catalog.pg_roles AS role
         ON role.oid = acl.grantee
      WHERE class.oid = ANY($1::regclass[])
        AND role.rolname = ANY($2::text[])
      GROUP BY namespace.nspname, class.relname, role.rolname`,
    [reviewedTables, ["durbash_app", "durbash_worker"]],
  );
  return capabilityMap(result.rows);
}

async function directColumnPrivileges(): Promise<
  Record<string, readonly string[]>
> {
  const result = await owner.query<{
    table_name: string;
    role_name: string;
    privileges: string[];
  }>(
    `SELECT namespace.nspname || '.' || class.relname AS table_name,
            role.rolname AS role_name,
            pg_catalog.array_agg(
              DISTINCT acl.privilege_type::text || ':' || attribute.attname
              ORDER BY acl.privilege_type::text || ':' || attribute.attname
            ) AS privileges
       FROM pg_catalog.pg_attribute AS attribute
       JOIN pg_catalog.pg_class AS class
         ON class.oid = attribute.attrelid
       JOIN pg_catalog.pg_namespace AS namespace
         ON namespace.oid = class.relnamespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         attribute.attacl
       ) AS acl
       JOIN pg_catalog.pg_roles AS role
         ON role.oid = acl.grantee
      WHERE class.oid = ANY($1::regclass[])
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped
        AND attribute.attacl IS NOT NULL
        AND role.rolname = ANY($2::text[])
      GROUP BY namespace.nspname, class.relname, role.rolname`,
    [reviewedTables, ["durbash_app", "durbash_worker"]],
  );
  return capabilityMap(result.rows);
}

function capabilityMap(
  rows: readonly {
    table_name: string;
    role_name: string;
    privileges: string[];
  }[],
): Record<string, readonly string[]> {
  const result: Record<string, readonly string[]> = {};
  for (const roleName of ["durbash_app", "durbash_worker"]) {
    for (const tableName of reviewedTables) {
      const key = `${roleName}:${tableName}`;
      result[key] =
        rows.find(
          (row) => row.role_name === roleName && row.table_name === tableName,
        )?.privileges ?? [];
    }
  }
  return result;
}

async function expectTenantError(
  client: pg.Client,
  principalId: string,
  statement: string,
  values: readonly unknown[],
  expectedCode: string,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalId,
    ]);
    await expect(client.query(statement, [...values])).rejects.toMatchObject({
      code: expectedCode,
    });
  } finally {
    await client.query("ROLLBACK");
  }
}

async function expectOwnerMutationRejected(
  statement: string,
  values: readonly unknown[],
  expectedCode: string,
): Promise<void> {
  await owner.query("BEGIN");
  try {
    await expect(owner.query(statement, [...values])).rejects.toMatchObject({
      code: expectedCode,
    });
  } finally {
    await owner.query("ROLLBACK");
  }
}

async function installFixtures(): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query(
      `INSERT INTO conversation.channel_bindings (
         workspace_id, channel_binding_id, provider_account_id,
         business_address, credential_reference, agent_id,
         service_principal_id, created_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
      [
        workspaceA,
        RESOLVER_BINDING_ID,
        ACCOUNT_A,
        RESOLVER_BUSINESS_ADDRESS,
        "SK00000000000000000000000000000001",
        agentA,
        SERVICE_PRINCIPAL_ID,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES
         ($1::uuid, $3::uuid, 'SMS', 'phase12-security-a',
          $4::uuid, $6::uuid, $8::uuid, $9::uuid, 2, 1, $11::uuid),
         ($2::uuid, $3::uuid, 'SMS', 'phase12-security-b',
          $5::uuid, $7::uuid, $8::uuid, $10::uuid, 2, 1, $12::uuid)`,
      [
        workspaceA,
        workspaceB,
        CONVERSATION_ID,
        BINDING_A,
        BINDING_B,
        ADDRESS_A,
        ADDRESS_B,
        CONTACT_ID,
        agentA,
        agentB,
        principalA,
        principalB,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         content, delivery_status
       ) VALUES
         ($1::uuid, $3::uuid, $4::uuid, 1, 'OUTBOUND', 'AGENT',
          $5::uuid, 'Phase 12 security fixture A', '{}'::jsonb, 'PENDING'),
         ($2::uuid, $3::uuid, $4::uuid, 1, 'OUTBOUND', 'AGENT',
          $6::uuid, 'Phase 12 security fixture B', '{}'::jsonb, 'PENDING')`,
      [workspaceA, workspaceB, MESSAGE_ID, CONVERSATION_ID, agentA, agentB],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key
       ) VALUES
         ($1::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, 1,
          'phase12-security-attempt-a'),
         ($2::uuid, $3::uuid, $4::uuid, $5::uuid, $7::uuid, 1,
          'phase12-security-attempt-b')`,
      [
        workspaceA,
        workspaceB,
        DELIVERY_ATTEMPT_ID,
        MESSAGE_ID,
        CONVERSATION_ID,
        BINDING_A,
        BINDING_B,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.provider_events (
         workspace_id, provider_event_id, channel_binding_id,
         provider_account_id, event_kind, provider_event_key,
         provider_message_id, source_address_e164, payload_fingerprint
       ) VALUES
         ($1::uuid, $3::uuid, $4::uuid, $6, 'INBOUND_MESSAGE',
          $8, $8, $10, $12),
         ($2::uuid, $3::uuid, $5::uuid, $7, 'INBOUND_MESSAGE',
          $9, $9, $11, $13)`,
      [
        workspaceA,
        workspaceB,
        PROVIDER_EVENT_ID,
        BINDING_A,
        BINDING_B,
        ACCOUNT_A,
        ACCOUNT_B,
        PROVIDER_MESSAGE_A,
        PROVIDER_MESSAGE_B,
        CONTACT_ADDRESS_A,
        CONTACT_ADDRESS_B,
        "a".repeat(64),
        "b".repeat(64),
      ],
    );
    await owner.query(
      `INSERT INTO conversation.provider_events (
         workspace_id, provider_event_id, channel_binding_id,
         provider_account_id, event_kind, provider_event_key,
         provider_message_id, source_address_e164, payload_fingerprint
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, 'INBOUND_MESSAGE',
         $5, $5, $6, $7
       )`,
      [
        workspaceA,
        MISMATCH_PROVIDER_EVENT_ID,
        RESOLVER_BINDING_ID,
        ACCOUNT_A,
        `SM${"d".repeat(32)}`,
        CONTACT_ADDRESS_A,
        "f".repeat(64),
      ],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

async function cleanupFixtures(): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query(
      `DELETE FROM conversation.provider_events
        WHERE provider_event_id = ANY($1::uuid[])
          AND workspace_id IN ($2::uuid, $3::uuid)`,
      [[PROVIDER_EVENT_ID, MISMATCH_PROVIDER_EVENT_ID], workspaceA, workspaceB],
    );
    await owner.query(
      `DELETE FROM conversation.delivery_attempts
        WHERE delivery_attempt_id = $1::uuid
          AND workspace_id IN ($2::uuid, $3::uuid)`,
      [DELIVERY_ATTEMPT_ID, workspaceA, workspaceB],
    );
    await owner.query(
      `DELETE FROM conversation.messages
        WHERE message_id = $1::uuid
          AND workspace_id IN ($2::uuid, $3::uuid)`,
      [MESSAGE_ID, workspaceA, workspaceB],
    );
    await owner.query(
      `DELETE FROM conversation.conversations
        WHERE conversation_id = $1::uuid
          AND workspace_id IN ($2::uuid, $3::uuid)`,
      [CONVERSATION_ID, workspaceA, workspaceB],
    );
    await owner.query(
      `DELETE FROM conversation.channel_bindings
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, RESOLVER_BINDING_ID],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
