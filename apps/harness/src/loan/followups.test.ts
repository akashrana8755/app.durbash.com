import { describe, expect, it } from "vitest";
import {
  planFollowUps,
  validateFollowUp,
  type FollowUpPreviewContext,
} from "./followups";
import type { MessageTemplate, StageFollowUp } from "./types";

const templates: MessageTemplate[] = [
  {
    id: "checklist",
    name: "Document checklist",
    language: "English",
    category: "Utility",
    status: "Approved",
    body: "Here is your document checklist.",
  },
  {
    id: "assistance",
    name: "Document assistance",
    language: "English",
    category: "Utility",
    status: "Approved",
    body: "Would you like help with your documents?",
  },
];

const configuration = (): StageFollowUp => ({
  enabled: true,
  steps: [
    {
      id: "initial",
      templateId: "checklist",
      language: "English",
      delay: 0,
      unit: "hours",
    },
    {
      id: "reminder",
      templateId: "assistance",
      language: "English",
      delay: 24,
      unit: "hours",
    },
    {
      id: "last-reminder",
      templateId: "assistance",
      language: "English",
      delay: 48,
      unit: "hours",
    },
  ],
  sendingWindow: { start: "09:00", end: "18:00", days: [0, 1, 2, 3, 4, 5, 6] },
  afterLast: { action: "task", delay: 24, unit: "hours" },
});

const context = {
  startedAt: "2026-09-14T04:30:00.000Z",
  contactConsent: "Opted in" as const,
};

describe("stage follow-up validation", () => {
  it("accepts approved templates with independent bounded delays", () => {
    expect(validateFollowUp(configuration(), templates)).toEqual([]);
  });

  it("rejects zero subsequent delays, delays above 30 days and a zero final wait", () => {
    const config = configuration();
    config.steps[1]!.delay = 0;
    config.steps[2]!.delay = 31;
    config.steps[2]!.unit = "days";
    config.afterLast.delay = 0;
    expect(validateFollowUp(config, templates)).toHaveLength(3);
  });

  it("rejects missing, draft and mismatched-language templates", () => {
    const config = configuration();
    config.steps[0]!.templateId = "missing";
    config.steps[1]!.language = "Hindi";
    const changed = templates.map((template) =>
      template.id === "checklist"
        ? { ...template, status: "Draft" as const }
        : template,
    );
    expect(validateFollowUp(config, templates)).toHaveLength(2);
    expect(validateFollowUp(configuration(), changed)[0]).toContain(
      "approved WhatsApp template",
    );
  });

  it("allows disabling a sequence with unavailable templates but blocks enabling it again", () => {
    const config = configuration();
    config.enabled = false;
    config.steps[0]!.templateId = "missing";
    config.steps[1]!.language = "Hindi";
    const changed = templates.map((template) => ({
      ...template,
      status: "Draft" as const,
    }));
    expect(validateFollowUp(config, changed)).toEqual([]);
    expect(validateFollowUp(config, [])).toEqual([]);
    config.enabled = true;
    expect(validateFollowUp(config, changed)).toHaveLength(3);
    expect(validateFollowUp(config, templates)).toHaveLength(2);
    config.enabled = false;
    config.steps[1]!.delay = 0;
    expect(validateFollowUp(config, changed)).toHaveLength(1);
  });

  it("rejects overnight hours, no weekdays and more than five messages", () => {
    const config = configuration();
    config.sendingWindow = { start: "20:00", end: "08:00", days: [] };
    config.steps = Array.from({ length: 6 }, (_, index) => ({
      ...config.steps[0]!,
      id: `step-${index}`,
      delay: 1,
    }));
    expect(validateFollowUp(config, templates)).toHaveLength(3);
  });

  it("requires messages only when enabled and rejects duplicate IDs or invalid numbers", () => {
    const config = configuration();
    config.steps = [];
    expect(validateFollowUp(config, templates)).toHaveLength(1);
    config.enabled = false;
    expect(validateFollowUp(config, templates)).toEqual([]);
    config.steps = configuration().steps;
    config.steps[1]!.id = config.steps[0]!.id;
    config.steps[2]!.delay = NaN;
    config.sendingWindow.days = [7];
    expect(validateFollowUp(config, templates)).toHaveLength(3);
  });
});

