import {
  agentRunId,
  applicationFailure,
  contactId,
  createTenantScope,
  messageId,
  principalId,
  workspaceId,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import type {
  CrmFieldCandidate,
  StoredCrmFieldCandidate,
} from "../domain/crm-extraction.js";
import type { ContactState } from "../domain/crm.js";
import { ApplyCrmExtractionCandidates } from "./apply-crm-extraction-candidates.js";
import type {
  CrmFieldCandidateRepository,
  DecideCrmFieldCandidateInput,
} from "./ports/crm-field-candidate-repository.js";
import type {
  CrmRepository,
  PersistContactFieldUpdates,
} from "./ports/crm-repository.js";

const NOW = new Date("2026-09-01T12:00:00.000Z");
const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const RUN_ID = agentRunId("018f3d5e-7b8a-7000-8000-000000000003");
const MESSAGE_ID = messageId("018f3d5e-7b8a-7000-8000-000000000004");

function candidate(value = "WHATSAPP"): CrmFieldCandidate {
  return {
    candidateId: "018f3d5e-7b8a-7000-8000-000000000005",
    contactId: CONTACT_ID,
    sourceAgentRunId: RUN_ID,
    sourceMessageId: MESSAGE_ID,
    fieldKey: "preferred_channel",
    proposedValue: { type: "ENUM", value },
    classification: "OBSERVED",
    confidence: 1,
    evidenceType: "MESSAGE",
    evidenceId: MESSAGE_ID,
    extractorVersion: "deterministic-crm-extractor-v1",
  };
}

function state(): ContactState {
  return {
    contact: {
      workspaceId: WORKSPACE_ID,
      contactId: CONTACT_ID,
      displayName: "Amit",
      status: "ACTIVE",
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
    fields: {},
    opportunity: null,
  };
}

class FakeRepository implements CrmRepository, CrmFieldCandidateRepository {
  current = state();
  persisted: PersistContactFieldUpdates[] = [];
  stored: StoredCrmFieldCandidate | null = null;
  persistFailure: Error | null = null;

  listContacts = async () => [this.current.contact];
  getContactState = async () => this.current;

  persistContactFieldUpdates = async (
    _scope: unknown,
    command: PersistContactFieldUpdates,
  ) => {
    if (this.persistFailure !== null) throw this.persistFailure;
    this.persisted.push(command);
    this.current = command.nextState;
    return { kind: "APPLIED" as const, state: this.current };
  };

  createFieldCandidate = async (
    _scope: unknown,
    value: CrmFieldCandidate,
    createdAt: Date,
  ) => {
    if (this.stored !== null) {
      return { kind: "REPLAYED" as const, candidate: this.stored };
    }
    this.stored = {
      ...value,
      status: "CANDIDATE",
      decisionReason: null,
      appliedChangeId: null,
      createdAt,
      decidedAt: null,
    };
    return { kind: "CREATED" as const, candidate: this.stored };
  };

  decideFieldCandidate = async (
    _scope: unknown,
    input: DecideCrmFieldCandidateInput,
  ) => {
    if (this.stored === null) throw new Error("candidate missing");
    this.stored = {
      ...this.stored,
      status: input.status,
      decisionReason: input.reason,
      appliedChangeId:
        input.status === "APPLIED"
          ? "018f3d5e-7b8a-7000-8000-000000000006"
          : null,
      decidedAt: input.decidedAt,
    };
    return this.stored;
  };
}

const scope = createTenantScope({
  workspaceId: WORKSPACE_ID,
  principalId: principalId("018f3d5e-7b8a-7000-8000-000000000007"),
});

describe("ApplyCrmExtractionCandidates", () => {
  it("applies an explicit candidate through the validated CRM command", async () => {
    const repository = new FakeRepository();
    const decisions = await new ApplyCrmExtractionCandidates(
      repository,
      () => NOW,
    ).execute(scope, [candidate()]);

    expect(decisions).toEqual([
      expect.objectContaining({
        fieldKey: "preferred_channel",
        outcome: "APPLIED",
        reason: "EXPLICIT_EVIDENCE_APPLIED",
      }),
    ]);
    expect(repository.persisted).toHaveLength(1);
    expect(repository.current.fields.preferred_channel?.value).toEqual({
      type: "ENUM",
      value: "WHATSAPP",
    });
  });

  it("records a policy rejection instead of mutating invalid extracted state", async () => {
    const repository = new FakeRepository();
    const decisions = await new ApplyCrmExtractionCandidates(
      repository,
      () => NOW,
    ).execute(scope, [candidate("PIGEON")]);

    expect(decisions[0]).toMatchObject({
      outcome: "REJECTED",
      reason: "CRM_INVALID_FIELD_VALUE",
    });
    expect(repository.persisted).toHaveLength(0);
  });

  it("replays a terminal decision without applying the update twice", async () => {
    const repository = new FakeRepository();
    const service = new ApplyCrmExtractionCandidates(repository, () => NOW);
    await service.execute(scope, [candidate()]);
    const replayed = await service.execute(scope, [candidate()]);

    expect(replayed[0]).toMatchObject({
      outcome: "REPLAYED",
      reason: "EXPLICIT_EVIDENCE_APPLIED",
    });
    expect(repository.persisted).toHaveLength(1);
  });

  it("reports changed input under a replay identity as a conflict", async () => {
    const repository = new FakeRepository();
    const service = new ApplyCrmExtractionCandidates(repository, () => NOW);
    await service.execute(scope, [candidate()]);

    const replayed = await service.execute(scope, [candidate("EMAIL")]);

    expect(replayed[0]).toMatchObject({
      outcome: "CONFLICT",
      reason: "CRM_CANDIDATE_REPLAY_MISMATCH",
    });
    expect(repository.persisted).toHaveLength(1);
  });

  it("records stale message evidence as a conflict", async () => {
    const repository = new FakeRepository();
    repository.persistFailure = applicationFailure({
      code: "CRM_STALE_EVIDENCE",
      category: "CONFLICT",
      retryable: false,
      safeMessage: "Newer evidence already controls this field",
    });

    const decisions = await new ApplyCrmExtractionCandidates(
      repository,
      () => NOW,
    ).execute(scope, [candidate()]);

    expect(decisions[0]).toMatchObject({
      outcome: "CONFLICT",
      reason: "CRM_STALE_EVIDENCE",
    });
  });

  it("does not convert unknown repository failures into policy rejections", async () => {
    const repository = new FakeRepository();
    repository.persistFailure = new Error("database unavailable");

    await expect(
      new ApplyCrmExtractionCandidates(repository, () => NOW).execute(scope, [
        candidate(),
      ]),
    ).rejects.toThrow("database unavailable");
  });
});
