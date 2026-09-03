import { readFileSync } from "node:fs";

export const scenarioSchema = JSON.parse(
  readFileSync(
    new URL("../schema/scenario.v1.schema.json", import.meta.url),
    "utf8",
  ),
) as Record<string, unknown>;
