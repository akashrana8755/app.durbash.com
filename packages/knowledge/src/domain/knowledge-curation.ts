import type {
  KnowledgeArtifact,
  KnowledgeSourceLocation,
} from "./knowledge-ingestion.js";

export interface KnowledgeCollection {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly documentCount: number;
  readonly createdAt: string;
}
export interface KnowledgeDocumentMetadata {
  readonly loanProduct: string;
  readonly lender: string;
  readonly language: string;
  readonly effectiveFrom: string | null;
  readonly effectiveUntil: string | null;
}
export interface CuratedQaEvidence {
  readonly chunkIndex: number;
  readonly quote: string;
  readonly locations: readonly KnowledgeSourceLocation[];
}
export interface CuratedKnowledgeQa {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
  readonly status: "DRAFT" | "APPROVED" | "REJECTED";
  readonly evidence: readonly CuratedQaEvidence[];
  readonly revision: number;
  readonly reviewedAt: string | null;
}
export interface CuratedKnowledgeVersion {
  readonly id: string;
  readonly number: number;
  readonly status:
    | "PROCESSING"
    | "REVIEW"
    | "FAILED"
    | "PUBLISHING"
    | "PUBLISHED"
    | "SUPERSEDED";
  readonly sourceType: KnowledgeArtifact["sourceType"];
  readonly fileName: string | null;
  readonly artifactHash: string;
  readonly metadata: KnowledgeDocumentMetadata;
  readonly generation: {
    readonly mode: "EXTRACTIVE" | "AI" | "MANUAL";
    readonly provider: string;
    readonly model: string | null;
    readonly promptVersion: string;
  } | null;
  readonly failureCode: string | null;
  readonly ingestionId: string | null;
  readonly publicationStatus:
    "QUEUED" | "PROCESSING" | "READY" | "FAILED" | null;
  readonly qaCount: number;
  readonly approvedCount: number;
  readonly qas: readonly CuratedKnowledgeQa[];
  readonly chunks: readonly {
    readonly chunkIndex: number;
    readonly content: string;
    readonly locations: readonly KnowledgeSourceLocation[];
  }[];
  readonly createdAt: string;
}
export interface CuratedKnowledgeDocument {
  readonly id: string;
  readonly collectionId: string;
  readonly title: string;
  readonly currentVersionId: string;
  readonly publishedVersionId: string | null;
  readonly versions: readonly CuratedKnowledgeVersion[];
  readonly createdAt: string;
}
export interface CuratedKnowledgeAgent {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly collectionIds: readonly string[];
}
export interface CuratedKnowledgeTestResult {
  readonly kind: "FOUND" | "NO_RELIABLE_EVIDENCE" | "KNOWLEDGE_CONFLICT";
  readonly answer: string | null;
  readonly matches: readonly {
    readonly documentId: string;
    readonly versionId: string;
    readonly qaId: string;
    readonly title: string;
    readonly question: string;
    readonly answer: string;
    readonly score: number;
    readonly evidence: readonly CuratedQaEvidence[];
    readonly metadata: KnowledgeDocumentMetadata;
  }[];
}
