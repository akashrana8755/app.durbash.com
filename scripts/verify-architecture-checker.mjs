import { spawnSync } from "node:child_process";

const result = spawnSync(
  "pnpm",
  [
    "exec",
    "depcruise",
    "--config",
    "dependency-cruiser.cjs",
    "architecture/fixtures/invalid",
    "--output-type",
    "err",
  ],
  { cwd: process.cwd(), encoding: "utf8" },
);
const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;

if (result.status === 0) {
  throw new Error(
    "Architecture checker accepted the deliberate invalid import",
  );
}
const expectedRules = [
  "domain-cannot-import-application-or-infrastructure",
  "application-cannot-import-infrastructure",
  "http-cannot-import-postgres",
  "database-libraries-only-in-infrastructure",
];
const missingRules = expectedRules.filter((rule) => !output.includes(rule));
if (missingRules.length > 0) {
  throw new Error(
    `Architecture checker missed deliberate violations (${missingRules.join(", ")}):\n${output}`,
  );
}

process.stdout.write("architecture checker negative fixtures passed\n");
