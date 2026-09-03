import {
  agentId,
  agentRunId,
  knowledgeBaseId,
  knowledgeChunkId,
  knowledgeSourceId,
  knowledgeVersionId,
  retrievalRunId,
  workspaceId,
  type KnowledgeChunkId,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  assertKnowledgeDocumentContentMutable,
  assertKnowledgeSourceTransition,
  chunkKnowledgeDocument,
  fuseKnowledgeCandidateChannels,
  scoreKnowledgeChunks,
  selectKnowledgeEvidence,
  tokenizeKnowledgeQuery,
} from "./knowledge-rules.js";
import type { KnowledgeChunk, SearchKnowledgeRequest } from "./knowledge.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const BASE_ID = knowledgeBaseId("018f3d5e-7b8a-7000-8000-000000000002");
const SOURCE_ID = knowledgeSourceId("018f3d5e-7b8a-7000-8000-000000000003");
const VERSION_ID = knowledgeVersionId("018f3d5e-7b8a-7000-8000-000000000004");

function chunk(
  id: KnowledgeChunkId,
  content: string,
  overrides: Partial<KnowledgeChunk> = {},
): KnowledgeChunk {
  return {
    workspaceId: WORKSPACE_ID,
    chunkId: id,
    knowledgeBaseId: BASE_ID,
    sourceId: SOURCE_ID,
    versionId: VERSION_ID,
    sourceTitle: "Viewing policy",
    chunkIndex: 0,
    content,
    authority: "APPROVED",
    sensitivity: "INTERNAL",
    claimKey: null,
    claimValue: null,
    ...overrides,
  };
}

function request(): SearchKnowledgeRequest {
  return {
    retrievalRunId: retrievalRunId("018f3d5e-7b8a-7000-8000-000000000005"),
    agentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000007"),
    agentId: agentId("018f3d5e-7b8a-7000-8000-000000000006"),
    knowledgeBaseId: BASE_ID,
    retrievalPolicyVersion: 1,
    query: "Sunday viewing policy",
    limit: 3,
    minimumScore: 0.5,
  };
}

