import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import pg from "pg";

import {
  applicationFailure,
  createTenantScope,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
  type VerifiedIdentity,
} from "@durbash/shared";
import type { MigrationCompatibility, ReadinessState } from "../readiness.js";

export type DatabaseSchema = Record<string, never>;
export type PostgresDatabase = Kysely<DatabaseSchema>;
type PostgresTransaction = Transaction<DatabaseSchema>;

const transactions = new WeakMap<TenantScope, PostgresTransaction>();

export interface PostgresConnectionOptions {
  readonly url: string;
  readonly poolMin: number;
  readonly poolMax: number;
  readonly applicationName: string;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
}

export type RuntimeDatabaseRole = "durbash_app" | "durbash_worker";

interface RuntimeRoleState {
  readonly database_role: string;
  readonly session_role: string;
  readonly rol_super: boolean;
  readonly rol_bypass_rls: boolean;
  readonly can_assume_owner: boolean;
}

export class PostgresConnection {
  readonly database: PostgresDatabase;

  constructor(readonly options: PostgresConnectionOptions) {
    const pool = new pg.Pool({
      connectionString: options.url,
      min: options.poolMin,
      max: options.poolMax,
      application_name: options.applicationName,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30_000,
      statement_timeout: options.statementTimeoutMs,
      lock_timeout: options.lockTimeoutMs,
      allowExitOnIdle: true,
    });
    pool.on("connect", (client) => {
      void client.query("SET SESSION row_security = on");
    });
    this.database = new Kysely<DatabaseSchema>({
      dialect: new PostgresDialect({ pool }),
    });
  }

  async readiness(
    compatibility?: number | MigrationCompatibility,
  ): Promise<ReadinessState> {
    try {
      const role = await this.runtimeRoleState();
      const migration = await sql<{ migration_version: number | null }>`
        SELECT max(version)::integer AS migration_version
        FROM platform.schema_migrations
      `.execute(this.database);
      const migrationVersion = migration.rows[0]?.migration_version ?? null;
      const current = isMigrationCompatible(migrationVersion, compatibility);

      return {
        database: "up",
        migrations: current ? "current" : "pending",
        runtimeRoleSafe: isRuntimeRoleSafe(role, "durbash_app"),
        databaseRole: role.database_role,
        migrationVersion,
      };
    } catch {
      return {
        database: "down",
        migrations: "unknown",
        runtimeRoleSafe: false,
        databaseRole: "unknown",
        migrationVersion: null,
      };
    }
  }

  async assertRuntimeRole(expectedRole: RuntimeDatabaseRole): Promise<void> {
    let role: RuntimeRoleState;
    try {
      role = await this.runtimeRoleState();
    } catch {
      throw applicationFailure({
        code: "DATABASE_ROLE_UNAVAILABLE",
        category: "DEPENDENCY",
        retryable: true,
        safeMessage: "The database runtime role could not be verified",
      });
    }

    if (!isRuntimeRoleSafe(role, expectedRole)) {
      throw applicationFailure({
        code: "DATABASE_ROLE_UNSAFE",
        category: "DEPENDENCY",
        retryable: false,
        safeMessage:
          "The configured database role is not safe for this process",
      });
    }
  }

  async assertMigrationVersion(expectedVersion: number): Promise<void> {
    return this.assertMigrationCompatibility({
      minimum: expectedVersion,
      maximum: expectedVersion,
    });
  }

  async assertMigrationCompatibility(
    compatibility: MigrationCompatibility,
  ): Promise<void> {
    let actualVersion: number | null;
    try {
      const result = await sql<{ migration_version: number | null }>`
        SELECT max(version)::integer AS migration_version
        FROM platform.schema_migrations
      `.execute(this.database);
      actualVersion = result.rows[0]?.migration_version ?? null;
    } catch {
      throw applicationFailure({
        code: "DATABASE_SCHEMA_UNAVAILABLE",
        category: "DEPENDENCY",
        retryable: true,
        safeMessage: "The database schema version could not be verified",
      });
    }

    if (!isMigrationCompatible(actualVersion, compatibility)) {
      throw applicationFailure({
        code: "DATABASE_SCHEMA_INCOMPATIBLE",
        category: "DEPENDENCY",
        retryable: false,
        safeMessage: "The database schema is incompatible with this process",
      });
    }
  }

  destroy(): Promise<void> {
    return this.database.destroy();
  }

  private async runtimeRoleState(): Promise<RuntimeRoleState> {
    const result = await sql<RuntimeRoleState>`
      SELECT current_user AS database_role,
             session_user AS session_role,
             role.rolsuper AS rol_super,
             role.rolbypassrls AS rol_bypass_rls,
             pg_catalog.pg_has_role(
               current_user,
               'durbash_owner',
               'SET'
             ) AS can_assume_owner
      FROM pg_catalog.pg_roles AS role
      WHERE role.rolname = current_user
    `.execute(this.database);
    const role = result.rows[0];
    if (role === undefined) {
      throw new Error("Current PostgreSQL role was not found");
    }
    return role;
  }
}

function isMigrationCompatible(
  actualVersion: number | null,
  compatibility?: number | MigrationCompatibility,
): boolean {
  if (compatibility === undefined) return true;
  if (actualVersion === null) return false;
  if (typeof compatibility === "number") {
    return actualVersion === compatibility;
  }
  return (
    actualVersion >= compatibility.minimum &&
    actualVersion <= compatibility.maximum
  );
}

function isRuntimeRoleSafe(
  role: RuntimeRoleState,
  expectedRole: RuntimeDatabaseRole,
): boolean {
  return (
    role.database_role === expectedRole &&
    role.session_role === expectedRole &&
    !role.rol_super &&
    !role.rol_bypass_rls &&
    !role.can_assume_owner
  );
}

export class PostgresTenantUnitOfWork implements TenantUnitOfWork {
  constructor(private readonly connection: PostgresConnection) {}

  withIdentity<T>(
    identity: VerifiedIdentity,
    work: (scope: TenantScope) => Promise<T>,
  ): Promise<T> {
    return this.execute(identity, work);
  }

  withActor<T>(
    actor: ActorContext,
    work: (scope: TenantScope) => Promise<T>,
  ): Promise<T> {
    return this.execute(actor, work);
  }

  private execute<T>(
    identity: Pick<VerifiedIdentity, "workspaceId" | "principalId">,
    work: (scope: TenantScope) => Promise<T>,
  ): Promise<T> {
    return this.connection.database
      .transaction()
      .execute(async (transaction) => {
        await sql`
        SELECT platform.set_tenant_context(
          ${identity.workspaceId}::uuid,
          ${identity.principalId}::uuid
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

        const scope = createTenantScope(identity);
        transactions.set(scope, transaction);
        try {
          return await work(scope);
        } finally {
          transactions.delete(scope);
        }
      });
  }
}

export function tenantDatabase(scope: TenantScope): PostgresTransaction {
  const transaction = transactions.get(scope);
  if (transaction === undefined) {
    throw applicationFailure({
      code: "TENANT_TRANSACTION_REQUIRED",
      category: "INTERNAL",
      retryable: false,
      safeMessage: "A live tenant transaction is required",
    });
  }
  return transaction;
}