describe("local follow-up schedule preview", () => {
  it("waits from each previous successful or projected message, then creates an advisor task", () => {
    const result = planFollowUps(configuration(), templates, context);
    expect(result.status).toBe("planned");
    expect(result.items.map(({ kind, at }) => ({ kind, at }))).toEqual([
      { kind: "message", at: "2026-09-14T04:30:00.000Z" },
      { kind: "message", at: "2026-09-15T04:30:00.000Z" },
      { kind: "message", at: "2026-09-17T04:30:00.000Z" },
      { kind: "task", at: "2026-09-18T04:30:00.000Z" },
    ]);
  });

  it("anchors the next delay to the actual send rather than its original due time", () => {
    const result = planFollowUps(configuration(), templates, {
      ...context,
      sentAtByStep: {
        initial: "2026-09-14T07:30:00.000Z",
        reminder: "2026-09-16T06:30:00.000Z",
      },
    });
    expect(result.items[0]!.status).toBe("sent");
    expect(result.items[1]!.status).toBe("sent");
    expect(result.items[2]!.at).toBe("2026-09-18T06:30:00.000Z");
    expect(result.items[3]!.at).toBe("2026-09-19T06:30:00.000Z");
  });

  it("moves an evening entry past the weekend to Monday's IST sending window", () => {
    const config = configuration();
    config.sendingWindow.days = [1, 2, 3, 4, 5];
    const result = planFollowUps(config, templates, {
      ...context,
      startedAt: "2026-09-18T12:30:00.000Z",
    });
    expect(result.items[0]!.at).toBe("2026-09-21T03:30:00.000Z");
    expect(result.items[1]!.at).toBe("2026-09-22T03:30:00.000Z");
  });

  it("handles an IST date ahead of UTC when applying weekdays", () => {
    const config = configuration();
    config.sendingWindow = { start: "00:00", end: "02:00", days: [1] };
    config.steps = [config.steps[0]!];
    const result = planFollowUps(config, templates, {
      ...context,
      startedAt: "2026-09-13T19:00:00.000Z",
    });
    expect(result.items[0]!.at).toBe("2026-09-13T19:00:00.000Z");
  });

  it("enforces a shared rolling 24-hour contact cap across other campaigns", () => {
    const config = configuration();
    config.steps[1]!.delay = 1;
    config.steps[2]!.delay = 1;
    const result = planFollowUps(config, templates, {
      ...context,
      otherOutboundAt: ["2026-09-14T03:30:00.000Z", "2026-09-14T04:00:00.000Z"],
    });
    expect(result.items.slice(0, 3).map((item) => item.at)).toEqual([
      "2026-09-15T03:30:00.000Z",
      "2026-09-15T04:30:00.000Z",
      "2026-09-16T03:30:00.000Z",
    ]);
    expect(result.items[0]!.note).toContain("contact message limit");
  });

  it("reapplies sending hours after the contact cap pushes a send outside the window", () => {
    const result = planFollowUps(configuration(), templates, {
      ...context,
      otherOutboundAt: ["2026-09-13T14:00:00.000Z", "2026-09-13T15:00:00.000Z"],
    });
    expect(result.items[0]!.at).toBe("2026-09-15T03:30:00.000Z");
  });

  it("pauses on a customer reply and retains successful sends without another planned reminder", () => {
    const result = planFollowUps(configuration(), templates, {
      ...context,
      sentAtByStep: { initial: context.startedAt },
      lastInboundAt: "2026-09-14T05:00:00.000Z",
    });
    expect(result.status).toBe("paused");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.status).toBe("sent");
  });

  it("does not treat replies before stage entry as responses to this sequence", () => {
    const result = planFollowUps(configuration(), templates, {
      ...context,
      lastInboundAt: "2026-09-13T05:00:00.000Z",
    });
    expect(result.status).toBe("planned");
  });

  it.each([
    { applicationClosed: true },
    { stageChanged: true },
    { actionCompleted: true },
    { contactConsent: "Opted out" as const },
  ])("cancels pending sends and final tasks when %j", (change) => {
    const result = planFollowUps(configuration(), templates, {
      ...context,
      ...change,
    });
    expect(result.status).toBe("cancelled");
    expect(result.items).toEqual([]);
  });

  it("prioritizes closure over stage configuration and retains only recorded successful sends", () => {
    const result = planFollowUps({ ...configuration(), enabled: false }, [], {
      ...context,
      applicationClosed: true,
      stageChanged: true,
      contactConsent: "Unknown",
      humanTakeover: true,
      sentAtByStep: { initial: context.startedAt },
    });
    expect(result.status).toBe("cancelled");
    expect(result.reason).toContain("application is closed");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ id: "initial", status: "sent" });
  });

  it("pauses for human takeover, blocks missing opt-in and respects the disabled switch", () => {
    expect(
      planFollowUps(configuration(), templates, {
        ...context,
        humanTakeover: true,
      }).status,
    ).toBe("paused");
    expect(
      planFollowUps(configuration(), templates, {
        ...context,
        contactConsent: "Unknown",
      }).status,
    ).toBe("blocked");
    expect(
      planFollowUps(configuration(), templates, {
        startedAt: context.startedAt,
      }).status,
    ).toBe("blocked");
    expect(
      planFollowUps({ ...configuration(), enabled: false }, templates, context)
        .status,
    ).toBe("disabled");
  });

  it("blocks a sequence when an approved template is withdrawn", () => {
    const result = planFollowUps(configuration(), [], context);
    expect(result.status).toBe("blocked");
    expect(result.reason).toContain("approved WhatsApp template");
    expect(result.items).toEqual([]);
  });

  it("supports ending the sequence after the final unanswered wait", () => {
    const config = configuration();
    config.afterLast = { action: "stop", delay: 2, unit: "days" };
    const result = planFollowUps(config, templates, context);
    expect(result.items.at(-1)).toMatchObject({
      kind: "stop",
      at: "2026-09-19T04:30:00.000Z",
    });
  });

  it("blocks invalid timestamps and inconsistent successful-send records", () => {
    const variants: Partial<FollowUpPreviewContext>[] = [
      { startedAt: "invalid" },
      { lastInboundAt: "invalid" },
      { otherOutboundAt: ["invalid"] },
      { sentAtByStep: { initial: "invalid" } },
      { sentAtByStep: { reminder: context.startedAt } },
      { sentAtByStep: { initial: "2026-09-13T04:30:00.000Z" } },
    ];
    for (const change of variants) {
      expect(
        planFollowUps(configuration(), templates, { ...context, ...change })
          .status,
      ).toBe("blocked");
    }
  });

  it("does not mutate config or contact history and remains deterministic", () => {
    const config = configuration();
    const input = { ...context, otherOutboundAt: ["2026-09-13T04:30:00.000Z"] };
    const before = JSON.stringify({ config, input });
    const first = planFollowUps(config, templates, input);
    expect(planFollowUps(config, templates, input)).toEqual(first);
    expect(JSON.stringify({ config, input })).toBe(before);
  });
});
