import { randomUUID } from "node:crypto";

import { sql } from "kysely";

import { ResolveActor } from "@durbash/iam";
import { PostgresMembershipRepository } from "@durbash/iam/postgres";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  PostgresWorkQueue,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
  DeterministicKnowledgeEmbeddingProvider,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
} from "@durbash/knowledge";
import { PostgresKnowledgeIngestionRepository } from "@durbash/knowledge/postgres";
import {
  applicationFailure,
  isApplicationFailure,
  jobId,
  requestId,
  traceId,
  UuidV7Generator,
  type VerifiedIdentity,
} from "@durbash/shared";

import type { LoanKnowledgeWorkerConfig } from "../loan-server/knowledge-worker-config.js";
import { Phase10KnowledgeIngestionJobHandler } from "../worker/phase10-knowledge-ingestion-job-handler.js";
import { KERNEL_MIGRATION_VERSION } from "./schema-version.js";

/** One configured tenant, one publication handler, and no message/outbox work. */
export async function createLoanKnowledgeWorker(
  config: LoanKnowledgeWorkerConfig,
) {
  const connection = new PostgresConnection({
    url: config.databaseUrl,
    poolMin: 0,
    poolMax: 3,
    applicationName: "durbash-loan-knowledge-worker",
    statementTimeoutMs: 15_000,
    lockTimeoutMs: 5000,
  });
  const unitOfWork = new PostgresTenantUnitOfWork(connection);
  const resolver = new ResolveActor(
    unitOfWork,
    new PostgresMembershipRepository(),
  );
  const identity = (): VerifiedIdentity => ({
    workspaceId: config.workspaceId,
    principalId: config.principalId,
    principalType: "SERVICE",
    authenticationMethod: "API_KEY",
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
  });
  const resolve = async () => {
    const actor = await resolver.execute(identity());
    if (
      actor.membershipRole !== "SERVICE" ||
      !actor.grantedPermissions.includes("job:execute")
    ) {
      throw applicationFailure({
        code: "KNOWLEDGE_WORKER_FORBIDDEN",
        category: "AUTHORIZATION",
        retryable: false,
        safeMessage:
          "The publication worker has no active execution permission",
      });
    }
    return actor;
  };
  try {
    await connection.assertRuntimeRole("durbash_worker");
    await connection.assertMigrationVersion(KERNEL_MIGRATION_VERSION);
    await resolve();
  } catch (error) {
    await connection.destroy();
    throw error;
  }
  const queue = new PostgresWorkQueue(connection);
  const handler = new Phase10KnowledgeIngestionJobHandler(
    unitOfWork,
    new PostgresKnowledgeIngestionRepository(new UuidV7Generator()),
    new KnowledgeArtifactProcessor({
      embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
      extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
    }),
    3,
    3,
  );
  const workerId = `loan-knowledge:${randomUUID()}`;
  return {
    async pollOnce(
      signal?: AbortSignal,
    ): Promise<{ claimed: boolean; completed: boolean }> {
      if (signal?.aborted) return { claimed: false, completed: false };
      const actor = await resolve();
      // Exact claims prevent a single-workspace process from leasing another
      // tenant's job or any foundation/agent/message-delivery work.
      const candidate = await unitOfWork.withActor(actor, async (scope) => {
        const result = await sql<{ job_id: string | null }>`
          SELECT knowledge.next_publication_job_id(
            ${scope.workspaceId}::uuid, ${scope.principalId}::uuid
          )::text AS job_id
        `.execute(tenantDatabase(scope));
        return result.rows[0];
      });
      if (!candidate?.job_id || signal?.aborted)
        return { claimed: false, completed: false };
      const job = await queue.claimJobById({
        workerId,
        queueName: handler.queueName,
        workspaceId: config.workspaceId,
        jobId: jobId(candidate.job_id),
        leaseMs: 60_000,
      });
      if (!job) return { claimed: false, completed: false };
      try {
        const currentActor = await resolve();
        const result = await handler.handle(
          job,
          currentActor,
          signal === undefined
            ? AbortSignal.timeout(45_000)
            : AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
        );
        const completed = await unitOfWork.withActor(currentActor, (scope) =>
          queue.completeJob(scope, job, result),
        );
        return { claimed: true, completed };
      } catch (error) {
        const code = isApplicationFailure(error)
          ? error.code
          : "KNOWLEDGE_PUBLICATION_FAILED";
        const delay = Math.min(
          60_000,
          1000 * 2 ** Math.min(job.attemptCount, 6),
        );
        await unitOfWork.withIdentity(identity(), (scope) =>
          queue.failJob(scope, job, code, new Date(Date.now() + delay)),
        );
        // Codes are safe and bounded; never log artifact text, prompts or URLs.
        process.stderr.write(
          `${JSON.stringify({ event: "knowledge.publication.failed", code })}\n`,
        );
        return { claimed: true, completed: false };
      }
    },
    close: () => connection.destroy(),
  };
}
