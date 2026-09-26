import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

import { createLoanKnowledgeWorker } from "../composition/loan-knowledge-worker.js";
import { loadLoanKnowledgeWorkerConfig } from "../loan-server/knowledge-worker-config.js";

const abort = new AbortController();
process.once("SIGTERM", () => abort.abort());
process.once("SIGINT", () => abort.abort());
try {
  const config = loadLoanKnowledgeWorkerConfig();
  const worker = await createLoanKnowledgeWorker(config);
  try {
    while (!abort.signal.aborted) {
      try {
        await worker.pollOnce(abort.signal);
        await writeFile(
          "/tmp/knowledge-worker-health.json",
          JSON.stringify({ pid: process.pid, checkedAt: Date.now() }),
          { mode: 0o600 },
        );
      } catch {
        process.stderr.write("Knowledge publication polling failed.\n");
      }
      await setTimeout(config.pollIntervalMs, undefined, {
        signal: abort.signal,
      }).catch(() => undefined);
    }
  } finally {
    await worker.close();
  }
} catch {
  process.stderr.write("Knowledge publication worker could not start.\n");
  process.exitCode = 1;
}
