import { randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import {
  PostgresConnection,
  PostgresIdempotencyStore,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import { sql } from "kysely";
import {
  DeterministicKnowledgeEmbeddingProvider,
  GroundedKnowledgeQaGenerator,
  KnowledgeArtifactProcessor,
  LocalKnowledgeSourceExtractorRegistry,
  type CuratedKnowledgeDocument,
  type KnowledgeDocumentMetadata,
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

import type { LoanContextSnapshot } from "../loan-context/types.js";
import { loadTestConfig } from "../testing/test-environment.js";
import { createLoanKnowledgeWorker } from "./loan-knowledge-worker.js";
import { PostgresKnowledgeCurationService } from "./postgres-knowledge-curation-service.js";
import { PostgresLoanContextKnowledgeProvider } from "./postgres-loan-context-knowledge.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";
import { PostgresLoanContextService } from "./postgres-loan-context-service.js";

const config = loadTestConfig();
const tenant = workspaceId(randomUUID());
const human = principalId(randomUUID());
const workerPrincipal = principalId(randomUUID());
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const actor: ActorContext = {
  workspaceId: tenant,
  principalId: human,
  requestId: requestId(randomUUID()),
  traceId: traceId(randomUUID()),
  principalType: "HUMAN",
  authenticationMethod: "API_KEY",
  membershipRole: "OWNER",
  grantedPermissions: [
    "loan:read",
    "loan:write",
    "knowledge:read",
    "knowledge:write",
  ],
  permissionsVersion: 1,
};
const metadata: KnowledgeDocumentMetadata = {
  loanProduct: "Home loan",
  lender: "Example lender",
  language: "en",
  effectiveFrom: null,
  effectiveUntil: null,
};
let app: PostgresConnection;
let uow: PostgresTenantUnitOfWork;
let worker: Awaited<ReturnType<typeof createLoanKnowledgeWorker>>;
let curation: PostgresKnowledgeCurationService;
let provider: PostgresLoanContextKnowledgeProvider;
let collectionId: string;
let liveDocument: CuratedKnowledgeDocument;
let snapshot: LoanContextSnapshot;

describe.sequential(
  "loan context campaign-authorized PostgreSQL knowledge",
  () => {
    beforeAll(async () => {
      await admin.connect();
      await admin.query("SET ROLE durbash_owner");
      await admin.query(
        "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES ($1,$2,'Loan context knowledge test')",
        [tenant, `context-knowledge-${tenant}`],
      );
      await admin.query(
        "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES ($1::uuid,'HUMAN','loan-context-knowledge-test',$1::text,'Test operator'),($2::uuid,'SERVICE','loan-context-knowledge-test',$2::text,'Test publication worker')",
        [human, workerPrincipal],
      );
      await admin.query(
        "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES ($1,$2,'OWNER',ARRAY['loan:read','loan:write','knowledge:read','knowledge:write']),($1,$3,'SERVICE',ARRAY['job:execute'])",
        [tenant, human, workerPrincipal],
      );
      app = new PostgresConnection({
        url: config.database.url,
        poolMin: 0,
        poolMax: 3,
        applicationName: "loan-context-knowledge-test",
        statementTimeoutMs: 5000,
        lockTimeoutMs: 5000,
      });
      uow = new PostgresTenantUnitOfWork(app);
      const ids = new UuidV7Generator();
      curation = new PostgresKnowledgeCurationService(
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
      provider = new PostgresLoanContextKnowledgeProvider(uow);
      worker = await createLoanKnowledgeWorker({
        databaseUrl: config.database.workerUrl,
        workspaceId: tenant,
        principalId: workerPrincipal,
        pollIntervalMs: 1000,
      });
      collectionId = (
        await curation.createCollection(actor, randomUUID(), {
          name: "Context scoped policies",
          description: "Synthetic fixture",
        })
      ).id;
      const data = fixtureData();
      await new PostgresLoanWorkspaceService(uow).save(actor, {
        expectedRevision: 0,
        data,
      });
      snapshot = fixtureSnapshot(data);
      liveDocument = await upload("Applicants must be at least 21 years old.");
    });

    afterAll(async () => {
      await worker?.close();
      await app?.destroy();
      await admin.query("BEGIN");
      try {
        for (const table of [
          "context_document_links",
          "context_agent_collections",
        ])
          await admin.query(`DELETE FROM loan.${table} WHERE workspace_id=$1`, [
            tenant,
          ]);
        for (const table of [
          "curated_qas",
          "curated_versions",
          "curated_documents",
          "chunk_embeddings",
          "chunks",
        ])
          await admin.query(
            `DELETE FROM knowledge.${table} WHERE workspace_id=$1`,
            [tenant],
          );
        await admin.query(
          "UPDATE knowledge.sources SET current_document_version_id=NULL,corpus_generation=0 WHERE workspace_id=$1",
          [tenant],
        );
        for (const table of [
          "ingestion_events",
          "ingestion_runs",
          "document_versions",
          "source_artifacts",
          "sources",
          "knowledge_bases",
        ])
          await admin.query(
            `DELETE FROM knowledge.${table} WHERE workspace_id=$1`,
            [tenant],
          );
        await admin.query(
          "DELETE FROM audit.audit_events WHERE workspace_id=$1",
          [tenant],
        );
        await admin.query(
          "DELETE FROM platform.workspaces WHERE workspace_id=$1",
          [tenant],
        );
        await admin.query(
          "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
          [[human, workerPrincipal]],
        );
        await admin.query("COMMIT");
      } catch (error) {
        await admin.query("ROLLBACK");
        throw error;
      } finally {
        await admin.end();
      }
    });

    it("requires both an explicit document link and agent collection access, then excludes draft content", async () => {
      expect((await provider.search(actor, snapshot)).status).toBe("EMPTY");
      await link("reference", liveDocument.id);
      expect((await provider.search(actor, snapshot)).status).toBe("EMPTY");
      await grant();
      expect((await provider.search(actor, snapshot)).status).toBe("EMPTY");
      liveDocument = await publish(liveDocument);
      const result = await provider.search(actor, snapshot);
      expect(result.status).toBe("FOUND");
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]).toMatchObject({
        documentId: liveDocument.id,
        versionId: liveDocument.publishedVersionId,
        answer: "Applicants must be at least 21 years old.",
      });
      expect(result.matches[0]?.evidence[0]?.quote).toContain("21");
      expect(await provider.fingerprint(actor, snapshot)).toBe(
        result.sourceFingerprint,
      );
    });

    it("filters campaign membership, product and assigned lender before ranking", async () => {
      const notAttached = await publish(
        await upload(
          "Applicants must be at least 21 years old.",
          {},
          undefined,
          "What is the minimum applicant age for the other campaign?",
        ),
      );
      const business = await publish(
        await upload("Applicants must be at least 70 years old.", {
          loanProduct: "Business loan",
        }),
      );
      const lender = await publish(
        await upload("Applicants must be at least 25 years old.", {
          lender: "Other lender",
        }),
      );
      const draft = await upload("Applicants must be at least 99 years old.");
      await link("not-attached", notAttached.id);
      await link("wrong-product", business.id);
      await link("wrong-lender", lender.id);
      await link("draft", draft.id);
      const result = await provider.search(actor, snapshot);
      expect(result.status).toBe("FOUND");
      expect(result.matches.map((match) => match.documentId)).toEqual([
        liveDocument.id,
      ]);
    });

    it("lists only actual campaign document collections, including missing, unpublished and mismatched links without content", async () => {
      const extraCollection = (
        await curation.createCollection(actor, randomUUID(), {
          name: "Agent-only unrelated collection",
          description: "Never linked to this campaign",
        })
      ).id;
      await admin.query(
        "INSERT INTO loan.context_agent_collections(workspace_id,agent_id,collection_id) VALUES($1,'agent',$2)",
        [tenant, extraCollection],
      );
      const context = new PostgresLoanContextService(
        uow,
        provider,
        new SystemClock(),
        new UuidV7Generator(),
      );
      const links = await context.getCampaignKnowledgeLinks(actor, "campaign");
      expect(links).toMatchObject({
        campaignId: "campaign",
        agentId: "agent",
        assignedDocumentCount: 4,
        linkedDocumentCount: 4,
        readyDocumentCount: 2,
      });
      expect(links.collections).toEqual([
        {
          id: collectionId,
          name: "Context scoped policies",
          status: "PARTIAL",
          agentAllowed: true,
          documentCount: 4,
          readyDocumentCount: 2,
        },
      ]);
      expect(
        links.documents.map((document) => [
          document.loanDocumentId,
          document.status,
        ]),
      ).toEqual([
        ["reference", "READY"],
        ["wrong-product", "PRODUCT_MISMATCH"],
        ["wrong-lender", "READY"],
        ["draft", "NOT_PUBLISHED"],
      ]);
      expect(
        links.documents.some(
          (document) => document.loanDocumentId === "not-attached",
        ),
      ).toBe(false);
      expect(JSON.stringify(links)).not.toContain("Applicants must");
      expect(JSON.stringify(links)).not.toContain(
        "Agent-only unrelated collection",
      );
      // Unlinked is distinct from linked-but-unpublished and a failed request.
      await admin.query(
        "DELETE FROM loan.context_document_links WHERE workspace_id=$1 AND loan_document_id='reference'",
        [tenant],
      );
      try {
        expect(
          (await context.getCampaignKnowledgeLinks(actor, "campaign"))
            .documents[0],
        ).toMatchObject({
          loanDocumentId: "reference",
          knowledgeDocumentId: null,
          collectionId: null,
          status: "UNLINKED",
        });
      } finally {
        await link("reference", liveDocument.id);
      }
    });

    it("uses current agent grants and shared source governance for campaign link readiness", async () => {
      const context = new PostgresLoanContextService(
        uow,
        provider,
        new SystemClock(),
        new UuidV7Generator(),
      );
      await admin.query(
        "DELETE FROM loan.context_agent_collections WHERE workspace_id=$1 AND agent_id='agent' AND collection_id=$2",
        [tenant, collectionId],
      );
      try {
        const denied = await context.getCampaignKnowledgeLinks(
          actor,
          "campaign",
        );
        expect(denied.collections[0]).toMatchObject({
          agentAllowed: false,
          status: "UNAVAILABLE",
          readyDocumentCount: 0,
        });
        expect(denied.documents[0]?.status).toBe("AGENT_NOT_ALLOWED");
      } finally {
        await grant();
      }
      await admin.query(
        "UPDATE knowledge.knowledge_bases SET status='ARCHIVED' WHERE workspace_id=$1 AND knowledge_base_id=$2",
        [tenant, collectionId],
      );
      try {
        expect(
          (await context.getCampaignKnowledgeLinks(actor, "campaign"))
            .documents[0]?.status,
        ).toBe("COLLECTION_INACTIVE");
      } finally {
        await admin.query(
          "UPDATE knowledge.knowledge_bases SET status='ACTIVE' WHERE workspace_id=$1 AND knowledge_base_id=$2",
          [tenant, collectionId],
        );
      }
      await admin.query(
        "UPDATE knowledge.sources SET status='ARCHIVED' WHERE workspace_id=$1 AND source_id=$2",
        [tenant, liveDocument.id],
      );
      try {
        expect(
          (await context.getCampaignKnowledgeLinks(actor, "campaign"))
            .documents[0]?.status,
        ).toBe("SOURCE_UNAVAILABLE");
      } finally {
        await admin.query(
          "UPDATE knowledge.sources SET status='ACTIVE' WHERE workspace_id=$1 AND source_id=$2",
          [tenant, liveDocument.id],
        );
      }
      expect(
        (await context.getCampaignKnowledgeLinks(actor, "campaign"))
          .documents[0]?.status,
      ).toBe("READY");
    });

    it("requires both current read permissions and never resolves a campaign from another tenant", async () => {
      const context = new PostgresLoanContextService(
        uow,
        provider,
        new SystemClock(),
        new UuidV7Generator(),
      );
      await expect(
        context.getCampaignKnowledgeLinks(
          { ...actor, grantedPermissions: ["loan:read"] },
          "campaign",
        ),
      ).rejects.toMatchObject({ code: "LOAN_CAMPAIGN_KNOWLEDGE_FORBIDDEN" });
      await expect(
        context.getCampaignKnowledgeLinks(
          { ...actor, permissionsVersion: 0 },
          "campaign",
        ),
      ).rejects.toMatchObject({ code: "LOAN_CAMPAIGN_KNOWLEDGE_FORBIDDEN" });
      await expect(
        context.getCampaignKnowledgeLinks(actor, "missing-campaign"),
      ).rejects.toMatchObject({ code: "LOAN_CAMPAIGN_KNOWLEDGE_NOT_FOUND" });
      const other = workspaceId(randomUUID());
      await admin.query(
        "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Other links fixture')",
        [other, `links-${other}`],
      );
      await admin.query(
        "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','knowledge:read'])",
        [other, human],
      );
      try {
        await expect(
          context.getCampaignKnowledgeLinks(
            { ...actor, workspaceId: other },
            "campaign",
          ),
        ).rejects.toMatchObject({ code: "LOAN_CAMPAIGN_KNOWLEDGE_NOT_FOUND" });
      } finally {
        await admin.query(
          "DELETE FROM platform.workspaces WHERE workspace_id=$1",
          [other],
        );
      }
    });

    it("keeps the current published version during review and switches fingerprint after publication", async () => {
      const before = await provider.search(actor, snapshot);
      const replacement = await upload(
        "Applicants must be at least 23 years old.",
        {},
        liveDocument.id,
      );
      expect(
        (await provider.search(actor, snapshot)).matches[0]?.versionId,
      ).toBe(liveDocument.publishedVersionId);
      liveDocument = await publish(replacement);
      const after = await provider.search(actor, snapshot);
      expect(after.status).toBe("FOUND");
      expect(after.matches[0]).toMatchObject({
        versionId: liveDocument.publishedVersionId,
        answer: "Applicants must be at least 23 years old.",
      });
      expect(after.sourceFingerprint).not.toBe(before.sourceFingerprint);
    });

    it("holds narrowly scoped publication and archival fences until the final caller transaction commits", async () => {
      const before = await provider.search(actor, snapshot);
      let release!: () => void;
      let acquired!: (fingerprint: string) => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<string>((resolve) => {
        acquired = resolve;
      });
      const held = uow.withActor(actor, async (scope) => {
        const fingerprint = await provider.fingerprintInScope(
          actor,
          snapshot,
          scope,
        );
        acquired(fingerprint);
        await gate;
        return fingerprint;
      });
      try {
        expect(await ready).toBe(before.sourceFingerprint);
        await admin.query("SET lock_timeout='150ms'");
        // The ordinary archival mutation cannot cross the context/send gate.
        await expect(
          admin.query(
            "UPDATE knowledge.sources SET status='ARCHIVED' WHERE workspace_id=$1 AND source_id=$2",
            [tenant, liveDocument.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
        await expect(
          admin.query(
            "UPDATE knowledge.knowledge_bases SET status='ARCHIVED' WHERE workspace_id=$1 AND knowledge_base_id=$2",
            [tenant, collectionId],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
        // Curation uses this same exclusive document lock before first publication.
        const publication = await admin.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked",
          [`${tenant}:curated-document:${liveDocument.id}`],
        );
        expect(publication.rows[0]?.locked).toBe(false);

        const unrelated = await admin.query<{ knowledge_document_id: string }>(
          "SELECT knowledge_document_id FROM loan.context_document_links WHERE workspace_id=$1 AND loan_document_id='not-attached'",
          [tenant],
        );
        const otherId = unrelated.rows[0]!.knowledge_document_id;
        const notLocked = await admin.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked",
          [`${tenant}:curated-document:${otherId}`],
        );
        expect(notLocked.rows[0]?.locked).toBe(true);
        await admin.query(
          "UPDATE knowledge.sources SET status='ARCHIVED' WHERE workspace_id=$1 AND source_id=$2",
          [tenant, otherId],
        );
        await admin.query(
          "UPDATE knowledge.sources SET status='ACTIVE' WHERE workspace_id=$1 AND source_id=$2",
          [tenant, otherId],
        );
      } finally {
        release();
        await held;
        await admin.query("RESET lock_timeout");
      }
      await admin.query(
        "UPDATE knowledge.sources SET status='ARCHIVED' WHERE workspace_id=$1 AND source_id=$2",
        [tenant, liveDocument.id],
      );
      const after = await provider.fingerprint(actor, snapshot);
      expect(after).not.toBe(before.sourceFingerprint);
      await admin.query(
        "UPDATE knowledge.sources SET status='ACTIVE' WHERE workspace_id=$1 AND source_id=$2",
        [tenant, liveDocument.id],
      );
    });

    it("does not grant general knowledge mutation or permit an unrelated campaign fence", async () => {
      const grants = await admin.query<{
        source_update: boolean;
        collection_update: boolean;
        worker_execute: boolean;
      }>(`SELECT has_table_privilege('durbash_app','knowledge.sources','UPDATE') source_update,
        has_table_privilege('durbash_app','knowledge.knowledge_bases','UPDATE') collection_update,
        has_function_privilege('durbash_worker','loan.lock_context_knowledge(text,text)','EXECUTE') worker_execute`);
      expect(grants.rows[0]).toEqual({
        source_update: false,
        collection_update: false,
        worker_execute: false,
      });
      await uow.withActor(actor, async (scope) => {
        const wrong = await sql<{
          allowed: boolean;
        }>`SELECT loan.lock_context_knowledge('another-campaign','agent') allowed`.execute(
          tenantDatabase(scope),
        );
        expect(wrong.rows[0]?.allowed).toBe(false);
      });
    });

    it("invalidates evidence on agent access revocation and source archival", async () => {
      const before = await provider.search(actor, snapshot);
      await admin.query(
        "DELETE FROM loan.context_agent_collections WHERE workspace_id=$1 AND agent_id='agent'",
        [tenant],
      );
      const revoked = await provider.search(actor, snapshot);
      expect(revoked.status).toBe("EMPTY");
      expect(revoked.sourceFingerprint).not.toBe(before.sourceFingerprint);
      await grant();
      await admin.query(
        "UPDATE knowledge.sources SET status='ARCHIVED' WHERE workspace_id=$1 AND source_id=$2",
        [tenant, liveDocument.id],
      );
      const archived = await provider.search(actor, snapshot);
      expect(archived.status).toBe("EMPTY");
      expect(archived.sourceFingerprint).not.toBe(before.sourceFingerprint);
    });
  },
);

async function link(
  loanDocument: string,
  knowledgeDocument: string,
): Promise<void> {
  await admin.query(
    "INSERT INTO loan.context_document_links(workspace_id,loan_document_id,knowledge_document_id) VALUES ($1,$2,$3)",
    [tenant, loanDocument, knowledgeDocument],
  );
}
async function grant(): Promise<void> {
  await admin.query(
    "INSERT INTO loan.context_agent_collections(workspace_id,agent_id,collection_id) VALUES ($1,'agent',$2)",
    [tenant, collectionId],
  );
}
async function upload(
  answer: string,
  extras: Partial<KnowledgeDocumentMetadata> = {},
  documentId?: string,
  question = "What is the minimum applicant age?",
): Promise<CuratedKnowledgeDocument> {
  return curation.submitDocument(
    actor,
    randomUUID(),
    {
      collectionId,
      title: "Applicant age policy",
      metadata: { ...metadata, ...extras },
      content: {
        sourceType: "MANUAL_FAQ",
        entries: [{ question, answer }],
      },
    },
    documentId,
  );
}
async function publish(
  document: CuratedKnowledgeDocument,
): Promise<CuratedKnowledgeDocument> {
  const version = document.versions.find(
    (entry) => entry.id === document.currentVersionId,
  )!;
  const qa = version.qas[0]!;
  await curation.updateQa(actor, document.id, version.id, qa.id, {
    question: qa.question,
    answer: qa.answer,
    status: "APPROVED",
    expectedRevision: qa.revision,
  });
  await curation.publish(actor, randomUUID(), document.id, version.id);
  expect(await worker.pollOnce()).toEqual({ claimed: true, completed: true });
  return curation.getDocument(actor, document.id);
}

function fixtureData(): LoanWorkspaceData {
  const data = createEmptyLoanWorkspaceData();
  data.contacts = [
    {
      id: "contact",
      name: "Rahul",
      phone: "+919998887777",
      city: "Pune",
      language: "English",
      group: "Fixture",
      consent: "Opted in",
      owner: "AI",
    },
  ];
  data.applications = [
    {
      id: "lead",
      contactId: "contact",
      product: "Home loan",
      amount: 700000,
      stage: "New enquiry",
      lender: "Example lender",
      documents: [],
    },
  ];
  data.agents = [
    {
      id: "agent",
      name: "Loan agent",
      role: "Loan assistance",
      initials: "LA",
      active: true,
      languages: ["English"],
      handoff: "Advisor",
    },
  ];
  data.funnels = [
    {
      id: "funnel",
      name: "Home loans",
      product: "Home loan",
      stages: ["New enquiry", "Closed"],
    },
  ];
  data.templates = [
    {
      id: "template",
      name: "Welcome",
      language: "English",
      category: "Utility",
      status: "Approved",
      body: "Hello",
    },
  ];
  data.documents = [
    "reference",
    "not-attached",
    "wrong-product",
    "wrong-lender",
    "draft",
  ].map((id) => ({
    id,
    name: id,
    product: "Home loan",
    purpose: "Agent reference",
    size: "1 KB",
    updatedAt: "2026-09-25",
  }));
  data.campaigns = [
    {
      id: "campaign",
      name: "Home loan campaign",
      product: "Home loan",
      objective: "Answer enquiries",
      status: "Active",
      agentId: "agent",
      owner: "Advisor",
      audience: "Fixture",
      leads: [
        {
          contactId: "contact",
          applicationId: "lead",
          delivery: "Read",
          replied: true,
        },
      ],
      documentIds: ["reference", "wrong-product", "wrong-lender", "draft"],
      funnelId: "funnel",
      templateId: "template",
      schedule: "Now",
      createdAt: "2026-09-25T12:00:00.000Z",
    },
  ];
  return data;
}
function fixtureSnapshot(data: LoanWorkspaceData): LoanContextSnapshot {
  return {
    identity: {
      workspaceId: tenant,
      admissionId: randomUUID(),
      contactId: "contact",
      campaignId: "campaign",
      leadId: "lead",
      agentId: "agent",
      bindingVersion: "1",
      inboundMessageId: "message",
      admittedThroughPosition: "1",
    },
    workspaceRevision: "1",
    sourceFingerprint: "fixture",
    contact: data.contacts[0]!,
    lead: data.applications[0]!,
    campaign: data.campaigns[0]!,
    agent: data.agents[0]!,
    funnel: data.funnels[0]!,
    input: {
      id: "message",
      contactId: "contact",
      text: "What is the minimum applicant age?",
      direction: "inbound",
      sender: "Rahul",
      at: "2026-09-25T12:00:00.000Z",
      position: "1",
      campaignId: "campaign",
      leadId: "lead",
    },
    recentMessages: [],
    unsummarizedMessages: [],
    historyOverflow: false,
    summary: null,
    topicMismatch: false,
  };
}
