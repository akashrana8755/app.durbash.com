import path from "node:path";

import { KERNEL_MIGRATION_VERSION } from "../composition/schema-version.js";
import { migrate } from "../database/migrate.js";
import { readMigrations } from "../database/sql-files.js";

// Separate one-shot container: runtime API processes never receive this URL.
const databaseUrl = process.env["MIGRATION_DATABASE_URL"];
const directory =
  process.env["MIGRATIONS_DIRECTORY"] ?? "/app/database/migrations";

try {
  if (!databaseUrl || !path.isAbsolute(directory)) {
    throw new Error("Migration connection and absolute directory are required");
  }
  const files = await readMigrations(directory);
  if (
    files.length !== KERNEL_MIGRATION_VERSION ||
    files.some((file, index) => file.version !== index + 1)
  ) {
    throw new Error(
      "The image does not contain the complete migration sequence",
    );
  }
  const version = await migrate(databaseUrl, directory);
  process.stdout.write(`Database schema ready at version ${version}\n`);
} catch {
  // Connection errors can contain credentials. Keep container logs free of
  // connection URLs; diagnose connectivity and the migration ledger separately.
  process.stderr.write(
    "Database migration failed. Check database availability, migration files, role permissions, and schema compatibility.\n",
  );
  process.exitCode = 1;
}
