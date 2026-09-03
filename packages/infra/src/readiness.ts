export interface ReadinessState {
  readonly database: "up" | "down";
  readonly migrations: "current" | "pending" | "unknown";
  readonly runtimeRoleSafe: boolean;
  readonly databaseRole: string;
  readonly migrationVersion: number | null;
}

export interface DatabaseReadinessProbe {
  readiness(
    compatibility?: number | MigrationCompatibility,
  ): Promise<ReadinessState>;
}

export interface MigrationCompatibility {
  readonly minimum: number;
  readonly maximum: number;
}
