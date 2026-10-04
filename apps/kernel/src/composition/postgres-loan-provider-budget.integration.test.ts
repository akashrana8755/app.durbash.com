import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  isApplicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanProviderBudget } from "./postgres-loan-provider-budget.js";

const config = loadTestConfig();
const principal = principalId(randomUUID());
const tenants: string[] = [];
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
const databases: PostgresConnection[] = [];
const units: PostgresTenantUnitOfWork[] = [];
const allowance = { windowMs: 60000, requests: 7, tokens: 10000 };

async function expectRetryDelay(
  attempt: Promise<void>,
  minimum: number,
  maximum: number,
): Promise<void> {
  try {
    await attempt;
  } catch (error) {
    expect(error).toMatchObject({ code: "LOAN_PROVIDER_THROTTLED" });
    if (!isApplicationFailure(error)) throw error;
    const delay = error.details?.["retryAfterMs"];
    expect(delay).toBeGreaterThanOrEqual(minimum);
    expect(delay).toBeLessThanOrEqual(maximum);
    return;
  }
  expect.fail("An exhausted provider budget must be throttled");
}

async function fixture() {
  const workspace = workspaceId(randomUUID());
  tenants.push(workspace);
  await admin.query(
    `INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1,$2,'Provider budget test')`,
    [workspace, `budget-${workspace}`],
  );
  await admin.query(
    `INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role) VALUES($1,$2,'OWNER')`,
    [workspace, principal],
  );
  const actor: ActorContext = {
    workspaceId: workspace,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "DEV_JWT",
    membershipRole: "OWNER",
    permissionsVersion: 1,
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
    grantedPermissions: ["loan:read", "loan:write"],
  };
  return {
    actor,
    budgets: units.map(
      (unit) => new PostgresLoanProviderBudget(unit, async () => actor),
    ),
  };
}
async function counters(workspace: string, key: string) {
  return (
    await admin.query<{
      request_count: string;
      token_count: string;
      blocked_until: Date | null;
    }>(
      `SELECT request_count::text,token_count::text,blocked_until FROM loan.messaging_provider_budgets WHERE workspace_id=$1 AND budget_key=$2`,
      [workspace, key],
    )
  ).rows[0];
}

