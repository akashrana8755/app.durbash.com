import { sql, type RawBuilder } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  DeterministicKnowledgeEmbeddingProvider,
  validateKnowledgeEmbedding,
  type CuratedQaEvidence,
} from "@durbash/knowledge";
import {
  sha256,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import type {
  LoanContextKnowledgeProvider,
  LoanContextKnowledgeResult,
  LoanContextSnapshot,
  LoanKnowledgeEvidence,
} from "../loan-context/types.js";

const POLICY = "loan-campaign-knowledge-v1";
const STOP_WORDS = new Set([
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
  "please",
  "it",
  "we",
  "on",
  "or",
]);

export interface LoanKnowledgeCandidate {
  readonly document_id: string;
  readonly version_id: string;
  readonly qa_id: string;
  readonly title: string;
  readonly question: string;
  readonly answer: string;
  readonly evidence: readonly CuratedQaEvidence[];
  readonly lexical_rank: number | null;
  readonly semantic_rank: number | null;
  readonly semantic_score: number;
}

/** Uses the existing local curated-Q&A index; no customer text leaves the process. */
export class PostgresLoanContextKnowledgeProvider implements LoanContextKnowledgeProvider {
  private readonly embeddings = new DeterministicKnowledgeEmbeddingProvider();

  constructor(private readonly unitOfWork: TenantUnitOfWork) {}

  async search(
    actor: ActorContext,
    snapshot: LoanContextSnapshot,
  ): Promise<LoanContextKnowledgeResult> {
    if (!hasAccess(actor, snapshot)) return denied();
    const question = boundedQuestion(
      snapshot.input.text,
      snapshot.campaign.product,
    );
    const terms = loanKnowledgeTerms(question.input);
    try {
      const embedded =
        terms.length === 0
          ? null
          : await this.embeddings.embed({
              purpose: "QUERY",
              text: question.query,
            });
      if (embedded !== null && embedded.kind !== "AVAILABLE") {
        return unavailable();
      }
      if (embedded !== null) {
        validateKnowledgeEmbedding(embedded.embedding, "QUERY", question.query);
      }
      return await this.unitOfWork.withActor(actor, async (scope) => {
        const sources = authorizedSources(scope, snapshot);
        // The fingerprint and ranked candidates are read in a single PostgreSQL
        // statement, so they describe exactly the same source snapshot.
        const query =
          embedded === null
            ? sql<{ sources: unknown; candidates: LoanKnowledgeCandidate[] }>`
              WITH sources AS MATERIALIZED (${sources})
              SELECT ${sourceAggregate()} AS sources, '[]'::jsonb AS candidates`
            : sql<{ sources: unknown; candidates: LoanKnowledgeCandidate[] }>`
              WITH sources AS MATERIALIZED (${sources}),
              eligible_versions AS MATERIALIZED (
                SELECT DISTINCT document_id, version_id, title
                FROM sources WHERE eligible
              ), eligible AS MATERIALIZED (
                SELECT e.document_id, e.version_id, e.title, q.qa_id, q.question,
                  q.answer, q.evidence,
                  ts_rank_cd(q.search_vector, to_tsquery('simple', ${terms.join(" | ")})) AS lexical_score,
                  1 - (q.evidence_embedding OPERATOR(public.<=>) ${JSON.stringify(embedded.embedding.values)}::public.vector(96)) AS semantic_score
                FROM eligible_versions e
                JOIN knowledge.curated_qas q ON q.workspace_id = ${scope.workspaceId}::uuid
                  AND q.document_id = e.document_id AND q.version_id = e.version_id
                WHERE q.status = 'APPROVED'
                  AND q.embedding_model_version = ${embedded.embedding.modelVersion}
              ), lexical AS (
                SELECT qa_id, row_number() OVER (ORDER BY lexical_score DESC, qa_id)::integer AS rank
                FROM eligible WHERE lexical_score > 0
                ORDER BY lexical_score DESC, qa_id LIMIT 40
              ), semantic AS (
                SELECT qa_id, row_number() OVER (ORDER BY semantic_score DESC, qa_id)::integer AS rank
                FROM eligible WHERE semantic_score >= 0.3
                ORDER BY semantic_score DESC, qa_id LIMIT 40
              ), candidates AS (
                SELECT e.*, lexical.rank AS lexical_rank, semantic.rank AS semantic_rank
                FROM eligible e LEFT JOIN lexical USING (qa_id) LEFT JOIN semantic USING (qa_id)
                WHERE lexical.qa_id IS NOT NULL OR semantic.qa_id IS NOT NULL
              )
              SELECT ${sourceAggregate()} AS sources,
                coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.qa_id) FROM candidates c), '[]'::jsonb) AS candidates`;
        const result = await query.execute(tenantDatabase(scope));
        const row = result.rows[0];
        if (row === undefined) return unavailable();
        const selected = selectLoanKnowledgeCandidates(terms, row.candidates);
        return {
          ...selected,
          sourceFingerprint: fingerprint(snapshot, row.sources),
          ...(selected.status === "EMPTY"
            ? { reasonCode: "NO_AUTHORIZED_RELEVANT_EVIDENCE" }
            : {}),
          ...(selected.status === "CONFLICT"
            ? { reasonCode: "CONFLICTING_APPROVED_ANSWERS" }
            : {}),
        };
      });
    } catch {
      // Queries, customer messages and document content are never surfaced in errors.
      return unavailable();
    }
  }

  /** Recheck immediately before accepting a build; this does not rerun ranking. */
  async fingerprint(
    actor: ActorContext,
    snapshot: LoanContextSnapshot,
  ): Promise<string> {
    if (!hasAccess(actor, snapshot)) return denied().sourceFingerprint;
    try {
      return await this.unitOfWork.withActor(actor, (scope) =>
        this.fingerprintInScope(actor, snapshot, scope),
      );
    } catch {
      return unavailable().sourceFingerprint;
    }
  }

  /** Reuses the caller's transaction while its workspace/activation locks are held. */
  async fingerprintInScope(
    actor: ActorContext,
    snapshot: LoanContextSnapshot,
    scope: TenantScope,
  ): Promise<string> {
    if (
      !hasAccess(actor, snapshot) ||
      scope.workspaceId !== actor.workspaceId ||
      scope.principalId !== actor.principalId
    )
      return denied().sourceFingerprint;
    try {
      const fence = await sql<{ allowed: boolean }>`
        SELECT loan.lock_context_knowledge(${snapshot.identity.campaignId},${snapshot.identity.agentId}) AS allowed`.execute(
        tenantDatabase(scope),
      );
      if (fence.rows[0]?.allowed !== true) return denied().sourceFingerprint;
      const result = await sql<{ sources: unknown }>`
        WITH sources AS MATERIALIZED (${authorizedSources(scope, snapshot)})
        SELECT ${sourceAggregate()} AS sources`.execute(tenantDatabase(scope));
      return result.rows[0] === undefined
        ? unavailable().sourceFingerprint
        : fingerprint(snapshot, result.rows[0].sources);
    } catch {
      return unavailable().sourceFingerprint;
    }
  }
}

function authorizedSources(
  scope: TenantScope,
  snapshot: LoanContextSnapshot,
): RawBuilder<unknown> {
  const lender = assignedLender(snapshot.lead.lender);
  return sql`
    SELECT DISTINCT cd.document_id AS loan_document_id, d.document_id, d.knowledge_base_id,
      d.title, v.version_id, s.current_document_version_id, s.corpus_generation::text,
      s.status AS source_status, s.authority, s.sensitivity, s.audience,
      s.effective_from, s.effective_until, b.status AS collection_status,
      run.status AS publication_status, published.lifecycle_status, v.metadata,
      ${loanKnowledgeSourceEligibility(snapshot.campaign.product, lender)} AS eligible
    FROM loan.campaigns campaign
    JOIN loan.campaign_documents cd ON cd.workspace_id = campaign.workspace_id AND cd.campaign_id = campaign.id
    JOIN loan.documents ld ON ld.workspace_id = cd.workspace_id AND ld.id = cd.document_id
      AND ld.payload->>'purpose' = 'Agent reference'
      AND ld.payload->>'product' IN (${snapshot.campaign.product}, 'All products')
    JOIN loan.context_document_links link ON link.workspace_id = cd.workspace_id AND link.loan_document_id = cd.document_id
    JOIN knowledge.curated_documents d ON d.workspace_id = link.workspace_id AND d.document_id = link.knowledge_document_id
    JOIN loan.context_agent_collections access ON access.workspace_id = d.workspace_id
      AND access.agent_id = campaign.agent_id AND access.collection_id = d.knowledge_base_id
    JOIN knowledge.knowledge_bases b ON b.workspace_id = d.workspace_id AND b.knowledge_base_id = d.knowledge_base_id
    LEFT JOIN knowledge.sources s ON s.workspace_id = d.workspace_id AND s.source_id = d.document_id
      AND s.knowledge_base_id = d.knowledge_base_id
    LEFT JOIN knowledge.document_versions published ON published.workspace_id = s.workspace_id
      AND published.source_id = s.source_id AND published.document_version_id = s.current_document_version_id
    LEFT JOIN knowledge.ingestion_runs run ON run.workspace_id = s.workspace_id AND run.source_id = s.source_id
      AND run.document_version_id = s.current_document_version_id
    LEFT JOIN knowledge.curated_versions v ON v.workspace_id = d.workspace_id AND v.document_id = d.document_id
      AND v.ingestion_run_id = run.ingestion_run_id
    WHERE campaign.workspace_id = ${scope.workspaceId}::uuid AND campaign.id = ${snapshot.identity.campaignId}
      AND campaign.agent_id = ${snapshot.identity.agentId} AND campaign.product = ${snapshot.campaign.product}
      AND cd.document_id = ANY(${[...snapshot.campaign.documentIds]}::text[])`;
}

/** Shared publication/governance gates for retrieval and configuration status.
 * Campaign configuration has no selected lead, so lender checks remain specific
 * to the eventual retrieval request. Aliases match authorizedSources above. */
export function loanKnowledgeSourceEligibility(
  product: string,
  lender: string | null = null,
): RawBuilder<boolean> {
  return sql<boolean>`coalesce(
    b.status = 'ACTIVE' AND s.status = 'ACTIVE' AND s.authority = 'APPROVED'
    AND s.sensitivity IN ('PUBLIC','INTERNAL')
    AND s.audience @> ARRAY['ASSIGNED_KNOWLEDGE_BASE']::text[]
    AND run.status = 'READY' AND published.lifecycle_status = 'READY'
    AND (s.effective_from IS NULL OR s.effective_from <= statement_timestamp())
    AND (s.effective_until IS NULL OR s.effective_until > statement_timestamp())
    AND lower(btrim(coalesce(v.metadata->>'loanProduct',''))) IN ('','all products','general',lower(${product}))
    AND (${lender}::text IS NULL OR lower(btrim(coalesce(v.metadata->>'lender',''))) IN ('','all lenders',lower(${lender}::text))),false)`;
}

function sourceAggregate(): RawBuilder<unknown> {
  return sql`coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.loan_document_id, s.document_id, s.version_id) FROM sources s), '[]'::jsonb)`;
}

function fingerprint(snapshot: LoanContextSnapshot, sources: unknown): string {
  return sha256({
    policy: POLICY,
    workspaceId: snapshot.identity.workspaceId,
    campaignId: snapshot.identity.campaignId,
    agentId: snapshot.identity.agentId,
    product: snapshot.campaign.product,
    lender: assignedLender(snapshot.lead.lender),
    sources,
  });
}

function hasAccess(
  actor: ActorContext,
  snapshot: LoanContextSnapshot,
): boolean {
  return (
    actor.grantedPermissions.includes("loan:read") &&
    actor.grantedPermissions.includes("knowledge:read") &&
    actor.workspaceId === snapshot.identity.workspaceId &&
    snapshot.campaign.id === snapshot.identity.campaignId &&
    snapshot.agent.id === snapshot.identity.agentId &&
    snapshot.campaign.agentId === snapshot.identity.agentId
  );
}

function denied(): LoanContextKnowledgeResult {
  return {
    status: "DENIED",
    matches: [],
    sourceFingerprint: sha256({ policy: POLICY, status: "DENIED" }),
    reasonCode: "KNOWLEDGE_ACCESS_DENIED",
  };
}

function unavailable(): LoanContextKnowledgeResult {
  return {
    status: "UNAVAILABLE",
    matches: [],
    sourceFingerprint: sha256({ policy: POLICY, status: "UNAVAILABLE" }),
    reasonCode: "KNOWLEDGE_UNAVAILABLE",
  };
}

function assignedLender(value: string): string | null {
  const normalized = value.normalize("NFKC").trim();
  return ["", "not assigned", "lender not assigned"].includes(
    normalized.toLowerCase(),
  )
    ? null
    : normalized;
}

function boundedQuestion(
  input: string,
  product: string,
): { input: string; query: string } {
  const prefix = input
    .normalize("NFKC")
    .replaceAll("\u0000", "")
    .trim()
    .slice(0, 510 - product.length);
  return { input: prefix, query: `${prefix}\n${product}` };
}

/** Marks belong to their letter: e.g. ब्याज must not become ब, य, ज. */
export function loanKnowledgeTerms(input: string): readonly string[] {
  return contentTerms(input).slice(0, 24);
}

function contentTerms(input: string): readonly string[] {
  return [
    ...new Set(
      input
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [],
    ),
  ].filter((term) => !STOP_WORDS.has(term));
}

export function selectLoanKnowledgeCandidates(
  terms: readonly string[],
  candidates: readonly LoanKnowledgeCandidate[],
): Pick<LoanContextKnowledgeResult, "status" | "matches"> {
  if (terms.length === 0) return { status: "EMPTY", matches: [] };
  const ranked = candidates
    .flatMap((candidate) => {
      const tokens = new Set(
        contentTerms(
          `${candidate.question} ${candidate.answer} ${candidate.evidence.map((e) => e.quote).join(" ")}`,
        ),
      );
      const coverage =
        terms.filter((term) => tokens.has(term)).length / terms.length;
      const semantic = Number(candidate.semantic_score);
      if (coverage < 0.5 && semantic < 0.65) return [];
      const rrf =
        (candidate.lexical_rank === null
          ? 0
          : 1 / (60 + candidate.lexical_rank)) +
        (candidate.semantic_rank === null
          ? 0
          : 1 / (60 + candidate.semantic_rank));
      const score = Math.min(
        1,
        (rrf / (2 / 61)) * 0.8 + Math.max(coverage, semantic) * 0.18 + 0.02,
      );
      const evidence: LoanKnowledgeEvidence = {
        documentId: candidate.document_id,
        versionId: candidate.version_id,
        qaId: candidate.qa_id,
        title: candidate.title,
        question: candidate.question,
        answer: candidate.answer,
        evidence: candidate.evidence.slice(0, 3),
        score,
      };
      return [evidence];
    })
    .sort((a, b) => b.score - a.score || a.qaId.localeCompare(b.qaId));
  const answers = new Map<string, string>();
  let conflict = false;
  // Check every relevant candidate before the final top-six output limit.
  for (const candidate of ranked) {
    const question = normalizedClaim(candidate.question);
    const answer = normalizedClaim(candidate.answer);
    const previous = answers.get(question);
    if (previous !== undefined && previous !== answer) conflict = true;
    answers.set(question, answer);
  }
  return {
    status: conflict ? "CONFLICT" : ranked.length === 0 ? "EMPTY" : "FOUND",
    matches: ranked.slice(0, 6),
  };
}

function normalizedClaim(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}
