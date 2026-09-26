import { sql } from "kysely";
import type { KnowledgeSubmissionContent } from "@durbash/contracts";
import type { IdempotencyStore } from "@durbash/infra";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  encodeManualFaqArtifact,
  hashKnowledgeArtifact,
  validateKnowledgeArtifact,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  DeterministicKnowledgeEmbeddingProvider,
  validateKnowledgeEmbedding,
  fuseKnowledgeCandidateChannels,
  type KnowledgeChunk,
  type KnowledgeChannelCandidate,
  type CuratedKnowledgeAgent,
  type CuratedKnowledgeDocument,
  type CuratedKnowledgeQa,
  type CuratedKnowledgeTestResult,
  type KnowledgeArtifact,
  type KnowledgeCollection,
  type KnowledgeDocumentMetadata,
  type KnowledgeIngestionRepository,
  type KnowledgeQaGenerator,
} from "@durbash/knowledge";
import { PostgresKnowledgeCurationRepository } from "@durbash/knowledge/postgres";
import {
  applicationFailure,
  isApplicationFailure,
  knowledgeBaseId,
  knowledgeSourceId,
  knowledgeChunkId,
  knowledgeVersionId,
  sha256,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

const PROCESSING_LEASE_MS = 3 * 60_000;

export class PostgresKnowledgeCurationService {
  private readonly repository = new PostgresKnowledgeCurationRepository();
  private readonly embeddings = new DeterministicKnowledgeEmbeddingProvider();
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly idempotency: IdempotencyStore,
    private readonly ingestion: KnowledgeIngestionRepository,
    private readonly generator: KnowledgeQaGenerator,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly options: {
      readonly jobMaxAttempts: number;
      readonly outboxMaxAttempts: number;
    },
  ) {}

  listCollections(actor: ActorContext): Promise<KnowledgeCollection[]> {
    assertAccess(actor, "read");
    return this.unitOfWork.withActor(actor, (scope) =>
      this.repository.listCollections(scope),
    );
  }
  createCollection(
    actor: ActorContext,
    key: string,
    input: { name: string; description: string },
  ): Promise<KnowledgeCollection> {
    const name = boundedText(input.name, "Collection name", 128);
    const description = boundedText(
      input.description,
      "Description",
      2000,
      true,
    );
    return this.unitOfWork.withActor(actor, async (scope) => {
      const command = "knowledge.curation.collection.create@1";
      const hash = sha256({ command, input });
      const replay = await this.reserve(scope, actor, command, key, hash);
      if (replay !== null) {
        const found = (await this.repository.listCollections(scope)).find(
          (c) => c.id === replay,
        );
        if (found === undefined)
          throw invalid("The saved collection result was not found");
        return found;
      }
      const id = this.ids.next();
      await this.repository.createCollection(scope, id, name, description);
      await this.audit(scope, actor, "collection.created", id, {});
      await this.complete(scope, actor, command, key, hash, id);
      const found = (await this.repository.listCollections(scope)).find(
        (c) => c.id === id,
      );
      if (found === undefined) throw invalid("The collection was not created");
      return found;
    });
  }
  listDocuments(
    actor: ActorContext,
    collectionId: string,
  ): Promise<CuratedKnowledgeDocument[]> {
    assertAccess(actor, "read");
    return this.unitOfWork.withActor(actor, (scope) =>
      this.repository.listDocuments(scope, collectionId),
    );
  }

  getDocument(
    actor: ActorContext,
    documentId: string,
  ): Promise<CuratedKnowledgeDocument> {
    assertAccess(actor, "read");
    return this.unitOfWork.withActor(actor, (scope) =>
      this.repository.getDocument(scope, documentId),
    );
  }
  async submitDocument(
    actor: ActorContext,
    key: string,
    input: {
      collectionId: string;
      title: string;
      metadata: KnowledgeDocumentMetadata;
      content: KnowledgeSubmissionContent;
    },
    requestedDocumentId?: string,
  ): Promise<CuratedKnowledgeDocument> {
    const title = boundedText(input.title, "Document title", 256);
    const metadata = validateMetadata(input.metadata);
    const artifact = prepareArtifact(input.content);
    const artifactHash = hashKnowledgeArtifact(artifact.bytes);
    const command = "knowledge.curation.document.submit@1";
    const hash = sha256({
      command,
      input,
      documentId: requestedDocumentId ?? null,
    });
    const admission = await this.unitOfWork.withActor(actor, async (scope) => {
      const replay = await this.reserve(scope, actor, command, key, hash);
      if (replay !== null) return { documentId: replay, work: null };
      const documentId = requestedDocumentId ?? this.ids.next();
      let ordinal = 1;
      if (requestedDocumentId === undefined) {
        await this.repository.createDocument(
          scope,
          documentId,
          input.collectionId,
          title,
        );
      } else {
        const doc = await this.repository.getDocument(scope, documentId, true);
        const previous = doc.versions[0];
        if (previous === undefined)
          throw invalid("The document has no version");
        if (
          doc.collectionId !== input.collectionId ||
          doc.title !== title ||
          sha256(previous.metadata) !== sha256(metadata)
        ) {
          throw conflict(
            "A replacement must retain its collection, title and loan metadata. Create a new document to change them",
          );
        }
        ordinal = previous.number + 1;
      }
      const versionId = this.ids.next();
      const token = this.ids.next();
      await this.repository.createVersion(scope, {
        documentId,
        versionId,
        ordinal,
        artifact,
        artifactHash,
        fileName:
          input.content.sourceType === "PDF"
            ? (input.content.fileName ?? null)
            : null,
        metadata,
        processingToken: token,
        processingUntil: new Date(
          this.clock.now().getTime() + PROCESSING_LEASE_MS,
        ),
      });
      await this.audit(scope, actor, "document.uploaded", documentId, {
        versionId,
        sourceType: artifact.sourceType,
        artifactHash,
      });
      // Save command identity before generation: if the HTTP request is lost, retries
      // return the same stored version instead of uploading duplicate evidence.
      await this.complete(scope, actor, command, key, hash, documentId);
      return { documentId, work: { versionId, token } };
    });
    if (admission.work !== null)
      await this.generate(
        actor,
        admission.documentId,
        admission.work.versionId,
        admission.work.token,
        artifact,
      );
    return this.getDocument(actor, admission.documentId);
  }
  async retryGeneration(
    actor: ActorContext,
    documentId: string,
    versionId: string,
  ): Promise<CuratedKnowledgeDocument> {
    assertAccess(actor, "write");
    const token = this.ids.next();
    const work = await this.unitOfWork.withActor(actor, async (scope) => {
      const doc = await this.repository.getDocument(scope, documentId, true);
      if (doc.currentVersionId !== versionId)
        throw conflict("Only the latest document version can be regenerated");
      const claimed = await this.repository.claimRetry(
        scope,
        documentId,
        versionId,
        token,
        new Date(this.clock.now().getTime() + PROCESSING_LEASE_MS),
      );
      await this.audit(scope, actor, "generation.retried", documentId, {
        versionId,
      });
      return claimed;
    });
    await this.generate(actor, documentId, versionId, token, work.artifact);
    return this.getDocument(actor, documentId);
  }
  updateQa(
    actor: ActorContext,
    documentId: string,
    versionId: string,
    qaId: string,
    input: {
      question: string;
      answer: string;
      status: CuratedKnowledgeQa["status"];
      expectedRevision: number;
    },
  ): Promise<CuratedKnowledgeDocument> {
    assertAccess(actor, "write");
    const question = boundedText(input.question, "Question", 1000);
    const answer = boundedText(input.answer, "Answer", 4000);
    if (
      !["DRAFT", "APPROVED", "REJECTED"].includes(input.status) ||
      !Number.isInteger(input.expectedRevision) ||
      input.expectedRevision < 1
    )
      throw invalid("The Q&A review is invalid");
    return this.unitOfWork.withActor(actor, async (scope) => {
      const doc = await this.repository.getDocument(scope, documentId, true);
      if (doc.currentVersionId !== versionId)
        throw conflict("Only the latest document version can be reviewed");
      await this.repository.reviewQa(scope, documentId, versionId, qaId, {
        ...input,
        question,
        answer,
      });
      await this.audit(scope, actor, "qa.reviewed", qaId, {
        documentId,
        versionId,
        status: input.status,
        revision: input.expectedRevision + 1,
      });
      return this.repository.getDocument(scope, documentId);
    });
  }
  publish(
    actor: ActorContext,
    key: string,
    documentId: string,
    versionId: string,
  ): Promise<CuratedKnowledgeDocument> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      const command = "knowledge.curation.document.publish@1";
      const hash = sha256({ command, documentId, versionId });
      const replay = await this.reserve(scope, actor, command, key, hash);
      if (replay !== null) return this.repository.getDocument(scope, replay);
      const doc = await this.repository.getDocument(scope, documentId, true);
      await this.repository.lockVersionForPublication(
        scope,
        documentId,
        versionId,
      );
      const version = doc.versions.find((v) => v.id === versionId);
      if (version === undefined)
        throw invalid("The source version was not found");
      if (version.ingestionId !== null) {
        await this.complete(scope, actor, command, key, hash, documentId);
        return doc;
      }
      if (doc.currentVersionId !== versionId || version.status !== "REVIEW")
        throw conflict(
          "Only the latest version awaiting review can be published",
        );
      if (
        doc.versions.some(
          (v) =>
            v.publicationStatus === "QUEUED" ||
            v.publicationStatus === "PROCESSING",
        )
      )
        throw conflict(
          "A previous version is still publishing. Wait for it to finish",
        );
      const approved = version.qas.filter((q) => q.status === "APPROVED");
      if (approved.length === 0)
        throw invalid("Approve at least one Q&A before publishing");
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.workspaceId}:collection-publication:${doc.collectionId}`}, 0))`.execute(
        tenantDatabase(scope),
      );
      const claims = new Map<string, string>();
      for (const qa of approved) {
        const question = normalizedClaim(qa.question);
        const answer = normalizedClaim(qa.answer);
        const earlier = claims.get(question);
        if (earlier !== undefined && earlier !== answer)
          throw conflict(
            "Approved Q&As give different answers to the same question. Resolve the conflict before publishing",
          );
        claims.set(question, answer);
      }
      const existing = await sql<{
        question: string;
        answer: string;
      }>`SELECT q.question, q.answer FROM knowledge.curated_qas q
        JOIN knowledge.curated_versions v ON v.workspace_id = q.workspace_id AND v.document_id = q.document_id AND v.version_id = q.version_id
        JOIN knowledge.curated_documents d ON d.workspace_id = v.workspace_id AND d.document_id = v.document_id
        JOIN knowledge.ingestion_runs r ON r.workspace_id = v.workspace_id AND r.ingestion_run_id = v.ingestion_run_id
        JOIN knowledge.sources s ON s.workspace_id = r.workspace_id AND s.source_id = r.source_id
        WHERE d.workspace_id = ${scope.workspaceId}::uuid AND d.knowledge_base_id = ${doc.collectionId}::uuid AND d.document_id <> ${documentId}::uuid
          AND q.status = 'APPROVED' AND s.status = 'ACTIVE'
          AND (r.status IN ('QUEUED','PROCESSING') OR (r.status = 'READY' AND s.current_document_version_id = r.document_version_id))
          AND v.metadata->>'loanProduct' = ${version.metadata.loanProduct} AND v.metadata->>'lender' = ${version.metadata.lender} AND v.metadata->>'language' = ${version.metadata.language}
          AND (s.effective_until IS NULL OR ${version.metadata.effectiveFrom}::timestamptz IS NULL OR s.effective_until > ${version.metadata.effectiveFrom}::timestamptz)
          AND (s.effective_from IS NULL OR ${version.metadata.effectiveUntil}::timestamptz IS NULL OR s.effective_from < ${version.metadata.effectiveUntil}::timestamptz)`.execute(
        tenantDatabase(scope),
      );
      if (
        existing.rows.some((qa) => {
          const proposed = claims.get(normalizedClaim(qa.question));
          return (
            proposed !== undefined && proposed !== normalizedClaim(qa.answer)
          );
        })
      ) {
        throw conflict(
          "A published or publishing document gives a different answer to the same question for this lender, loan product and language",
        );
      }
      const artifact: KnowledgeArtifact = {
        sourceType: "MANUAL_FAQ",
        mediaType: "application/json",
        bytes: encodeManualFaqArtifact(
          approved.map((qa) => ({
            question: qa.question,
            answer: `${qa.answer}\n\nApplies to: loan product ${version.metadata.loanProduct || "all products"}; lender ${version.metadata.lender || "all lenders"}; language ${version.metadata.language}. Valid from ${version.metadata.effectiveFrom ?? "unspecified"} until ${version.metadata.effectiveUntil ?? "unspecified"}.\nSource: ${doc.title}; document ${documentId}; original version ${versionId}; Q&A ${qa.id}.\n${qa.evidence.map((e) => locationLabel(e.locations)).join("; ")}`,
          })),
        ),
      };
      validateKnowledgeArtifact(artifact);
      const admission = await this.ingestion.admit(scope, {
        knowledgeBaseId: knowledgeBaseId(doc.collectionId),
        sourceId: knowledgeSourceId(documentId),
        sourceType: "MANUAL_FAQ",
        title: doc.title,
        sensitivity: "INTERNAL",
        authority: "APPROVED",
        audience: ["ASSIGNED_KNOWLEDGE_BASE"],
        effectiveFrom:
          version.metadata.effectiveFrom === null
            ? null
            : new Date(version.metadata.effectiveFrom),
        effectiveUntil:
          version.metadata.effectiveUntil === null
            ? null
            : new Date(version.metadata.effectiveUntil),
        sourceMetadata: {
          curatedDocumentId: documentId,
          loanProduct: version.metadata.loanProduct,
          lender: version.metadata.lender,
          language: version.metadata.language,
        },
        artifact,
        artifactMetadata: {},
        artifactHash: hashKnowledgeArtifact(artifact.bytes),
        pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
        jobMaxAttempts: this.options.jobMaxAttempts,
        outboxMaxAttempts: this.options.outboxMaxAttempts,
        traceId: actor.traceId,
      });
      await this.repository.markPublication(
        scope,
        documentId,
        versionId,
        admission.ingestionId,
      );
      await this.audit(scope, actor, "publication.submitted", documentId, {
        versionId,
        ingestionId: admission.ingestionId,
        approvedCount: approved.length,
      });
      await this.complete(scope, actor, command, key, hash, documentId);
      return this.repository.getDocument(scope, documentId);
    });
  }
  listAgents(actor: ActorContext): Promise<CuratedKnowledgeAgent[]> {
    assertAccess(actor, "read");
    return this.unitOfWork.withActor(actor, (scope) =>
      this.repository.listAgents(scope),
    );
  }
  async setAgentCollections(
    actor: ActorContext,
    agentId: string,
    input: { collectionIds: readonly string[] },
  ): Promise<CuratedKnowledgeAgent> {
    assertAccess(actor, "write");
    if (actor.membershipRole !== "OWNER")
      throw applicationFailure({
        code: "KNOWLEDGE_ASSIGNMENT_FORBIDDEN",
        category: "AUTHORIZATION",
        retryable: false,
        safeMessage:
          "Only a workspace owner can change agent knowledge assignments",
      });
    if (
      input.collectionIds.length > 100 ||
      new Set(input.collectionIds).size !== input.collectionIds.length
    )
      throw invalid("Agent collection assignments are invalid");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await this.repository.setAgentCollections(
        scope,
        agentId,
        input.collectionIds,
      );
      await this.audit(scope, actor, "agent.collections.updated", agentId, {
        collectionIds: input.collectionIds,
      });
      const agent = (await this.repository.listAgents(scope)).find(
        (a) => a.id === agentId,
      );
      if (agent === undefined) throw invalid("Agent was not found");
      return agent;
    });
  }

  async testKnowledge(
    actor: ActorContext,
    collectionId: string,
    input: {
      query: string;
      loanProduct?: string;
      lender?: string;
      language?: string;
    },
  ): Promise<CuratedKnowledgeTestResult> {
    assertAccess(actor, "read");
    const query = boundedText(input.query, "Test question", 512);
    const stopWords = new Set([
      "a",
      "an",
      "the",
      "is",
      "are",
      "for",
      "of",
      "to",
      "in",
      "and",
      "what",
      "which",
      "how",
      "do",
      "does",
      "can",
      "i",
      "my",
      "you",
      "me",
      "about",
    ]);
    const terms = [
      ...new Set(
        query
          .normalize("NFKC")
          .toLowerCase()
          .match(/[\p{L}\p{N}]+/gu) ?? [],
      ),
    ]
      .filter((t) => t.length > 1 && !stopWords.has(t))
      .slice(0, 24);
    const embedded = await this.embeddings.embed({
      purpose: "QUERY",
      text: query,
    });
    if (embedded.kind !== "AVAILABLE")
      throw invalid("Knowledge search embedding is unavailable");
    validateKnowledgeEmbedding(embedded.embedding, "QUERY", query);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await this.repository.requireCollection(scope, collectionId);
      if (terms.length === 0)
        return { kind: "NO_RELIABLE_EVIDENCE", answer: null, matches: [] };
      const result = await sql<{
        document_id: string;
        version_id: string;
        qa_id: string;
        title: string;
        question: string;
        answer: string;
        lexical_score: number;
        semantic_score: number;
        lexical_rank: number | null;
        semantic_rank: number | null;
        evidence: CuratedKnowledgeQa["evidence"];
        metadata: KnowledgeDocumentMetadata;
      }>`
        WITH eligible AS MATERIALIZED (
        SELECT d.document_id, v.version_id, q.qa_id, d.title, q.question, q.answer, q.evidence, v.metadata,
          ts_rank_cd(q.search_vector, to_tsquery('simple', ${terms.join(" | ")})) AS lexical_score,
          1 - (q.evidence_embedding OPERATOR(public.<=>) ${JSON.stringify(embedded.embedding.values)}::public.vector(96)) AS semantic_score
        FROM knowledge.curated_qas q
        JOIN knowledge.curated_versions v ON v.workspace_id = q.workspace_id AND v.document_id = q.document_id AND v.version_id = q.version_id
        JOIN knowledge.curated_documents d ON d.workspace_id = v.workspace_id AND d.document_id = v.document_id
        JOIN knowledge.ingestion_runs run ON run.workspace_id = v.workspace_id AND run.ingestion_run_id = v.ingestion_run_id AND run.status = 'READY'
        JOIN knowledge.sources s ON s.workspace_id = run.workspace_id AND s.source_id = run.source_id AND s.current_document_version_id = run.document_version_id
        JOIN knowledge.knowledge_bases b ON b.workspace_id = d.workspace_id AND b.knowledge_base_id = d.knowledge_base_id AND b.status = 'ACTIVE'
        WHERE q.workspace_id = ${scope.workspaceId}::uuid AND d.knowledge_base_id = ${collectionId}::uuid AND q.status = 'APPROVED' AND s.status = 'ACTIVE'
          AND (s.effective_from IS NULL OR s.effective_from <= clock_timestamp()) AND (s.effective_until IS NULL OR s.effective_until > clock_timestamp())
          AND (${input.loanProduct ?? null}::text IS NULL OR v.metadata->>'loanProduct' = ${input.loanProduct ?? null})
          AND (${input.lender ?? null}::text IS NULL OR v.metadata->>'lender' = ${input.lender ?? null})
          AND (${input.language ?? null}::text IS NULL OR v.metadata->>'language' = ${input.language ?? null})
          AND q.embedding_model_version = ${embedded.embedding.modelVersion}
        ), lexical AS (
          SELECT qa_id, row_number() OVER (ORDER BY lexical_score DESC, qa_id)::integer AS rank FROM eligible WHERE lexical_score > 0 ORDER BY lexical_score DESC, qa_id LIMIT 40
        ), semantic AS (
          SELECT qa_id, row_number() OVER (ORDER BY semantic_score DESC, qa_id)::integer AS rank FROM eligible WHERE semantic_score >= 0.3 ORDER BY semantic_score DESC, qa_id LIMIT 40
        ) SELECT e.*, lexical.rank AS lexical_rank, semantic.rank AS semantic_rank FROM eligible e
          LEFT JOIN lexical ON lexical.qa_id = e.qa_id LEFT JOIN semantic ON semantic.qa_id = e.qa_id
          WHERE lexical.qa_id IS NOT NULL OR semantic.qa_id IS NOT NULL`.execute(
        tenantDatabase(scope),
      );
      const lexical: KnowledgeChannelCandidate[] = [];
      const semantic: KnowledgeChannelCandidate[] = [];
      for (const row of result.rows) {
        const content = `${row.question}\n${row.answer}\n${row.evidence.map((e) => e.quote).join("\n")}`;
        const chunk: KnowledgeChunk = {
          workspaceId: scope.workspaceId,
          chunkId: knowledgeChunkId(row.qa_id),
          knowledgeBaseId: knowledgeBaseId(collectionId),
          sourceId: knowledgeSourceId(row.document_id),
          versionId: knowledgeVersionId(row.version_id),
          sourceTitle: row.title,
          chunkIndex: 0,
          content,
          authority: "APPROVED",
          sensitivity: "INTERNAL",
          claimKey: null,
          claimValue: null,
        };
        if (row.lexical_rank !== null)
          lexical.push({ chunk, score: Number(row.lexical_score) });
        if (row.semantic_rank !== null)
          semantic.push({ chunk, score: Number(row.semantic_score) });
      }
      const ranked = fuseKnowledgeCandidateChannels(
        query,
        lexical,
        semantic,
        80,
      ).filter((candidate) => {
        // Hash vectors are deterministic local evidence, not a language model.
        // Require term support, or a strong vector similarity, before showing an answer.
        const coverage = candidate.matchedTerms.length / terms.length;
        return (
          coverage >= 0.5 ||
          (candidate.semanticScore !== null && candidate.semanticScore >= 0.65)
        );
      });
      const matches = ranked.slice(0, 6).flatMap((candidate) => {
        const r = result.rows.find(
          (row) => row.qa_id === candidate.chunk.chunkId,
        );
        return r === undefined
          ? []
          : [
              {
                documentId: r.document_id,
                versionId: r.version_id,
                qaId: r.qa_id,
                title: r.title,
                question: r.question,
                answer: r.answer,
                score: candidate.score,
                evidence: r.evidence,
                metadata: r.metadata,
              },
            ];
      });
      const best = matches[0];
      if (best === undefined)
        return { kind: "NO_RELIABLE_EVIDENCE", answer: null, matches };
      const normalize = (text: string): string =>
        text.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
      const conflicting = matches.some(
        (m) =>
          normalize(m.answer) !== normalize(best.answer) &&
          (normalize(m.question) === normalize(best.question) ||
            (input.lender === undefined &&
              m.metadata.lender !== best.metadata.lender) ||
            (input.loanProduct === undefined &&
              m.metadata.loanProduct !== best.metadata.loanProduct) ||
            (input.language === undefined &&
              m.metadata.language !== best.metadata.language)),
      );
      return {
        kind: conflicting ? "KNOWLEDGE_CONFLICT" : "FOUND",
        answer: conflicting ? null : best.answer,
        matches,
      };
    });
  }
  private async generate(
    actor: ActorContext,
    documentId: string,
    versionId: string,
    token: string,
    artifact: KnowledgeArtifact,
  ): Promise<void> {
    try {
      const output = await this.generator.generate({
        artifact,
        signal: AbortSignal.timeout(120_000),
      });
      const qas = await Promise.all(
        output.entries.map(async (q) => {
          const evidenceText = q.evidence.map((e) => e.quote).join("\n");
          const embedded = await this.embeddings.embed({
            purpose: "CHUNK",
            text: evidenceText,
          });
          if (embedded.kind !== "AVAILABLE")
            throw invalid("The source evidence embedding is unavailable");
          validateKnowledgeEmbedding(embedded.embedding, "CHUNK", evidenceText);
          return {
            id: this.ids.next(),
            question: q.question,
            answer: q.answer,
            evidence: q.evidence,
            embedding: embedded.embedding,
          };
        }),
      );
      await this.unitOfWork.withActor(actor, async (scope) => {
        const saved = await this.repository.completeGeneration(scope, {
          documentId,
          versionId,
          token,
          normalizedContent: output.processed.normalizedContent,
          chunks: output.processed.chunks.map((c) => ({
            chunkIndex: c.chunkIndex,
            content: c.content,
            locations: c.locations,
          })),
          generation: output.generation,
          qas,
        });
        if (saved)
          await this.audit(scope, actor, "generation.completed", documentId, {
            versionId,
            mode: output.generation.mode,
            qaCount: output.entries.length,
          });
      });
    } catch (error) {
      const code =
        isApplicationFailure(error) &&
        /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.code)
          ? error.code
          : "KNOWLEDGE_QA_GENERATION_FAILED";
      await this.unitOfWork.withActor(actor, async (scope) => {
        await this.repository.failGeneration(
          scope,
          documentId,
          versionId,
          token,
          code,
        );
        await this.audit(scope, actor, "generation.failed", documentId, {
          versionId,
          failureCode: code,
        });
      });
    }
  }
  private async reserve(
    scope: TenantScope,
    actor: ActorContext,
    command: string,
    key: string,
    hash: string,
  ): Promise<string | null> {
    assertAccess(actor, "write");
    if (
      key.trim().length === 0 ||
      key.length > 128 ||
      Array.from(key).some(
        (c) => (c.codePointAt(0) ?? 0) < 32 || c.codePointAt(0) === 127,
      )
    )
      throw invalid("The idempotency key is invalid");
    const now = this.clock.now().getTime();
    const reservation = await this.idempotency.reserve(scope, {
      scope: command,
      idempotencyKey: key,
      requestHash: hash,
      leaseOwner: `request:${actor.requestId}`,
      leaseUntil: new Date(now + 30_000),
      expiresAt: new Date(now + 7 * 86_400_000),
    });
    if (reservation.kind === "ACQUIRED") return null;
    if (
      reservation.kind === "REPLAY" &&
      reservation.record.resultReference !== null
    )
      return reservation.record.resultReference;
    throw conflict(
      reservation.kind === "CONFLICT"
        ? "This idempotency key was already used for another request"
        : "This command is already in progress",
    );
  }
  private async complete(
    scope: TenantScope,
    actor: ActorContext,
    command: string,
    key: string,
    hash: string,
    result: string,
  ): Promise<void> {
    const completed = await this.idempotency.complete(scope, {
      scope: command,
      idempotencyKey: key,
      requestHash: hash,
      leaseOwner: `request:${actor.requestId}`,
      status: "SUCCEEDED",
      resultReference: result,
      responseStatus: 200,
      responseBody: { id: result },
    });
    if (!completed)
      throw conflict(
        "The command lease expired; retry with the same idempotency key",
      );
  }
  private async audit(
    scope: TenantScope,
    actor: ActorContext,
    action: string,
    target: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await sql`INSERT INTO audit.audit_events (workspace_id, actor_type, actor_principal_id, action, target_type, target_id, request_id, correlation_id, after_state, metadata)
      VALUES (${scope.workspaceId}::uuid, ${actor.principalType}, ${actor.principalId}::uuid, ${`knowledge.curation.${action}`}, 'knowledge_curation', ${target}, ${actor.requestId}, ${actor.traceId}, ${JSON.stringify(detail)}::jsonb, '{}'::jsonb)`.execute(
      tenantDatabase(scope),
    );
  }
}

