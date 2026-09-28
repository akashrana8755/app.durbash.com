import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresConnection,
  PostgresIdempotencyStore,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  DeterministicKnowledgeEmbeddingProvider,
  GroundedKnowledgeQaGenerator,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
} from "@durbash/knowledge";
import { PostgresKnowledgeIngestionRepository } from "@durbash/knowledge/postgres";
import {
  SystemClock,
  UuidV7Generator,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresKnowledgeCurationService } from "./postgres-knowledge-curation-service.js";
import { createLoanKnowledgeWorker } from "./loan-knowledge-worker.js";

const config = loadTestConfig();
const workspaces = [workspaceId(randomUUID()), workspaceId(randomUUID())];
const human = principalId(randomUUID());
const workerPrincipal = principalId(randomUUID());
const owner = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
let app: PostgresConnection;
let worker: Awaited<ReturnType<typeof createLoanKnowledgeWorker>>;
let service: PostgresKnowledgeCurationService;
const actor: ActorContext = {
  workspaceId: workspaces[0]!,
  principalId: human,
  requestId: requestId(randomUUID()),
  traceId: traceId(randomUUID()),
  principalType: "HUMAN",
  authenticationMethod: "API_KEY",
  membershipRole: "OPERATOR",
  grantedPermissions: ["knowledge:read", "knowledge:write"],
  permissionsVersion: 1,
};

describe("production knowledge-only worker", () => {
  beforeAll(async () => {
    await owner.connect();
    await owner.query("SET ROLE durbash_owner");
    for (const id of workspaces)
      await owner.query(
        "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES ($1,$2,'Knowledge worker test')",
        [id, `worker-test-${id}`],
      );
    await owner.query(
      "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES ($1::uuid,'HUMAN','knowledge-worker-test',$1::text,'Test operator'),($2::uuid,'SERVICE','knowledge-worker-test',$2::text,'Test publication worker')",
      [human, workerPrincipal],
    );
    await owner.query(
      "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES ($1,$2,'OPERATOR',ARRAY['knowledge:read','knowledge:write']),($1,$3,'SERVICE',ARRAY['job:execute'])",
      [actor.workspaceId, human, workerPrincipal],
    );
    app = new PostgresConnection({
      url: config.database.url,
      poolMin: 0,
      poolMax: 3,
      applicationName: "knowledge-only-worker-test",
      statementTimeoutMs: 5000,
      lockTimeoutMs: 5000,
    });
    const uow = new PostgresTenantUnitOfWork(app);
    const ids = new UuidV7Generator();
    service = new PostgresKnowledgeCurationService(
      uow,
      new PostgresIdempotencyStore(),
      new PostgresKnowledgeIngestionRepository(ids),
      new GroundedKnowledgeQaGenerator({
        processor: new KnowledgeArtifactProcessor({
          embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
          extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
        }),
      }),
      new SystemClock(),
      ids,
      { jobMaxAttempts: 3, outboxMaxAttempts: 3 },
    );
    worker = await createLoanKnowledgeWorker({
      databaseUrl: config.database.workerUrl,
      workspaceId: actor.workspaceId,
      principalId: workerPrincipal,
      pollIntervalMs: 1000,
    });
  });
  afterAll(async () => {
    await worker?.close();
    await app?.destroy();
    await owner.query("BEGIN");
    try {
      for (const table of [
        "curated_qas",
        "curated_versions",
        "curated_documents",
        "chunk_embeddings",
        "chunks",
      ])
        await owner.query(
          `DELETE FROM knowledge.${table} WHERE workspace_id=ANY($1::uuid[])`,
          [workspaces],
        );
      await owner.query(
        "UPDATE knowledge.sources SET current_document_version_id=NULL,corpus_generation=0 WHERE workspace_id=ANY($1::uuid[])",
        [workspaces],
      );
      for (const table of [
        "ingestion_events",
        "ingestion_runs",
        "document_versions",
        "source_artifacts",
        "sources",
        "knowledge_bases",
      ])
        await owner.query(
          `DELETE FROM knowledge.${table} WHERE workspace_id=ANY($1::uuid[])`,
          [workspaces],
        );
      await owner.query(
        "DELETE FROM audit.audit_events WHERE workspace_id=ANY($1::uuid[])",
        [workspaces],
      );
      await owner.query(
        "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
        [workspaces],
      );
      await owner.query(
        "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
        [[human, workerPrincipal]],
      );
      await owner.query("COMMIT");
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    } finally {
      await owner.end();
    }
  });
  it("publishes reviewed evidence, ignores other queues and tenants, and stops on revoked membership", async () => {
    const collection = await service.createCollection(actor, randomUUID(), {
      name: "Worker publication proof",
      description: "",
    });
    const doc = await service.submitDocument(actor, randomUUID(), {
      collectionId: collection.id,
      title: "Applicant age policy",
      metadata: {
        loanProduct: "Home loan",
        lender: "Example",
        language: "en",
        effectiveFrom: null,
        effectiveUntil: null,
      },
      content: {
        sourceType: "MANUAL_FAQ",
        entries: [
          {
            question: "What is the minimum applicant age?",
            answer: "Applicants must be at least 21 years old.",
          },
        ],
      },
    });
    const version = doc.versions[0]!;
    const qa = version.qas[0]!;
    await service.updateQa(actor, doc.id, version.id, qa.id, {
      question: qa.question,
      answer: qa.answer,
      status: "APPROVED",
      expectedRevision: qa.revision,
    });
    await service.publish(actor, randomUUID(), doc.id, version.id);
    const unrelated = [randomUUID(), randomUUID(), randomUUID()];
    await owner.query(
      "INSERT INTO infra.jobs(workspace_id,job_id,queue_name,job_type,payload) VALUES ($1,$2,'agent-turns','agent.turn','{}'),($1,$3,'foundation','foundation.probe','{}'),($4,$5,'knowledge-ingestion','knowledge.source.ingest','{}')",
      [
        actor.workspaceId,
        unrelated[0],
        unrelated[1],
        workspaces[1],
        unrelated[2],
      ],
    );
    expect(await worker.pollOnce()).toEqual({ claimed: true, completed: true });
    expect((await service.getDocument(actor, doc.id)).versions[0]?.status).toBe(
      "PUBLISHED",
    );
    expect(
      (
        await service.testKnowledge(actor, collection.id, {
          query: "minimum applicant age",
        })
      ).kind,
    ).toBe("FOUND");
    expect(await worker.pollOnce()).toEqual({
      claimed: false,
      completed: false,
    });
    const untouched = await owner.query<{
      status: string;
      attempt_count: number;
    }>(
      "SELECT status,attempt_count FROM infra.jobs WHERE job_id=ANY($1::uuid[])",
      [unrelated],
    );
    expect(untouched.rows).toEqual(
      Array.from({ length: 3 }, () => ({ status: "QUEUED", attempt_count: 0 })),
    );
    await owner.query(
      "UPDATE iam.workspace_memberships SET status='SUSPENDED' WHERE workspace_id=$1 AND principal_id=$2",
      [actor.workspaceId, workerPrincipal],
    );
    await expect(worker.pollOnce()).rejects.toMatchObject({
      category: "AUTHENTICATION",
    });
  });
});
