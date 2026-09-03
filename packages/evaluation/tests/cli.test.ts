import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  findDefaultScenarioDirectory,
  main,
  parseCliArguments,
} from "../src/cli.js";

describe("evaluation CLI", () => {
  it("parses an optional positional scenario directory", () => {
    expect(
      parseCliArguments(["custom/scenarios", "--compact", "--fail-fast"]),
    ).toMatchObject({
      scenarioDirectory: "custom/scenarios",
      pretty: false,
      failFast: true,
    });
  });

  it("runs the default smoke suite and returns JSON", async () => {
    const directory = await findDefaultScenarioDirectory(
      resolve(import.meta.dirname, ".."),
    );
    let stdout = "";
    let stderr = "";
    const code = await main([directory, "--compact"], {
      stdout: (value) => {
        stdout += value;
      },
      stderr: (value) => {
        stderr += value;
      },
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ status: "PASS" });
  });
});
