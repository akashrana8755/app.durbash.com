import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    api: "src/entrypoints/api.ts",
    worker: "src/entrypoints/worker.ts",
    all: "src/entrypoints/all.ts",
    "loan-server": "src/entrypoints/loan-server.ts",
    "loan-whap-server": "src/entrypoints/loan-whap-server.ts",
    "loan-migrate": "src/entrypoints/loan-migrate.ts",
    "loan-knowledge-worker": "src/entrypoints/loan-knowledge-worker.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node24",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  splitting: false,
  dts: false,
  noExternal: [/^@durbash\//],
  // PDF.js resolves its sibling worker asset from its package URL. Inlining the
  // library moves that URL to dist/ and makes PDF ingestion fail after shipping.
  external: [/^pdfjs-dist(?:\/|$)/],
});
