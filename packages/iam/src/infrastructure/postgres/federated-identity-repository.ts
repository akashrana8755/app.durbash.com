import { sql } from "kysely";

import type {
  ActiveFederatedPrincipal,
  FederatedIdentityCandidate,
  FederatedIdentityRepository,
} from "../../application/ports/federated-identity-repository.js";
import { principalId, type PrincipalType } from "@durbash/shared";
import { type PostgresConnection } from "@durbash/infra/postgres";

interface FederatedPrincipalRow {
  readonly principal_id: string;
  readonly principal_type: PrincipalType;
}

export class PostgresFederatedIdentityRepository implements FederatedIdentityRepository {
  constructor(private readonly connection: PostgresConnection) {}

  findActive(
    candidate: FederatedIdentityCandidate,
  ): Promise<ActiveFederatedPrincipal | null> {
    return this.connection.database
      .transaction()
      .execute(async (transaction) => {
        await sql`
        SELECT platform.set_tenant_context(
          ${candidate.workspaceId}::uuid,
          NULL::uuid
        )
      `.execute(transaction);
        await sql`
        SELECT pg_catalog.set_config(
          'statement_timeout',
          ${String(this.connection.options.statementTimeoutMs)},
          true
        )
      `.execute(transaction);
        await sql`
        SELECT pg_catalog.set_config(
          'lock_timeout',
          ${String(this.connection.options.lockTimeoutMs)},
          true
        )
      `.execute(transaction);

        const result = await sql<FederatedPrincipalRow>`
        SELECT principal.principal_id,
               principal.principal_type
        FROM iam.principals AS principal
        JOIN iam.workspace_memberships AS membership
          ON membership.principal_id = principal.principal_id
        JOIN platform.workspaces AS workspace
          ON workspace.workspace_id = membership.workspace_id
        WHERE membership.workspace_id = ${candidate.workspaceId}::uuid
          AND principal.identity_provider = ${candidate.issuer}
          AND principal.external_subject = ${candidate.subject}
          AND membership.status = 'ACTIVE'
          AND principal.status = 'ACTIVE'
          AND workspace.status = 'ACTIVE'
          AND workspace.deleted_at IS NULL
        LIMIT 1
      `.execute(transaction);
        const row = result.rows[0];
        if (row === undefined) return null;
        return Object.freeze({
          principalId: principalId(row.principal_id),
          principalType: row.principal_type,
        });
      });
  }
}
