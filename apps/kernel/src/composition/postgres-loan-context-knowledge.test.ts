import { describe, expect, it, vi } from "vitest";

import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";

import type { LoanContextSnapshot } from "../loan-context/types.js";
import {
  PostgresLoanContextKnowledgeProvider,
  loanKnowledgeTerms,
  selectLoanKnowledgeCandidates,
  type LoanKnowledgeCandidate,
} from "./postgres-loan-context-knowledge.js";

const actor: ActorContext = {
  requestId: requestId("c1000000-0000-7000-8000-000000000001"),
  traceId: traceId("c1000000-0000-7000-8000-000000000002"),
  workspaceId: workspaceId("c1000000-0000-7000-8000-000000000003"),
  principalId: principalId("c1000000-0000-7000-8000-000000000004"),
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: ["loan:read", "knowledge:read"],
  permissionsVersion: 2,
};

// Only authorization and query preparation are exercised here; database joins
// are covered by the PostgreSQL Context Engine integration suite.
const snapshot = {
  identity: {
    workspaceId: actor.workspaceId,
    campaignId: "campaign-a",
    agentId: "agent-a",
  },
  campaign: { id: "campaign-a", agentId: "agent-a", product: "Home loan" },
  agent: { id: "agent-a" },
  input: { text: "My private customer question about processing fees" },
} as unknown as LoanContextSnapshot;

function candidate(
  overrides: Partial<LoanKnowledgeCandidate> = {},
): LoanKnowledgeCandidate {
  return {
    document_id: "doc-a",
    version_id: "version-a",
    qa_id: "qa-a",
    title: "Home loan fees",
    question: "What is the processing fee?",
    answer: "The processing fee is 1%.",
    evidence: [
      {
        chunkIndex: 4,
        quote: "The processing fee is 1%.",
        locations: [{ kind: "TEXT", startLine: 2, endLine: 2 }],
      },
    ],
    lexical_rank: 1,
    semantic_rank: 1,
    semantic_score: 0.8,
    ...overrides,
  };
}

describe("campaign-scoped loan context knowledge", () => {
  it.each([
    { permissions: [] },
    { permissions: ["loan:read"] },
    { permissions: ["knowledge:read"] },
  ])(
    "does not access the database without both permissions: $permissions",
    async ({ permissions }) => {
      const withActor = vi.fn();
      const provider = new PostgresLoanContextKnowledgeProvider({
        withActor,
      } as unknown as TenantUnitOfWork);
      const result = await provider.search(
        { ...actor, grantedPermissions: permissions },
        snapshot,
      );
      expect(result).toMatchObject({
        status: "DENIED",
        matches: [],
        reasonCode: "KNOWLEDGE_ACCESS_DENIED",
      });
      expect(withActor).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(snapshot.input.text);
    },
  );

  it("rejects a different tenant or inconsistent campaign agent before retrieval", async () => {
    const withActor = vi.fn();
    const provider = new PostgresLoanContextKnowledgeProvider({
      withActor,
    } as unknown as TenantUnitOfWork);
    expect(
      (
        await provider.search(
          {
            ...actor,
            workspaceId: workspaceId("c1000000-0000-7000-8000-000000000099"),
          },
          snapshot,
        )
      ).status,
    ).toBe("DENIED");
    expect(
      (
        await provider.search(actor, {
          ...snapshot,
          campaign: { ...snapshot.campaign, agentId: "other-agent" },
        })
      ).status,
    ).toBe("DENIED");
    expect(withActor).not.toHaveBeenCalled();
  });

  it("returns a safe unavailable result when the database fails", async () => {
    const withActor = vi
      .fn()
      .mockRejectedValue(
        new Error(`database error containing ${snapshot.input.text}`),
      );
    const provider = new PostgresLoanContextKnowledgeProvider({
      withActor,
    } as unknown as TenantUnitOfWork);
    const result = await provider.search(actor, snapshot);
    expect(result).toMatchObject({
      status: "UNAVAILABLE",
      matches: [],
      reasonCode: "KNOWLEDGE_UNAVAILABLE",
    });
    expect(JSON.stringify(result)).not.toContain(snapshot.input.text);
    expect(await provider.fingerprint(actor, snapshot)).toBe(
      result.sourceFingerprint,
    );
  });

  it("preserves Hindi combining marks and bounds unique query terms", () => {
    expect(loanKnowledgeTerms("ब्याज दर क्या है? ब्याज")).toEqual([
      "ब्याज",
      "दर",
      "क्या",
      "है",
    ]);
    expect(
      loanKnowledgeTerms(
        Array.from({ length: 40 }, (_, i) => `term${i}`).join(" "),
      ),
    ).toHaveLength(24);
  });

  it("returns approved source references and original quotes without fabrication", () => {
    const source = candidate();
    const result = selectLoanKnowledgeCandidates(
      ["processing", "fee"],
      [source],
    );
    expect(result.status).toBe("FOUND");
    expect(result.matches[0]).toMatchObject({
      documentId: source.document_id,
      versionId: source.version_id,
      qaId: source.qa_id,
      answer: source.answer,
      evidence: source.evidence,
    });
  });

  it("ignores weak hash-vector matches without lexical support", () => {
    expect(
      selectLoanKnowledgeCandidates(
        ["repayment"],
        [candidate({ semantic_score: 0.35 })],
      ),
    ).toEqual({ status: "EMPTY", matches: [] });
  });

  it("retains matching terms appearing late in long evidence", () => {
    const source = candidate({
      semantic_score: 0.1,
      answer: `${Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ")} repayment`,
    });
    expect(selectLoanKnowledgeCandidates(["repayment"], [source]).status).toBe(
      "FOUND",
    );
  });

  it("matches Hindi words without dropping vowel marks", () => {
    expect(
      selectLoanKnowledgeCandidates(
        ["ब्याज"],
        [candidate({ question: "ब्याज दर क्या है?", semantic_score: 0.1 })],
      ).status,
    ).toBe("FOUND");
  });

  it("detects conflicts outside the final six and preserves a bounded result", () => {
    const candidates = Array.from({ length: 7 }, (_, i) =>
      candidate({
        qa_id: `qa-${i}`,
        lexical_rank: i + 1,
        semantic_rank: i + 1,
      }),
    );
    candidates.push(
      candidate({
        qa_id: "qa-conflict",
        lexical_rank: 20,
        semantic_rank: null,
        semantic_score: 0.4,
        answer: "The processing fee is 2%.",
      }),
    );
    const result = selectLoanKnowledgeCandidates(
      ["processing", "fee"],
      candidates,
    );
    expect(result.status).toBe("CONFLICT");
    expect(result.matches).toHaveLength(6);
  });
});
