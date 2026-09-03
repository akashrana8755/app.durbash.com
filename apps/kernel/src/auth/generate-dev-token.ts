import { loadRuntimeConfig } from "../config/index.js";
import { signDevelopmentToken } from "./dev-jwt-authenticator.js";

const defaults = {
  workspaceId: "00000000-0000-7000-8000-000000000001",
  principalId: "00000000-0000-7000-8000-000000000101",
};

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .find((value) => value.startsWith(prefix))
    ?.slice(prefix.length);
}

const config = loadRuntimeConfig();
const token = await signDevelopmentToken({
  auth: config.auth,
  workspaceId: argument("workspace") ?? defaults.workspaceId,
  principalId: argument("principal") ?? defaults.principalId,
  principalType: argument("type") === "SERVICE" ? "SERVICE" : "HUMAN",
});

process.stdout.write(`${token}\n`);