function prepareArtifact(
  content: KnowledgeSubmissionContent,
): KnowledgeArtifact {
  let artifact: KnowledgeArtifact;
  switch (content.sourceType) {
    case "TEXT":
      artifact = {
        sourceType: "TEXT",
        mediaType: "text/plain",
        bytes: new TextEncoder().encode(content.text),
      };
      break;
    case "MARKDOWN":
      artifact = {
        sourceType: "MARKDOWN",
        mediaType: "text/markdown",
        bytes: new TextEncoder().encode(content.markdown),
      };
      break;
    case "MANUAL_FAQ":
      artifact = {
        sourceType: "MANUAL_FAQ",
        mediaType: "application/json",
        bytes: encodeManualFaqArtifact(content.entries),
      };
      break;
    case "PDF": {
      const bytes = Buffer.from(content.artifactBase64, "base64");
      if (bytes.toString("base64") !== content.artifactBase64)
        throw invalid("The PDF must use canonical base64 encoding");
      artifact = { sourceType: "PDF", mediaType: "application/pdf", bytes };
      break;
    }
  }
  validateKnowledgeArtifact(artifact);
  return artifact;
}
function validateMetadata(
  input: KnowledgeDocumentMetadata,
): KnowledgeDocumentMetadata {
  const metadata = {
    loanProduct: boundedText(input.loanProduct, "Loan product", 100, true),
    lender: boundedText(input.lender, "Lender", 200, true),
    language: boundedText(input.language, "Language", 50),
    effectiveFrom: date(input.effectiveFrom),
    effectiveUntil: date(input.effectiveUntil),
  };
  if (
    metadata.effectiveFrom !== null &&
    metadata.effectiveUntil !== null &&
    metadata.effectiveFrom >= metadata.effectiveUntil
  )
    throw invalid("Effective until must follow effective from");
  return metadata;
}
function date(value: string | null): string | null {
  if (value === null) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw invalid("An effective date is invalid");
  return new Date(time).toISOString();
}
function boundedText(
  value: string,
  name: string,
  limit: number,
  empty = false,
): string {
  const result = value.normalize("NFKC").trim();
  if (
    (!empty && result.length === 0) ||
    result.length > limit ||
    result.includes("\u0000")
  )
    throw invalid(`${name} is invalid`);
  return result;
}
function invalid(message: string): Error {
  return applicationFailure({
    code: "KNOWLEDGE_CURATION_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message,
  });
}
function conflict(message: string): Error {
  return applicationFailure({
    code: "KNOWLEDGE_CURATION_CONFLICT",
    category: "CONFLICT",
    retryable: false,
    safeMessage: message,
  });
}
function locationLabel(
  locations: CuratedKnowledgeQa["evidence"][number]["locations"],
): string {
  return locations
    .map((location) => {
      switch (location.kind) {
        case "PDF":
          return `Page ${location.pageNumber}`;
        case "TEXT":
          return `Lines ${location.startLine}–${location.endLine}`;
        case "MARKDOWN":
          return `Lines ${location.startLine}–${location.endLine}${location.headingPath.length > 0 ? ` (${location.headingPath.join(" / ")})` : ""}`;
        case "MANUAL_FAQ":
          return `FAQ entry ${location.entryNumber}`;
      }
    })
    .join("; ");
}

function normalizedClaim(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function assertAccess(actor: ActorContext, action: "read" | "write"): void {
  if (!actor.grantedPermissions.includes(`knowledge:${action}`))
    throw applicationFailure({
      code: "KNOWLEDGE_PERMISSION_DENIED",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: `Knowledge ${action} permission is required`,
    });
}
