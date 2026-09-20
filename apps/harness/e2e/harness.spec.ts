import { expect, test, type Page } from "@playwright/test";

interface MockCapture {
  authorizationHeaders: string[];
  idempotencyKeys: string[];
  submittedMessages: unknown[];
}

async function mockKernel(page: Page, capture: MockCapture) {
  const now = "2026-01-01T00:00:00.000Z";
  const contactId = "00000000-0000-7000-8000-000000000301";
  const conversationId = "00000000-0000-7000-8000-000000000302";
  const runId = "00000000-0000-7000-8000-000000000303";
  const inboundMessageId = "00000000-0000-7000-8000-000000000304";
  const outboundMessageId = "00000000-0000-7000-8000-000000000305";
  let runPolls = 0;
  let submitted = false;
  let outputAdded = false;
  const messages: Record<string, unknown>[] = [];

  function run(status: "MODEL_RUNNING" | "COMPLETED") {
    return {
      agentRunId: runId,
      conversationId,
      inputMessageId: inboundMessageId,
      outputMessageId: status === "COMPLETED" ? outboundMessageId : null,
      status,
      version: status === "COMPLETED" ? 8 : 3,
      modelCalls: status === "COMPLETED" ? 2 : 1,
      toolCalls: status === "COMPLETED" ? 1 : 0,
      totalSteps: status === "COMPLETED" ? 6 : 2,
      failureCode: null,
      statePolicyVersion: 1,
      stateProcessingStatus: status === "COMPLETED" ? "COMPLETED" : "PENDING",
      stateProcessedAt: status === "COMPLETED" ? now : null,
      createdAt: now,
      startedAt: now,
      completedAt: status === "COMPLETED" ? now : null,
    };
  }

  await page.route("**/health/live", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "live",
        service: "durbash-kernel",
        now,
      }),
    }),
  );
  await page.route("**/health/ready", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "ready",
        database: "up",
        migrations: "current",
        runtimeRoleSafe: true,
        now,
      }),
    }),
  );
  await page.route("**/internal/**", (route) => {
    capture.authorizationHeaders.push(
      route.request().headers().authorization ?? "",
    );
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    let status = 200;
    let data: unknown;

    if (path === "/internal/contacts") {
      data = {
        contacts: [
          {
            contactId,
            displayName: "Amit Sharma",
            status: "ACTIVE",
            version: 2,
            fields: [
              {
                key: "budget",
                value: { amount: 6_000_000, currency: "INR" },
                classification: "CONFIRMED",
                confidence: 1,
                version: 1,
              },
            ],
            opportunity: {
              opportunityId: "00000000-0000-7000-8000-000000000306",
              stageCode: "QUALIFIED",
              version: 1,
            },
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
    } else if (path === "/internal/conversations" && method === "GET") {
      data = {
        conversations: [
          {
            conversationId,
            contactId,
            agentId: "00000000-0000-7000-8000-000000000201",
            channel: "LOCAL",
            status: "OPEN",
            owner: "AI",
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
    } else if (path === `/internal/conversations/${conversationId}/messages`) {
      if (method === "POST") {
        submitted = true;
        status = 202;
        capture.idempotencyKeys.push(
          route.request().headers()["idempotency-key"] ?? "",
        );
        const payload = route.request().postDataJSON() as {
          clientMessageId: string;
          text: string;
        };
        capture.submittedMessages.push(payload);
        messages.push({
          messageId: inboundMessageId,
          conversationId,
          direction: "INBOUND",
          authorType: "CONTACT",
          text: payload.text,
          sequence: 1,
          agentRunId: runId,
          createdAt: now,
        });
        data = {
          messageId: inboundMessageId,
          agentRunId: runId,
          status: "CREATED",
          replayed: false,
        };
      } else {
        data = { messages };
      }
    } else if (path === `/internal/agent-runs/${runId}/trace`) {
      const currentRun = run(runPolls > 1 ? "COMPLETED" : "MODEL_RUNNING");
      data = {
        run: currentRun,
        events: [{ eventType: "MODEL_COMPLETED" }],
        contextBuilds: [{ itemCount: 3 }],
        contextItems: [{ sourceType: "CRM", selected: true }],
        modelInvocations: [{ provider: "fake" }],
        toolExecutions: submitted ? [{ toolName: "crm.update_budget" }] : [],
        toolExecutionEvents: submitted
          ? [{ event_type: "ATTEMPT", attempt_number: 1 }]
          : [],
        crmChanges: submitted ? [{ fieldKey: "budget" }] : [],
        crmFieldCandidates: submitted ? [{ fieldKey: "budget" }] : [],
        retrievalRuns: [{ query: "viewing availability" }],
        memoryCandidates: currentRun.status === "COMPLETED" ? [{}] : [],
        stateProcessingRuns:
          currentRun.status === "COMPLETED" ? [{ status: "COMPLETED" }] : [],
      };
    } else if (path === `/internal/agent-runs/${runId}`) {
      runPolls += 1;
      const currentRun = run(runPolls > 1 ? "COMPLETED" : "MODEL_RUNNING");
      if (currentRun.status === "COMPLETED" && !outputAdded) {
        outputAdded = true;
        messages.push({
          messageId: outboundMessageId,
          conversationId,
          direction: "OUTBOUND",
          authorType: "AGENT",
          text: "Budget updated. Sunday viewing slots are available.",
          sequence: 2,
          agentRunId: runId,
          createdAt: now,
        });
      }
      data = currentRun;
    } else {
      data = path.endsWith("/whoami")
        ? {
            requestId: "00000000-0000-7000-8000-000000000901",
            traceId: "00000000-0000-7000-8000-000000000902",
            workspaceId: "00000000-0000-7000-8000-000000000001",
            principalId: "00000000-0000-7000-8000-000000000101",
            principalType: "HUMAN",
            authenticationMethod: "DEV_JWT",
            membershipRole: "OWNER",
            grantedPermissions: ["agent:read", "foundation:read"],
            permissionsVersion: 1,
          }
        : path.endsWith("/agents")
          ? {
              agents: [
                {
                  agentId: "00000000-0000-7000-8000-000000000201",
                  displayName: "Demo Assistant",
                  status: "ACTIVE",
                  currentConfigVersion: 1,
                  version: 1,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }
          : {
              workspaceId: "00000000-0000-7000-8000-000000000001",
              databaseRole: "durbash_app",
              workerEnabled: true,
              outboxDispatcherEnabled: true,
              queuedJobs: 0,
              runningJobs: 0,
              deadLetterJobs: 0,
              pendingOutboxEvents: 0,
              migrationVersion: 13,
            };
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(data),
      status,
    });
  });
}

function emptyCapture(): MockCapture {
  return {
    authorizationHeaders: [],
    idempotencyKeys: [],
    submittedMessages: [],
  };
}

test("shows public health without treating client input as tenant authority", async ({
  page,
}) => {
  const capture = emptyCapture();
  await mockKernel(page, capture);

  await page.goto("/developer");

  await expect(page.getByTestId("live-state")).toHaveText("Available");
  await expect(page.getByTestId("ready-state")).toHaveText("Available");
  await expect(page.getByTestId("whoami-state")).toHaveText("Token required");
  await expect(page.getByLabel(/workspace|tenant/i)).toHaveCount(0);
  expect(capture.authorizationHeaders).toHaveLength(0);
});

test("persists a custom token and sends it only as bearer authorization", async ({
  page,
}) => {
  const capture = emptyCapture();
  await mockKernel(page, capture);

  await page.goto("/developer");
  await page.getByLabel("Custom bearer token").fill("local-development-token");
  await page.getByRole("button", { name: "Save token & refresh" }).click();

  await expect(page.getByTestId("whoami-state")).toHaveText("Available");
  expect(capture.authorizationHeaders).toContain(
    "Bearer local-development-token",
  );

  await page.reload();
  await expect(page.getByLabel("Custom bearer token")).toHaveValue(
    "local-development-token",
  );
  await expect(page.getByTestId("agents-state")).toHaveText("Available");
});

test("runs the Phase 1 message loop to a terminal trace", async ({ page }) => {
  const capture = emptyCapture();
  await mockKernel(page, capture);

  await page.goto("/developer");
  await page.getByLabel("Custom bearer token").fill("phase-one-token");
  await page.getByRole("button", { name: "Save token & refresh" }).click();

  await expect(page.getByTestId("phase1-state")).toHaveText("Available");
  await expect(
    page.getByRole("heading", { exact: true, name: "Amit Sharma" }),
  ).toBeVisible();

  await page
    .getByLabel("Message to the agent")
    .fill("Raise my budget and find a Sunday viewing");
  await page.getByRole("button", { name: "Send message" }).click();

  await expect(page.getByTestId("accepted-run")).toBeVisible();
  await expect(page.getByTestId("run-status")).toContainText("COMPLETED", {
    timeout: 5_000,
  });
  await expect(
    page.getByText("Budget updated. Sunday viewing slots are available."),
  ).toBeVisible();
  await expect(page.getByText("Tools")).toBeVisible();
  await expect(page.getByText("Tool events")).toBeVisible();
  await expect(page.getByText("Attempts")).toBeVisible();
  await expect(page.getByText("Replays")).toBeVisible();
  await expect(page.getByText("CRM candidates")).toBeVisible();
  await expect(page.getByText("Memory candidates")).toBeVisible();
  await expect(page.getByText("State runs")).toBeVisible();
  await expect(page.getByText("State · policy 1")).toBeVisible();

  expect(capture.idempotencyKeys).toHaveLength(1);
  expect(capture.idempotencyKeys[0]).toMatch(/^harness-message-/);
  expect(capture.submittedMessages).toEqual([
    expect.objectContaining({
      text: "Raise my budget and find a Sunday viewing",
    }),
  ]);
});
