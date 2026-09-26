import type {
  CuratedAgentCollections,
  CuratedKnowledgeQaUpdate,
  CuratedKnowledgeTest,
  CuratedKnowledgeUpload,
  KnowledgeCollectionInput,
} from "@durbash/contracts";
import type {
  CuratedKnowledgeAgent,
  CuratedKnowledgeDocument,
  CuratedKnowledgeTestResult,
  KnowledgeCollection,
} from "@durbash/knowledge";
import type { ActorContext } from "@durbash/shared";

/** Tenant identity is always derived from authentication, never request data. */
export interface KnowledgeCurationHttpService {
  listCollections(actor: ActorContext): Promise<readonly KnowledgeCollection[]>;
  createCollection(
    actor: ActorContext,
    key: string,
    input: KnowledgeCollectionInput,
  ): Promise<KnowledgeCollection>;
  listDocuments(
    actor: ActorContext,
    collectionId: string,
  ): Promise<readonly CuratedKnowledgeDocument[]>;
  submitDocument(
    actor: ActorContext,
    key: string,
    input: CuratedKnowledgeUpload & { collectionId: string },
    documentId?: string,
  ): Promise<CuratedKnowledgeDocument>;
  getDocument(
    actor: ActorContext,
    documentId: string,
  ): Promise<CuratedKnowledgeDocument>;
  updateQa(
    actor: ActorContext,
    documentId: string,
    versionId: string,
    qaId: string,
    input: CuratedKnowledgeQaUpdate,
  ): Promise<CuratedKnowledgeDocument>;
  publish(
    actor: ActorContext,
    key: string,
    documentId: string,
    versionId: string,
  ): Promise<CuratedKnowledgeDocument>;
  retryGeneration(
    actor: ActorContext,
    documentId: string,
    versionId: string,
  ): Promise<CuratedKnowledgeDocument>;
  listAgents(actor: ActorContext): Promise<readonly CuratedKnowledgeAgent[]>;
  setAgentCollections(
    actor: ActorContext,
    agentId: string,
    input: CuratedAgentCollections,
  ): Promise<CuratedKnowledgeAgent>;
  testKnowledge(
    actor: ActorContext,
    collectionId: string,
    input: CuratedKnowledgeTest,
  ): Promise<CuratedKnowledgeTestResult>;
}
