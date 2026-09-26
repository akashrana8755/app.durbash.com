import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DeterministicKnowledgeEmbeddingProvider,
  GroundedKnowledgeQaGenerator,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
  type CuratedKnowledgeDocument,
  type KnowledgeQaGenerator,
} from "@durbash/knowledge";
import {
  PostgresKnowledgeCurationRepository,
  PostgresKnowledgeIngestionRepository,
  PostgresKnowledgeRepository,
} from "@durbash/knowledge/postgres";
import {
  PostgresConnection,
  PostgresIdempotencyStore,
  PostgresTenantUnitOfWork,
  PostgresWorkQueue,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
  SystemClock,
  agentId,
  jobId,
  knowledgeBaseId,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
  type IdGenerator,
} from "@durbash/shared";
import { PostgresKnowledgeCurationService } from "../composition/postgres-knowledge-curation-service.js";
import { Phase10KnowledgeIngestionJobHandler } from "../worker/phase10-knowledge-ingestion-job-handler.js";
import {
  agentA,
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const actor: ActorContext = {
  requestId: requestId("c1000000-0000-7000-8000-000000000001"),
  traceId: traceId("c1000000-0000-7000-8000-000000000002"),
  workspaceId: workspaceId(workspaceA),
  principalId: principalId(principalA),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: ["knowledge:read", "knowledge:write"],
  permissionsVersion: 2,
};
const otherActor: ActorContext = {
  ...actor,
  workspaceId: workspaceId(workspaceB),
  principalId: principalId(principalB),
};
const metadata = {
  loanProduct: "Home loan",
  lender: "Example lender",
  language: "en",
  effectiveFrom: null,
  effectiveUntil: null,
};
const processor = new KnowledgeArtifactProcessor({
  embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
  extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
});
const generator = new GroundedKnowledgeQaGenerator({ processor });
const prefix = "c1370000-0000-7000-8000-";
let counter = 1;
const ids: IdGenerator = {
  next: () => `${prefix}${(counter++).toString(16).padStart(12, "0")}`,
};
const idKey = (): string => `curation-integration-${ids.next()}`;
let owner: pg.Client;
let appConnection: PostgresConnection;
let workerConnection: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let workerUow: PostgresTenantUnitOfWork;
let service: PostgresKnowledgeCurationService;
let collectionId: string;
let publishedDocument: CuratedKnowledgeDocument;
const ingestion = new PostgresKnowledgeIngestionRepository(ids);

function makeService(
  qaGenerator: KnowledgeQaGenerator = generator,
): PostgresKnowledgeCurationService {
  return new PostgresKnowledgeCurationService(
    uow,
    new PostgresIdempotencyStore(),
    ingestion,
    qaGenerator,
    new SystemClock(),
    ids,
    { jobMaxAttempts: 3, outboxMaxAttempts: 3 },
  );
}
function connection(url: string): PostgresConnection {
  return new PostgresConnection({
    url,
    poolMin: 0,
    poolMax: 4,
    applicationName: "curated-knowledge-integration",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 2000,
  });
}
async function upload(
  title: string,
  answer: string,
  extras: {
    effectiveFrom?: string;
    effectiveUntil?: string;
    lender?: string;
  } = {},
): Promise<CuratedKnowledgeDocument> {
  return service.submitDocument(actor, idKey(), {
    collectionId,
    title,
    metadata: { ...metadata, ...extras },
    content: {
      sourceType: "MANUAL_FAQ",
      entries: [{ question: "What is the minimum applicant age?", answer }],
    },
  });
}
async function approve(
  doc: CuratedKnowledgeDocument,
): Promise<CuratedKnowledgeDocument> {
  const version = doc.versions[0]!;
  const qa = version.qas[0]!;
  return service.updateQa(actor, doc.id, version.id, qa.id, {
    question: qa.question,
    answer: qa.answer,
    status: "APPROVED",
    expectedRevision: qa.revision,
  });
}
async function finishPublication(
  doc: CuratedKnowledgeDocument,
): Promise<CuratedKnowledgeDocument> {
  const version = doc.versions[0]!;
  const row = (
    await owner.query<{ job_id: string }>(
      "SELECT job_id FROM knowledge.ingestion_runs WHERE workspace_id=$1 AND ingestion_run_id=$2",
      [workspaceA, version.ingestionId],
    )
  ).rows[0]!;
  const queue = new PostgresWorkQueue(workerConnection);
  const job = await queue.claimJobById({
    workerId: "curated-knowledge-test",
    queueName: "knowledge-ingestion",
    workspaceId: actor.workspaceId,
    jobId: jobId(row.job_id),
    leaseMs: 30_000,
  });
  if (job === null) throw new Error("Publication job was not claimable");
  const handler = new Phase10KnowledgeIngestionJobHandler(
    workerUow,
    ingestion,
    processor,
    3,
    3,
  );
  const result = await handler.handle(job, actor);
  expect(result["status"]).toBe("READY");
  await workerUow.withActor(actor, async (scope) => {
    await sql`SELECT infra.complete_job(${scope.workspaceId}::uuid, ${job.jobId}::uuid, ${job.leaseOwner}, ${job.leaseVersion}::bigint, ${JSON.stringify(result)}::jsonb)`.execute(
      tenantDatabase(scope),
    );
  });
  return service.getDocument(actor, doc.id);
}

describe.sequential(
  "curated knowledge PostgreSQL review and publication",
  () => {
    beforeAll(async () => {
      owner = new pg.Client({
        connectionString: config.database.migrationUrl!,
      });
      await owner.connect();
      await owner.query("SET ROLE durbash_owner");
      appConnection = connection(config.database.url);
      workerConnection = connection(config.database.workerUrl);
      uow = new PostgresTenantUnitOfWork(appConnection);
      workerUow = new PostgresTenantUnitOfWork(workerConnection);
      service = makeService();
      await cleanup();
      const collection = await service.createCollection(actor, idKey(), {
        name: "Curated integration policies",
        description: "Synthetic reference material",
      });
      collectionId = collection.id;
    });
    afterAll(async () => {
      try {
        if (owner !== undefined) await cleanup();
      } finally {
        await Promise.all([
          owner?.end(),
          appConnection?.destroy(),
          workerConnection?.destroy(),
        ]);
      }
    });
    it("replays collection creation and isolates collections by tenant", async () => {
      const key = idKey();
      const input = { name: "Idempotent reference", description: "" };
      const first = await service.createCollection(actor, key, input);
      expect(await service.createCollection(actor, key, input)).toEqual(first);
      await expect(
        service.createCollection(actor, key, { ...input, name: "Different" }),
      ).rejects.toMatchObject({ category: "CONFLICT" });
      expect(
        (await service.listCollections(otherActor)).some(
          (c) => c.id === first.id,
        ),
      ).toBe(false);
      await expect(
        service.listDocuments(otherActor, collectionId),
      ).rejects.toMatchObject({ category: "NOT_FOUND" });
    });
    it("persists original bytes, evidence and drafts without indexing unreviewed content", async () => {
      const key = idKey();
      const input = {
        collectionId,
        title: "Original source",
        metadata,
        content: {
          sourceType: "MANUAL_FAQ" as const,
          entries: [
            {
              question: "What is the minimum applicant age?",
              answer: "Applicants must be at least 21 years old.",
            },
            {
              question: "What secret benefit is unavailable?",
              answer: "RejectedOnlyNebula benefit is not offered.",
            },
          ],
        },
      };
      const doc = await service.submitDocument(actor, key, input);
      publishedDocument = doc;
      const version = doc.versions[0]!;
      expect(version.status).toBe("REVIEW");
      expect(version.qaCount).toBe(2);
      expect(version.generation?.mode).toBe("MANUAL");
      expect(
        version.qas.every((q) => q.status === "DRAFT" && q.evidence.length > 0),
      ).toBe(true);
      expect((await service.submitDocument(actor, key, input)).id).toBe(doc.id);
      expect((await service.getDocument(actor, doc.id)).versions).toHaveLength(
        1,
      );
      const bytes = await owner.query<{
        artifact: Buffer;
        embedding_count: number;
      }>(
        "SELECT artifact, (SELECT count(*)::integer FROM knowledge.curated_qas q WHERE q.workspace_id=v.workspace_id AND q.version_id=v.version_id AND evidence_embedding IS NOT NULL) AS embedding_count FROM knowledge.curated_versions v WHERE workspace_id=$1 AND version_id=$2",
        [workspaceA, version.id],
      );
      expect(JSON.parse(bytes.rows[0]!.artifact.toString("utf8"))).toEqual({
        entries: input.content.entries,
      });
      expect(bytes.rows[0]!.embedding_count).toBe(2);
      expect(
        await service.testKnowledge(actor, collectionId, {
          query: "minimum applicant age",
        }),
      ).toMatchObject({ kind: "NO_RELIABLE_EVIDENCE" });
      await expect(
        service.publish(actor, idKey(), doc.id, version.id),
      ).rejects.toMatchObject({ category: "VALIDATION" });
      const summaries = await service.listDocuments(actor, collectionId);
      expect(summaries.find((d) => d.id === doc.id)?.versions[0]).toMatchObject(
        { qaCount: 2, approvedCount: 0, qas: [], chunks: [] },
      );
    });
    it("uses optimistic reviews and publishes approved answers through the real fenced worker only", async () => {
      const doc = publishedDocument;
      const version = doc.versions[0]!;
      const first = version.qas[0]!;
      const rejected = version.qas[1]!;
      await service.updateQa(actor, doc.id, version.id, first.id, {
        question: first.question,
        answer: first.answer,
        status: "APPROVED",
        expectedRevision: first.revision,
      });
      await expect(
        service.updateQa(actor, doc.id, version.id, first.id, {
          question: first.question,
          answer: "Changed",
          status: "APPROVED",
          expectedRevision: first.revision,
        }),
      ).rejects.toMatchObject({ category: "CONFLICT" });
      await service.updateQa(actor, doc.id, version.id, rejected.id, {
        question: rejected.question,
        answer: rejected.answer,
        status: "REJECTED",
        expectedRevision: rejected.revision,
      });
      const key = idKey();
      const pending = await service.publish(actor, key, doc.id, version.id);
      expect(pending.versions[0]!.status).toBe("PUBLISHING");
      expect(pending.publishedVersionId).toBeNull();
      expect(
        (await service.publish(actor, key, doc.id, version.id)).versions[0]!
          .ingestionId,
      ).toBe(pending.versions[0]!.ingestionId);
      await expect(
        service.updateQa(actor, doc.id, version.id, first.id, {
          question: first.question,
          answer: first.answer,
          status: "DRAFT",
          expectedRevision: 2,
        }),
      ).rejects.toMatchObject({ category: "CONFLICT" });
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "minimum applicant age",
          })
        ).kind,
      ).toBe("NO_RELIABLE_EVIDENCE");
      publishedDocument = await finishPublication(pending);
      expect(publishedDocument.versions[0]!.status).toBe("PUBLISHED");
      const result = await service.testKnowledge(actor, collectionId, {
        query: "minimum applicant age",
      });
      expect(result.kind).toBe("FOUND");
      expect(result.answer).toBe(first.answer);
      expect(
        result.matches[0]!.evidence.every(
          (e) => !e.quote.includes("RejectedOnlyNebula"),
        ),
      ).toBe(true);
      const chunks = await owner.query<{ content: string }>(
        "SELECT content FROM knowledge.chunks WHERE workspace_id=$1 AND source_id=$2",
        [workspaceA, doc.id],
      );
      expect(chunks.rows.map((c) => c.content).join("\n")).not.toContain(
        "RejectedOnlyNebula",
      );
      expect(chunks.rows.map((c) => c.content).join("\n")).toContain(
        version.id,
      );
      expect(chunks.rows.map((c) => c.content).join("\n")).toContain(
        "loan product Home loan; lender Example lender; language en",
      );
    });
    it("keeps old answers live during replacement and swaps versions atomically", async () => {
      const doc = publishedDocument;
      const input = {
        collectionId,
        title: doc.title,
        metadata,
        content: {
          sourceType: "MANUAL_FAQ" as const,
          entries: [
            {
              question: "What is the minimum applicant age?",
              answer: "Applicants must be at least 23 years old.",
            },
          ],
        },
      };
      await expect(
        service.submitDocument(
          actor,
          idKey(),
          { ...input, metadata: { ...metadata, lender: "Different lender" } },
          doc.id,
        ),
      ).rejects.toMatchObject({ category: "CONFLICT" });
      const replacement = await service.submitDocument(
        actor,
        idKey(),
        input,
        doc.id,
      );
      expect(replacement.publishedVersionId).toBe(doc.currentVersionId);
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "minimum applicant age",
          })
        ).answer,
      ).toContain("21");
      const reviewed = await approve(replacement);
      const pending = await service.publish(
        actor,
        idKey(),
        reviewed.id,
        reviewed.currentVersionId,
      );
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "minimum applicant age",
          })
        ).answer,
      ).toContain("21");
      publishedDocument = await finishPublication(pending);
      expect(
        publishedDocument.versions.find((v) => v.id === doc.currentVersionId)
          ?.status,
      ).toBe("SUPERSEDED");
      const result = await service.testKnowledge(actor, collectionId, {
        query: "minimum applicant age",
      });
      expect(result.answer).toContain("23");
      const hybrid = await service.testKnowledge(actor, collectionId, {
        query: "Applicants must be at least 23 years old.",
      });
      // A single-lane RRF/reranker result cannot exceed 0.85.
      expect(hybrid.matches[0]?.score).toBeGreaterThan(0.85);
      expect(
        result.matches.every((m) => m.versionId !== doc.currentVersionId),
      ).toBe(true);
    });
    it("enforces tenant scope, immutable artifacts, evidence and publication rows in PostgreSQL", async () => {
      const doc = publishedDocument;
      await expect(
        service.getDocument(otherActor, doc.id),
      ).rejects.toMatchObject({ category: "NOT_FOUND" });
      await expect(
        service.testKnowledge(otherActor, collectionId, {
          query: "minimum applicant age",
        }),
      ).rejects.toMatchObject({ category: "NOT_FOUND" });
      await expect(
        uow.withActor(otherActor, (scope) =>
          sql`INSERT INTO knowledge.curated_documents (workspace_id, document_id, knowledge_base_id, title) VALUES (${scope.workspaceId}::uuid, ${ids.next()}::uuid, ${collectionId}::uuid, 'cross-tenant')`.execute(
            tenantDatabase(scope),
          ),
        ),
      ).rejects.toMatchObject({ code: "23503" });
      const hidden = await uow.withActor(otherActor, (scope) =>
        sql`SELECT * FROM knowledge.curated_qas WHERE document_id = ${doc.id}::uuid`.execute(
          tenantDatabase(scope),
        ),
      );
      expect(hidden.rows).toHaveLength(0);
      await expect(
        uow.withActor(actor, (scope) =>
          sql`UPDATE knowledge.curated_versions SET artifact = convert_to('changed','UTF8') WHERE workspace_id = ${scope.workspaceId}::uuid AND version_id = ${doc.currentVersionId}::uuid`.execute(
            tenantDatabase(scope),
          ),
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        uow.withActor(actor, (scope) =>
          sql`UPDATE knowledge.curated_qas SET answer = 'changed' WHERE workspace_id = ${scope.workspaceId}::uuid AND version_id = ${doc.currentVersionId}::uuid`.execute(
            tenantDatabase(scope),
          ),
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
    it("supports real agent visibility assignment and reversible revocation without deleting history", async () => {
      const original = (await service.listAgents(actor)).find(
        (a) => a.id === agentA,
      )!;
      await service.setAgentCollections(actor, agentA, {
        collectionIds: [...original.collectionIds, collectionId],
      });
      const search = new PostgresKnowledgeRepository();
      const runSearch = () =>
        workerUow.withActor(actor, (scope) =>
          search.searchPermittedReadyChunks(scope, {
            agentId: agentId(agentA),
            knowledgeBaseId: knowledgeBaseId(collectionId),
            query: "applicant age",
            terms: ["applicant", "age"],
            candidateLimit: 10,
            retrievalPolicyVersion: 1,
            queryEmbedding: null,
          }),
        );
      expect((await runSearch()).lexicalCandidates.length).toBeGreaterThan(0);
      await service.setAgentCollections(actor, agentA, {
        collectionIds: original.collectionIds,
      });
      expect((await runSearch()).lexicalCandidates).toHaveLength(0);
      const revoked = await owner.query<{ revoked_at: Date | null }>(
        "SELECT revoked_at FROM knowledge.agent_knowledge_bases WHERE workspace_id=$1 AND agent_id=$2 AND knowledge_base_id=$3",
        [workspaceA, agentA, collectionId],
      );
      expect(revoked.rows[0]?.revoked_at).toBeInstanceOf(Date);
      await service.setAgentCollections(actor, agentA, {
        collectionIds: [...original.collectionIds, collectionId],
      });
      expect((await runSearch()).lexicalCandidates.length).toBeGreaterThan(0);
      await expect(
        service.setAgentCollections(
          { ...actor, membershipRole: "OPERATOR" },
          agentA,
          { collectionIds: [] },
        ),
      ).rejects.toMatchObject({ category: "AUTHORIZATION" });
      await service.setAgentCollections(actor, agentA, {
        collectionIds: original.collectionIds,
      });
    });
    it("applies product filters and effective dates, and reports conflicting published answers", async () => {
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "minimum applicant age",
            lender: "Other lender",
          })
        ).kind,
      ).toBe("NO_RELIABLE_EVIDENCE");
      const future = await approve(
        await upload(
          "Future policy",
          "Applicants must be at least 23 years old.",
          { effectiveFrom: "2099-01-01T00:00:00.000Z" },
        ),
      );
      await finishPublication(
        await service.publish(
          actor,
          idKey(),
          future.id,
          future.currentVersionId,
        ),
      );
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "minimum applicant age",
          })
        ).answer,
      ).toContain("23");
      const duplicate = await approve(
        await upload(
          "Conflicting policy",
          "Applicants must be at least 30 years old.",
        ),
      );
      await expect(
        service.publish(
          actor,
          idKey(),
          duplicate.id,
          duplicate.currentVersionId,
        ),
      ).rejects.toMatchObject({ category: "CONFLICT" });
      const conflict = await approve(
        await upload(
          "Other lender policy",
          "Applicants must be at least 30 years old.",
          { lender: "Another lender" },
        ),
      );
      await finishPublication(
        await service.publish(
          actor,
          idKey(),
          conflict.id,
          conflict.currentVersionId,
        ),
      );
      const result = await service.testKnowledge(actor, collectionId, {
        query: "minimum applicant age",
      });
      expect(result.kind).toBe("KNOWLEDGE_CONFLICT");
      expect(result.answer).toBeNull();
      expect(result.matches.some((m) => m.documentId === future.id)).toBe(
        false,
      );
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "minimum applicant age",
            lender: "Example lender",
          })
        ).answer,
      ).toContain("23");
      expect(
        (
          await service.testKnowledge(actor, collectionId, {
            query: "volcanic geology cryptocurrency",
          })
        ).kind,
      ).toBe("NO_RELIABLE_EVIDENCE");
    });
    it("persists generation failure and allows an explicit retry without losing the source", async () => {
      const failing = makeService({
        generate: async () => {
          throw new Error("private provider diagnostic must not escape");
        },
      });
      const doc = await failing.submitDocument(actor, idKey(), {
        collectionId,
        title: "Retry source",
        metadata,
        content: {
          sourceType: "TEXT",
          text: "A property valuation is required for a home loan.",
        },
      });
      expect(doc.versions[0]).toMatchObject({
        status: "FAILED",
        failureCode: "KNOWLEDGE_QA_GENERATION_FAILED",
        qas: [],
      });
      const retried = await service.retryGeneration(
        actor,
        doc.id,
        doc.currentVersionId,
      );
      expect(retried.versions[0]!.status).toBe("REVIEW");
      expect(retried.versions).toHaveLength(1);
      await expect(
        service.retryGeneration(actor, doc.id, doc.currentVersionId),
      ).rejects.toMatchObject({ category: "CONFLICT" });
    });
    it("fences stale generators and permits only one review at a revision", async () => {
      const failed = await makeService({
        generate: async () => {
          throw new Error("retry fixture");
        },
      }).submitDocument(actor, idKey(), {
        collectionId,
        title: "Stale source",
        metadata,
        content: {
          sourceType: "TEXT",
          text: "Borrowers provide income evidence.",
        },
      });
      const repository = new PostgresKnowledgeCurationRepository();
      const token = ids.next();
      const work = await uow.withActor(actor, (scope) =>
        repository.claimRetry(
          scope,
          failed.id,
          failed.currentVersionId,
          token,
          new Date(Date.now() + 30_000),
        ),
      );
      await owner.query(
        "UPDATE knowledge.curated_versions SET processing_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND version_id=$2",
        [workspaceA, failed.currentVersionId],
      );
      const generated = await generator.generate({ artifact: work.artifact });
      const saved = await uow.withActor(actor, (scope) =>
        repository.completeGeneration(scope, {
          documentId: failed.id,
          versionId: failed.currentVersionId,
          token,
          normalizedContent: generated.processed.normalizedContent,
          chunks: generated.processed.chunks,
          generation: generated.generation,
          qas: [],
        }),
      );
      expect(saved).toBe(false);
      const retried = await service.retryGeneration(
        actor,
        failed.id,
        failed.currentVersionId,
      );
      const qa = retried.versions[0]!.qas[0]!;
      const writes = await Promise.allSettled(
        ["APPROVED", "REJECTED"].map((status) =>
          service.updateQa(actor, retried.id, retried.currentVersionId, qa.id, {
            question: qa.question,
            answer: qa.answer,
            status: status as "APPROVED" | "REJECTED",
            expectedRevision: qa.revision,
          }),
        ),
      );
      expect(writes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(writes.filter((r) => r.status === "rejected")).toHaveLength(1);
    });
  },
);

