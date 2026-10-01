import react from "@vitejs/plugin-react";
import { whapAssets } from "./whap-assets";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

const workspaceRoot = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, workspaceRoot, "");
  const proxyTarget = env.VITE_PROXY_TARGET?.trim() || "http://127.0.0.1:3000";
  const harnessPort = Number(env.HARNESS_PORT || 5173);

  return {
    envDir: workspaceRoot,
    plugins: [
      react(),
      ...(env.VITE_LOAN_DEPLOYMENT === "true" ? [] : [whapAssets()]),
    ],
    server: {
      port: harnessPort,
      proxy: {
        "/health": proxyTarget,
        "/internal": proxyTarget,
        "/api": proxyTarget,
      },
    },
    test: {
      environment: "node",
      include: ["src/**/*.test.ts"],
    },
  };
});
