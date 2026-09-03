import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    api: "src/entrypoints/api.ts",
    worker: "src/entrypoints/worker.ts",
    all: "src/entrypoints/all.ts",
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
});