describe("knowledge rules", () => {
  it("tokenizes a query deterministically without stop words", () => {
    expect(
      tokenizeKnowledgeQuery("Can we see the property on Sunday?"),
    ).toEqual(["see", "property", "sunday"]);
  });

  it("ranks approved phrase matches and emits grounded evidence", () => {
    const policy = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000010"),
      "Sunday viewing policy permits appointments after availability is checked.",
      { sensitivity: "RESTRICTED" },
    );
    const irrelevant = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000011"),
      "Office parking is available on weekdays.",
      { chunkIndex: 1 },
    );
    const candidates = scoreKnowledgeChunks(
      [irrelevant, policy],
      request().query,
    );
    const result = selectKnowledgeEvidence(request(), candidates);
    expect(result.kind).toBe("FOUND");
    if (result.kind === "FOUND") {
      expect(result.evidence.map((item) => item.chunkId)).toEqual([
        policy.chunkId,
      ]);
      expect(result.evidence[0]?.sensitivity).toBe("RESTRICTED");
    }
  });

  it("deduplicates lexical and semantic lanes with deterministic RRF ranks", () => {
    const lexicalOnly = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000012"),
      "Sunday viewing policy details.",
    );
    const both = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000013"),
      "Appointments require an availability check.",
      { chunkIndex: 1 },
    );
    const semanticOnly = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000014"),
      "Schedule a property tour after confirmation.",
      { chunkIndex: 2 },
    );
    const candidates = fuseKnowledgeCandidateChannels(
      request().query,
      [
        { chunk: lexicalOnly, score: 0.9 },
        { chunk: both, score: 0.8 },
      ],
      [
        { chunk: both, score: 0.95 },
        { chunk: semanticOnly, score: 0.7 },
      ],
      10,
    );

    expect(candidates.map((candidate) => candidate.chunk.chunkId)).toEqual([
      both.chunkId,
      lexicalOnly.chunkId,
      semanticOnly.chunkId,
    ]);
    expect(candidates[0]).toMatchObject({
      lexicalRank: 2,
      lexicalScore: 0.8,
      semanticRank: 1,
      semanticScore: 0.95,
    });
    expect(candidates[0]?.fusionScore).toBeCloseTo(1 / 62 + 1 / 61, 11);
    expect(candidates[1]).toMatchObject({
      lexicalRank: 1,
      semanticRank: null,
      semanticScore: null,
      matchedTerms: ["sunday", "viewing", "policy"],
    });
    expect(candidates[2]).toMatchObject({
      lexicalRank: null,
      semanticRank: 2,
      semanticScore: 0.7,
    });
  });

  it("uses stable chunk identity as the final channel tie-break", () => {
    const first = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000015"),
      "Sunday policy",
      { chunkIndex: 0 },
    );
    const second = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000016"),
      "Sunday policy",
      { chunkIndex: 0 },
    );
    expect(
      fuseKnowledgeCandidateChannels(
        request().query,
        [
          { chunk: second, score: 1 },
          { chunk: first, score: 1 },
        ],
        [],
        10,
      ).map((candidate) => candidate.chunk.chunkId),
    ).toEqual([first.chunkId, second.chunkId]);
  });

  it("never deduplicates equal chunk ids across workspace boundaries", () => {
    const sharedId = knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000018");
    const first = chunk(sharedId, "Sunday policy");
    const second = chunk(sharedId, "Sunday policy", {
      workspaceId: workspaceId("018f3d5e-7b8a-7000-8000-000000000099"),
    });
    const candidates = fuseKnowledgeCandidateChannels(
      request().query,
      [
        { chunk: second, score: 1 },
        { chunk: first, score: 1 },
      ],
      [],
      10,
    );
    expect(candidates).toHaveLength(2);
    expect(candidates.map((candidate) => candidate.chunk.workspaceId)).toEqual([
      first.workspaceId,
      second.workspaceId,
    ]);
  });

  it("rejects invalid channel scores and candidate bounds", () => {
    const candidate = chunk(
      knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000017"),
      "Sunday policy",
    );
    expect(() =>
      fuseKnowledgeCandidateChannels(
        request().query,
        [{ chunk: candidate, score: Number.NaN }],
        [],
        10,
      ),
    ).toThrowError(/candidate score/i);
    expect(() =>
      fuseKnowledgeCandidateChannels(request().query, [], [], 0),
    ).toThrowError(/candidate limits/i);
  });

  it("rejects conflicting data for one workspace-qualified chunk identity", () => {
    const id = knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000019");
    expect(() =>
      fuseKnowledgeCandidateChannels(
        request().query,
        [
          { chunk: chunk(id, "First content"), score: 0.5 },
          { chunk: chunk(id, "Different content"), score: 0.9 },
        ],
        [],
        10,
      ),
    ).toThrowError(/disagree about chunk identity/i);
  });

  it("reports conflicting approved claims instead of choosing one", () => {
    const candidates = scoreKnowledgeChunks(
      [
        chunk(
          knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000020"),
          "Sunday viewing policy allows Sunday viewings.",
          { claimKey: "sunday-viewings", claimValue: "allowed" },
        ),
        chunk(
          knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000021"),
          "Sunday viewing policy prohibits Sunday viewings.",
          {
            chunkIndex: 1,
            claimKey: "sunday-viewings",
            claimValue: "prohibited",
          },
        ),
      ],
      request().query,
    );
    const result = selectKnowledgeEvidence(request(), candidates);
    expect(result).toMatchObject({
      kind: "KNOWLEDGE_CONFLICT",
      conflictKeys: ["sunday viewings"],
      evidence: [
        { claimKey: "sunday-viewings", claimValue: "allowed" },
        { claimKey: "sunday-viewings", claimValue: "prohibited" },
      ],
    });
  });

  it("detects a reliable conflict before the result limit is applied", () => {
    const conflictRequest = { ...request(), limit: 1 };
    const candidates = scoreKnowledgeChunks(
      [
        chunk(
          knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000022"),
          "Sunday viewing policy allows appointments.",
          { claimKey: "sunday-viewings", claimValue: "allowed" },
        ),
        chunk(
          knowledgeChunkId("018f3d5e-7b8a-7000-8000-000000000023"),
          "Sunday viewing policy prohibits appointments.",
          {
            chunkIndex: 1,
            claimKey: "sunday-viewings",
            claimValue: "prohibited",
          },
        ),
      ],
      conflictRequest.query,
    );
    const result = selectKnowledgeEvidence(conflictRequest, candidates);
    expect(result.kind).toBe("KNOWLEDGE_CONFLICT");
    if (result.kind === "KNOWLEDGE_CONFLICT") {
      expect(result.conflictKeys).toEqual(["sunday viewings"]);
      expect(result.evidence).toHaveLength(1);
    }
  });

  it("returns an explicit no-evidence result", () => {
    expect(selectKnowledgeEvidence(request(), [])).toEqual({
      kind: "NO_RELIABLE_EVIDENCE",
      retrievalRunId: request().retrievalRunId,
    });
  });

  it("chunks paragraphs deterministically within the bound", () => {
    const document = [
      "Sunday viewings are permitted after checking availability.",
      "Never promise a slot before the authoritative availability service confirms it.",
      "Customers may choose one of the offered slots.",
    ].join("\n\n");
    const chunks = chunkKnowledgeDocument(document, 200);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.chunkIndex).toBe(0);
    expect(chunks[0]?.content).toContain("authoritative availability");
  });

  it("keeps processed Knowledge versions immutable", () => {
    expect(() =>
      assertKnowledgeSourceTransition("PROCESSING", "READY"),
    ).not.toThrow();
    expect(() =>
      assertKnowledgeSourceTransition("READY", "ARCHIVED"),
    ).not.toThrow();
    expect(() =>
      assertKnowledgeSourceTransition("READY", "PROCESSING"),
    ).toThrowError(/not allowed/i);
    expect(() =>
      assertKnowledgeSourceTransition("FAILED", "PROCESSING"),
    ).toThrowError(/not allowed/i);
    expect(() =>
      assertKnowledgeDocumentContentMutable("PROCESSING"),
    ).not.toThrow();
    expect(() => assertKnowledgeDocumentContentMutable("READY")).toThrowError(
      /immutable/i,
    );
  });
});
