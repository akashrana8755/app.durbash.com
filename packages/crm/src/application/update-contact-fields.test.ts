import {
  contactId,
  createTenantScope,
  principalId,
  workspaceId,
  type TenantScope,
} from "@durbash/shared";
import { expect, it } from "vitest";

import type { ContactState } from "../domain/crm.js";
import { UpdateContactFields } from "./update-contact-fields.js";
import type {
  CrmRepository,
  PersistContactFieldUpdates,
} from "./ports/crm-repository.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const NOW = new Date("2026-08-31T12:00:00.000Z");

function scope(): TenantScope {
  return createTenantScope({
    workspaceId: WORKSPACE_ID,
    principalId: principalId("018f3d5e-7b8a-7000-8000-000000000012"),
  });
}

function contactState(): ContactState {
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

it("persists the validated state with its idempotency key", async () => {
  const persisted: PersistContactFieldUpdates[] = [];
  const repository: CrmRepository = {
    listContacts: async () => [contactState().contact],
    getContactState: async () => contactState(),
    persistContactFieldUpdates: async (_scope, command) => {
      persisted.push(command);
      return { kind: "APPLIED", state: command.nextState };
    },
  };
  const service = new UpdateContactFields(repository, () => NOW);

  const result = await service.execute(scope(), {
    contactId: CONTACT_ID,
    expectedContactVersion: 1,
    idempotencyKey: "run-1:tool-1",
    updates: [
      {
        key: "preferred_location",
        value: { type: "TEXT", value: " Whitefield " },
        classification: "OBSERVED",
        confidence: 1,
        evidence: {
          type: "MESSAGE",
          id: "message:1",
          agentRunId: null,
          toolExecutionId: null,
        },
      },
    ],
  });

  expect(result.outcome).toBe("APPLIED");
  expect(persisted).toHaveLength(1);
  expect(persisted[0]?.idempotencyKey).toBe("run-1:tool-1");
  expect(result.state.fields.preferred_location?.value).toEqual({
    type: "TEXT",
    value: "Whitefield",
  });
});
