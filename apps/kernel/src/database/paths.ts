import { fileURLToPath } from "node:url";
import path from "node:path";

export const repositoryRoot = path.resolve(
  fileURLToPath(new URL("../../../..", import.meta.url)),
);

export const migrationsDirectory = path.join(
  repositoryRoot,
  "database",
  "migrations",
);
export const seedsDirectory = path.join(repositoryRoot, "database", "seeds");
export const securityDirectory = path.join(
  repositoryRoot,
  "database",
  "security",
);
