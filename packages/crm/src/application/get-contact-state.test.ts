import {
  contactId,
  createTenantScope,
  principalId,
  workspaceId,
  type TenantScope,
} from "@durbash/shared";
import { describe, expect, it, vi } from "vitest";

import type { ContactState } from "../domain/crm.js";
import { GetContactState } from "./get-contact-state.js";
import type { CrmRepository } from "./ports/crm-repository.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000002");
const NOW = new Date("2026-08-31T12:00:00.000Z");

function scope(): TenantScope {
  return createTenantScope({
    workspaceId: WORKSPACE_ID,
    principalId: principalId("018f3d5e-7b8a-7000-8000-000000000012"),
  });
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

function repository() {
  const getContactState = vi.fn(async () => state());
  const value: CrmRepository = {
    listContacts: async () => [],
    getContactState,
    persistContactFieldUpdates: async () => ({
      kind: "APPLIED",
      state: state(),
    }),
  };
  return { value, getContactState };
}

describe("GetContactState", () => {
  it("preserves the full-field read when no selection is supplied", async () => {
    const fake = repository();

    await new GetContactState(fake.value).execute(scope(), CONTACT_ID);

    expect(fake.getContactState).toHaveBeenCalledWith(
      expect.anything(),
      CONTACT_ID,
      undefined,
    );
  });

  it("passes an exact, deduplicated field allowlist to the repository", async () => {
    const fake = repository();

    await new GetContactState(fake.value).execute(scope(), CONTACT_ID, {
      fieldKeys: ["budget_max", "preferred_location", "budget_max"],
    });

    expect(fake.getContactState).toHaveBeenCalledWith(
      expect.anything(),
      CONTACT_ID,
      { fieldKeys: ["budget_max", "preferred_location"] },
    );
  });

  it("preserves an explicit empty allowlist", async () => {
    const fake = repository();

    await new GetContactState(fake.value).execute(scope(), CONTACT_ID, {
      fieldKeys: [],
    });

    expect(fake.getContactState).toHaveBeenCalledWith(
      expect.anything(),
      CONTACT_ID,
      { fieldKeys: [] },
    );
  });

  it("passes an explicit opportunity exclusion to the repository", async () => {
    const fake = repository();

    await new GetContactState(fake.value).execute(scope(), CONTACT_ID, {
      fieldKeys: ["budget_max"],
      includeOpportunity: false,
    });

    expect(fake.getContactState).toHaveBeenCalledWith(
      expect.anything(),
      CONTACT_ID,
      { fieldKeys: ["budget_max"], includeOpportunity: false },
    );
  });

  it("rejects unsupported runtime field keys before repository access", async () => {
    const fake = repository();

    await expect(
      new GetContactState(fake.value).execute(scope(), CONTACT_ID, {
        fieldKeys: ["private_notes"],
      } as never),
    ).rejects.toMatchObject({ code: "CRM_INVALID_FIELD_SELECTION" });
    expect(fake.getContactState).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean opportunity selection before repository access", async () => {
    const fake = repository();

    await expect(
      new GetContactState(fake.value).execute(scope(), CONTACT_ID, {
        fieldKeys: [],
        includeOpportunity: "yes",
      } as never),
    ).rejects.toMatchObject({
      code: "CRM_INVALID_OPPORTUNITY_SELECTION",
    });
    expect(fake.getContactState).not.toHaveBeenCalled();
  });
});