async function cleanup(): Promise<void> {
  await owner.query("BEGIN");
  try {
    const sources = (
      await owner.query<{ document_id: string }>(
        "SELECT document_id FROM knowledge.curated_documents WHERE document_id::text LIKE 'c1370000-%'",
      )
    ).rows.map((r) => r.document_id);
    const runs = (
      await owner.query<{ ingestion_run_id: string; job_id: string }>(
        "SELECT ingestion_run_id, job_id FROM knowledge.ingestion_runs WHERE source_id=ANY($1::uuid[])",
        [sources],
      )
    ).rows;
    await owner.query(
      "DELETE FROM knowledge.curated_qas WHERE document_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.curated_versions WHERE document_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.curated_documents WHERE document_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.chunk_embeddings WHERE chunk_id IN (SELECT chunk_id FROM knowledge.chunks WHERE source_id=ANY($1::uuid[]))",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.chunks WHERE source_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "UPDATE knowledge.sources SET current_document_version_id=NULL, corpus_generation=0 WHERE source_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.ingestion_events WHERE ingestion_run_id=ANY($1::uuid[])",
      [runs.map((r) => r.ingestion_run_id)],
    );
    await owner.query(
      "DELETE FROM knowledge.ingestion_runs WHERE source_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.document_versions WHERE source_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.source_artifacts WHERE source_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM knowledge.sources WHERE source_id=ANY($1::uuid[])",
      [sources],
    );
    await owner.query(
      "DELETE FROM infra.outbox_events WHERE payload->>'sourceId'=ANY($1::text[])",
      [sources],
    );
    await owner.query("DELETE FROM infra.jobs WHERE job_id=ANY($1::uuid[])", [
      runs.map((r) => r.job_id),
    ]);
    await owner.query(
      "DELETE FROM knowledge.agent_knowledge_bases WHERE knowledge_base_id::text LIKE 'c1370000-%'",
    );
    await owner.query(
      "DELETE FROM knowledge.knowledge_bases WHERE knowledge_base_id::text LIKE 'c1370000-%'",
    );
    await owner.query(
      "DELETE FROM infra.idempotency_keys WHERE idempotency_key LIKE 'curation-integration-%'",
    );
    await owner.query(
      "DELETE FROM audit.audit_events WHERE target_id LIKE 'c1370000-%'",
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