describe("shared PostgreSQL provider budgets", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      `INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','budget-test',$1::text,'Budget test')`,
      [principal],
    );
    // Independent pools emulate workers in separate processes; no local mutex is shared.
    for (let index = 0; index < 2; index++) {
      const database = new PostgresConnection({
        url: config.database.url,
        poolMin: 0,
        poolMax: 4,
        applicationName: `budget-test-${index}`,
        statementTimeoutMs: 5000,
        lockTimeoutMs: 5000,
      });
      databases.push(database);
      await database.assertRuntimeRole("durbash_app");
      units.push(new PostgresTenantUnitOfWork(database));
    }
  });
  afterAll(async () => {
    await Promise.all(databases.map((database) => database.destroy()));
    if (tenants.length)
      await admin.query(
        "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
        [tenants],
      );
    await admin.query("DELETE FROM iam.principals WHERE principal_id=$1", [
      principal,
    ]);
    await admin.end();
  });

  it("atomically enforces a shared request allowance under concurrent reservations", async () => {
    const { actor, budgets } = await fixture();
    const results = await Promise.allSettled(
      Array.from({ length: 24 }, (_, index) =>
        budgets[index % 2]!.reserve(
          "openai",
          { requests: 1, tokens: 100 },
          allowance,
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(7);
    for (const result of results)
      if (result.status === "rejected")
        expect(result.reason).toMatchObject({
          code: "LOAN_PROVIDER_THROTTLED",
          retryable: true,
          providerAttempted: false,
        });
    expect(await counters(actor.workspaceId, "openai")).toMatchObject({
      request_count: "7",
      token_count: "700",
    });
  });

  it("enforces token reservations independently and does not charge rejected attempts", async () => {
    const { actor, budgets } = await fixture();
    const results = await Promise.allSettled(
      Array.from({ length: 16 }, (_, index) =>
        budgets[index % 2]!.reserve(
          "openai",
          { requests: 1, tokens: 100 },
          { ...allowance, requests: 100, tokens: 450 },
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(4);
    expect(await counters(actor.workspaceId, "openai")).toMatchObject({
      request_count: "4",
      token_count: "400",
    });
  });

  it("shares Retry-After before any reservation and never shortens a concurrent backoff", async () => {
    const { actor, budgets } = await fixture();
    await budgets[0]!.block("openai", 60000);
    const first = (await counters(actor.workspaceId, "openai"))!.blocked_until!;
    await budgets[1]!.block("openai", 1000);
    expect(
      (await counters(actor.workspaceId, "openai"))!.blocked_until!.getTime(),
    ).toBeGreaterThanOrEqual(first.getTime());
    await expect(
      budgets[1]!.reserve("openai", { requests: 1 }, allowance),
    ).rejects.toMatchObject({ code: "LOAN_PROVIDER_THROTTLED" });
    expect(await counters(actor.workspaceId, "openai")).toMatchObject({
      request_count: "0",
      token_count: "0",
    });
    await admin.query(
      `UPDATE loan.messaging_provider_budgets SET blocked_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1`,
      [actor.workspaceId],
    );
    await expect(
      budgets[1]!.reserve("openai", { requests: 1 }, allowance),
    ).resolves.toBeUndefined();
  });

  it("resets an expired window atomically while retaining any active backoff", async () => {
    const { actor, budgets } = await fixture();
    await budgets[0]!.reserve(
      "openai",
      { requests: 7, tokens: 1000 },
      allowance,
    );
    await admin.query(
      `UPDATE loan.messaging_provider_budgets SET window_started_at=clock_timestamp()-interval '61 seconds' WHERE workspace_id=$1`,
      [actor.workspaceId],
    );
    await budgets[0]!.block("openai", 60000);
    await expect(
      budgets[1]!.reserve("openai", { requests: 1, tokens: 75 }, allowance),
    ).rejects.toMatchObject({ code: "LOAN_PROVIDER_THROTTLED" });
    await admin.query(
      `UPDATE loan.messaging_provider_budgets SET blocked_until=NULL WHERE workspace_id=$1`,
      [actor.workspaceId],
    );
    await budgets[1]!.reserve("openai", { requests: 1, tokens: 75 }, allowance);
    expect(await counters(actor.workspaceId, "openai")).toMatchObject({
      request_count: "1",
      token_count: "75",
    });
  });

  it("isolates account keys and workspaces without allocating another tenant's budget", async () => {
    const first = await fixture(),
      second = await fixture();
    await first.budgets[0]!.reserve("openai", { requests: 7 }, allowance);
    await expect(
      first.budgets[1]!.reserve("openai", { requests: 1 }, allowance),
    ).rejects.toMatchObject({ code: "LOAN_PROVIDER_THROTTLED" });
    await expect(
      first.budgets[1]!.reserve(
        "send:other-account",
        { requests: 1 },
        allowance,
      ),
    ).resolves.toBeUndefined();
    await expect(
      second.budgets[1]!.reserve("openai", { requests: 1 }, allowance),
    ).resolves.toBeUndefined();
    expect(await counters(first.actor.workspaceId, "openai")).toMatchObject({
      request_count: "7",
    });
    expect(await counters(second.actor.workspaceId, "openai")).toMatchObject({
      request_count: "1",
    });
  });

  it("rejects oversize requests permanently without consuming provider allowance", async () => {
    const { actor, budgets } = await fixture();
    await expect(
      budgets[0]!.reserve("openai", { requests: 1, tokens: 10001 }, allowance),
    ).rejects.toMatchObject({
      code: "LOAN_PROVIDER_REQUEST_TOO_LARGE",
      retryable: false,
    });
    expect(await counters(actor.workspaceId, "openai")).toBeUndefined();
  });

  it("reports remaining quota time separately for one-second sends and minute model calls", async () => {
    const { actor, budgets } = await fixture();
    const sendAllowance = { windowMs: 1000, requests: 1 };
    await budgets[0]!.reserve("send:test", { requests: 1 }, sendAllowance);
    await expectRetryDelay(
      budgets[1]!.reserve("send:test", { requests: 1 }, sendAllowance),
      1,
      1000,
    );
    await budgets[0]!.reserve("openai", { requests: 7 }, allowance);
    await admin.query(
      `UPDATE loan.messaging_provider_budgets SET window_started_at=clock_timestamp()-interval '30 seconds' WHERE workspace_id=$1 AND budget_key='openai'`,
      [actor.workspaceId],
    );
    await expectRetryDelay(
      budgets[1]!.reserve("openai", { requests: 1 }, allowance),
      25000,
      30000,
    );
  });

  it("waits for the longer active block or exhausted window and ignores an unused window", async () => {
    const { actor, budgets } = await fixture();
    await budgets[0]!.block("unused", 5000);
    await expectRetryDelay(
      budgets[1]!.reserve("unused", { requests: 1 }, allowance),
      1000,
      5000,
    );
    await budgets[0]!.reserve("full", { requests: 7 }, allowance);
    await budgets[0]!.block("full", 5000);
    await expectRetryDelay(
      budgets[1]!.reserve("full", { requests: 1 }, allowance),
      55000,
      60000,
    );
    await admin.query(
      `UPDATE loan.messaging_provider_budgets SET blocked_until=clock_timestamp()+interval '120 seconds' WHERE workspace_id=$1 AND budget_key='full'`,
      [actor.workspaceId],
    );
    await expectRetryDelay(
      budgets[1]!.reserve("full", { requests: 1 }, allowance),
      115000,
      120000,
    );
  });

  it("rejects nonfinite budgets and invalid key lengths before a database operation", async () => {
    const { budgets } = await fixture();
    for (const invalid of [
      { ...allowance, windowMs: NaN },
      { ...allowance, tokens: -1 },
      { ...allowance, requests: 1.5 },
    ])
      await expect(
        budgets[0]!.reserve("openai", { requests: 1 }, invalid),
      ).rejects.toThrow("Invalid provider reservation");
    await expect(
      budgets[0]!.reserve("x".repeat(129), { requests: 1 }, allowance),
    ).rejects.toThrow("Invalid provider budget key");
    await expect(budgets[0]!.block("", 1000)).rejects.toThrow(
      "Invalid provider budget key",
    );
    await expect(budgets[0]!.block("openai", NaN)).rejects.toThrow(
      "Invalid provider backoff",
    );
  });
});
