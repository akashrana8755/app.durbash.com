import {
  Type,
  type Static,
  type TProperties,
  type TObject,
} from "@sinclair/typebox";

import { IsoTimestampSchema } from "./common.js";

export const LOAN_WORKSPACE_MAX_BYTES = 4 * 1024 * 1024;
export const LOAN_AGENT_DOCUMENT_MAX_BYTES = 256 * 1024;
const closed = { additionalProperties: false } as const;
const text = (maxLength = 500) => Type.String({ maxLength });
const nonblank = (maxLength = 500) =>
  Type.String({ minLength: 1, maxLength, pattern: "\\S" });
const id = nonblank(128);
const money = Type.Number({ minimum: 0, maximum: 1e15 });
const whole = Type.Integer({ minimum: 0, maximum: 1_000_000 });
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const LoanProductSchema = Type.Union([
  Type.Literal("Home loan"),
  Type.Literal("Personal loan"),
  Type.Literal("Business loan"),
  Type.Literal("Vehicle loan"),
  Type.Literal("Education loan"),
  Type.Literal("Loan against property"),
]);
export const LoanApplicationStageSchema = Type.Union([
  Type.Literal("New enquiry"),
  Type.Literal("Interested"),
  Type.Literal("Documents pending"),
  Type.Literal("Application submitted"),
  Type.Literal("Under review"),
  Type.Literal("Approved"),
  Type.Literal("Disbursed"),
  Type.Literal("Closed"),
]);
const outcome = Type.Union([
  Type.Literal("Disbursed"),
  Type.Literal("Declined"),
  Type.Literal("Withdrawn"),
  Type.Literal("Not interested"),
]);
const contact = Type.Object(
  {
    id,
    name: nonblank(),
    phone: nonblank(64),
    city: text(),
    language: text(100),
    group: text(),
    consent: Type.Union([
      Type.Literal("Opted in"),
      Type.Literal("Opted out"),
      Type.Literal("Unknown"),
    ]),
    owner: text(),
    email: Type.Optional(text(320)),
    state: Type.Optional(text()),
    occupation: Type.Optional(text()),
    employer: Type.Optional(text()),
  },
  closed,
);
const applicationDetails = Type.Object(
  {
    purpose: Type.Optional(text(2000)),
    tenureMonths: Type.Optional(whole),
    monthlyIncome: Type.Optional(money),
    existingEmi: Type.Optional(money),
    employmentMonths: Type.Optional(whole),
    creditScore: Type.Optional(Type.Number({ minimum: 0, maximum: 1000 })),
    notes: Type.Optional(text(20_000)),
    nextAction: Type.Optional(text(2000)),
    propertyLocation: Type.Optional(text(2000)),
    propertyValue: Type.Optional(money),
    downPayment: Type.Optional(money),
    businessType: Type.Optional(text()),
    yearsInBusiness: Type.Optional(Type.Number({ minimum: 0, maximum: 1000 })),
    annualTurnover: Type.Optional(money),
    vehicleType: Type.Optional(text()),
    vehiclePrice: Type.Optional(money),
    vehicleCondition: Type.Optional(
      Type.Union([Type.Literal("New"), Type.Literal("Used")]),
    ),
    institution: Type.Optional(text()),
    course: Type.Optional(text()),
    studyCountry: Type.Optional(text()),
    estimatedFees: Type.Optional(money),
    propertyType: Type.Optional(text()),
    outstandingLoan: Type.Optional(money),
  },
  closed,
);
const application = Type.Object(
  {
    id,
    contactId: id,
    product: LoanProductSchema,
    amount: money,
    stage: LoanApplicationStageSchema,
    stageEnteredAt: Type.Optional(IsoTimestampSchema),
    lender: text(),
    documents: Type.Array(
      Type.Object(
        {
          name: nonblank(),
          received: Type.Boolean(),
          verified: Type.Optional(Type.Boolean()),
        },
        closed,
      ),
      { maxItems: 100 },
    ),
    details: Type.Optional(applicationDetails),
    closure: Type.Optional(
      Type.Object(
        {
          outcome,
          reason: nonblank(5000),
          closedAt: IsoTimestampSchema,
          previousStage: LoanApplicationStageSchema,
        },
        closed,
      ),
    ),
    lifecycleHistory: Type.Optional(
      Type.Array(
        Type.Object(
          {
            type: Type.Union([
              Type.Literal("closed"),
              Type.Literal("reopened"),
            ]),
            at: IsoTimestampSchema,
            reason: nonblank(5000),
            outcome: Type.Optional(outcome),
            stage: LoanApplicationStageSchema,
          },
          closed,
        ),
        { maxItems: 1000 },
      ),
    ),
  },
  closed,
);

// TypeBox preserves additional properties at runtime; explicitly retain their
// index signature in the shared static type as well.
function openObject<T extends TProperties>(properties: T) {
  return Type.Unsafe<Static<TObject<T>> & Record<string, unknown>>(
    Type.Object(properties, { additionalProperties: Type.Unknown() }),
  );
}

// Uploaded configuration is inert JSON. Preserve extension metadata at every
// agent graph level; the fields rendered by the UI remain explicitly validated.
const agentNode = openObject({
  id,
  type: Type.Union([Type.Literal("segment"), Type.Literal("end")]),
  data: openObject({
    step: whole,
    type: Type.Union([
      Type.Literal("start"),
      Type.Literal("segment"),
      Type.Literal("end"),
    ]),
    segment_type: Type.Union([
      Type.Literal("speak_action"),
      Type.Literal("end"),
    ]),
    title: nonblank(2000),
    description: Type.Optional(text(100_000)),
    prompt: Type.Optional(text(100_000)),
    capture_guidance: Type.Optional(text(100_000)),
    outcomes: Type.Array(nonblank(2000), { maxItems: 1000 }),
  }),
});
const agentEdge = openObject({
  id,
  source: id,
  target: id,
  sourceHandle: nonblank(2000),
});
export const LoanAgentDocumentSchema = openObject({
  id,
  title: nonblank(2000),
  ai_name: nonblank(2000),
  type: nonblank(),
  lang: nonblank(),
  version: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  advanced_settings: openObject({ advanced_prompt: nonblank(200_000) }),
  flow: openObject({
    id,
    version: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    variables: Type.Array(Type.Unknown(), { maxItems: 1000 }),
    functions: Type.Array(Type.Unknown(), { maxItems: 0 }),
    nodes: Type.Array(agentNode, { minItems: 1, maxItems: 1000 }),
    edges: Type.Array(agentEdge, { maxItems: 5000 }),
  }),
});
const agent = Type.Object(
  {
    id,
    name: nonblank(),
    role: text(2000),
    initials: text(20),
    active: Type.Boolean(),
    languages: Type.Array(nonblank(100), { maxItems: 100 }),
    handoff: text(20_000),
    configuration: Type.Optional(
      Type.Object(
        {
          document: LoanAgentDocumentSchema,
          fileName: nonblank(255),
          importedAt: IsoTimestampSchema,
          revision: Type.Integer({
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          }),
        },
        closed,
      ),
    ),
  },
  closed,
);
const template = Type.Object(
  {
    id,
    name: nonblank(),
    language: nonblank(100),
    category: Type.Union([Type.Literal("Marketing"), Type.Literal("Utility")]),
    status: Type.Union([Type.Literal("Approved"), Type.Literal("Draft")]),
    body: nonblank(20_000),
  },
  closed,
);
const document = Type.Object(
  {
    id,
    name: nonblank(),
    product: Type.Union([LoanProductSchema, Type.Literal("All products")]),
    purpose: Type.Union([
      Type.Literal("Agent reference"),
      Type.Literal("Customer handout"),
    ]),
    size: text(100),
    updatedAt: Type.Union([
      IsoTimestampSchema,
      Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
    ]),
  },
  closed,
);
const unit = Type.Union([Type.Literal("hours"), Type.Literal("days")]);
const delay = Type.Number({ minimum: 0, maximum: 8760 });
const clockTime = Type.String({ pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" });
const followUp = Type.Object(
  {
    enabled: Type.Boolean(),
    steps: Type.Array(
      Type.Object(
        { id, templateId: text(128), language: nonblank(100), delay, unit },
        closed,
      ),
      { maxItems: 5 },
    ),
    sendingWindow: Type.Object(
      {
        start: clockTime,
        end: clockTime,
        days: Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), {
          minItems: 1,
          maxItems: 7,
          uniqueItems: true,
        }),
      },
      closed,
    ),
    afterLast: Type.Object(
      {
        action: Type.Union([Type.Literal("task"), Type.Literal("stop")]),
        delay,
        unit,
      },
      closed,
    ),
  },
  closed,
);
const funnel = Type.Object(
  {
    id,
    name: nonblank(),
    product: LoanProductSchema,
    stages: Type.Array(LoanApplicationStageSchema, {
      minItems: 1,
      maxItems: 8,
      uniqueItems: true,
    }),
    readyForAdvisorStage: Type.Optional(LoanApplicationStageSchema),
    followUps: Type.Optional(
      Type.Partial(
        Type.Object(
          {
            "New enquiry": followUp,
            Interested: followUp,
            "Documents pending": followUp,
            "Application submitted": followUp,
            "Under review": followUp,
            Approved: followUp,
            Disbursed: followUp,
            Closed: followUp,
          },
          closed,
        ),
      ),
    ),
  },
  closed,
);
const campaign = Type.Object(
  {
    id,
    name: nonblank(),
    product: LoanProductSchema,
    objective: text(2000),
    status: Type.Union([
      Type.Literal("Draft"),
      Type.Literal("Scheduled"),
      Type.Literal("Active"),
      Type.Literal("Paused"),
      Type.Literal("Completed"),
    ]),
    agentId: id,
    owner: text(),
    audience: text(),
    leads: Type.Array(
      Type.Object(
        {
          contactId: id,
          applicationId: Type.Optional(id),
          delivery: Type.Union([
            Type.Literal("Pending"),
            Type.Literal("Delivered"),
            Type.Literal("Read"),
            Type.Literal("Failed"),
          ]),
          replied: Type.Boolean(),
        },
        closed,
      ),
      { maxItems: 10_000 },
    ),
    documentIds: Type.Array(id, { maxItems: 1000, uniqueItems: true }),
    funnelId: id,
    templateId: id,
    schedule: text(100),
    createdAt: IsoTimestampSchema,
  },
  closed,
);
const task = Type.Object(
  {
    id,
    contactId: id,
    applicationId: id,
    title: nonblank(2000),
    kind: Type.Union([
      Type.Literal("Reply needed"),
      Type.Literal("Follow-up"),
      Type.Literal("Documents"),
    ]),
    due: IsoTimestampSchema,
    completed: Type.Boolean(),
  },
  closed,
);
export const LoanMessageSchema = Type.Object(
  {
    id,
    contactId: id,
    text: nonblank(50_000),
    direction: Type.Union([
      Type.Literal("inbound"),
      Type.Literal("outbound"),
      Type.Literal("note"),
    ]),
    sender: text(),
    at: IsoTimestampSchema,
    templateId: Type.Optional(id),
    deliveryStatus: Type.Optional(
      Type.Union([
        Type.Literal("sent"),
        Type.Literal("delivered"),
        Type.Literal("read"),
        Type.Literal("failed"),
      ]),
    ),
    deliveryUpdatedAt: Type.Optional(IsoTimestampSchema),
    channel: Type.Optional(
      Type.Union([Type.Literal("whap"), Type.Literal("whatsapp-cloud")]),
    ),
    documentAttachment: Type.Optional(
      Type.Object(
        {
          libraryDocumentId: id,
          fileName: nonblank(180),
          mimeType: nonblank(120),
          byteSize: Type.Integer({ minimum: 1, maximum: 10 * 1024 * 1024 }),
        },
        closed,
      ),
    ),
  },
  closed,
);

export const LoanMessageSummarySchema = Type.Object(
  {
    contactId: id,
    latestMessage: Type.Optional(
      Type.Object({ ...LoanMessageSchema.properties, text: text(512) }, closed),
    ),
    lastInboundAt: Type.Optional(IsoTimestampSchema),
    humanTakeover: Type.Boolean(),
    recentOutboundAt: Type.Array(IsoTimestampSchema, { maxItems: 2 }),
  },
  closed,
);
export const LoanMessagesQuerySchema = Type.Object(
  {
    contactId: id,
    limit: Type.Optional(
      Type.String({ pattern: "^(?:[1-9]|[1-9][0-9]|100)$" }),
    ),
    before: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1024,
        pattern: "^[A-Za-z0-9_-]+$",
      }),
    ),
  },
  closed,
);
export const LoanMessagesPageSchema = Type.Object(
  {
    messages: Type.Array(LoanMessageSchema, { maxItems: 100 }),
    nextCursor: Type.Union([Type.String({ maxLength: 1024 }), Type.Null()]),
    summary: LoanMessageSummarySchema,
  },
  closed,
);
export const AppendLoanMessageResponseSchema = Type.Object(
  { message: LoanMessageSchema, summary: LoanMessageSummarySchema },
  closed,
);
export type LoanMessage = Static<typeof LoanMessageSchema>;
export type LoanMessageSummary = Static<typeof LoanMessageSummarySchema>;
export type LoanMessagesQuery = Static<typeof LoanMessagesQuerySchema>;
export type LoanMessagesPage = Static<typeof LoanMessagesPageSchema>;
export type AppendLoanMessageResponse = Static<
  typeof AppendLoanMessageResponseSchema
>;

export const LoanWorkspaceDataSchema = Type.Object(
  {
    version: Type.Literal(1),
    contacts: Type.Array(contact, { maxItems: 10_000 }),
    applications: Type.Array(application, { maxItems: 20_000 }),
    campaigns: Type.Array(campaign, { maxItems: 1000 }),
    agents: Type.Array(agent, { maxItems: 100 }),
    templates: Type.Array(template, { maxItems: 1000 }),
    documents: Type.Array(document, { maxItems: 10_000 }),
    funnels: Type.Array(funnel, { maxItems: 1000 }),
    tasks: Type.Array(task, { maxItems: 20_000 }),
    messages: Type.Array(LoanMessageSchema, { maxItems: 50_000 }),
  },
  closed,
);
export const LoanWorkspaceSnapshotSchema = Type.Object(
  {
    revision,
    data: LoanWorkspaceDataSchema,
    messageSummaries: Type.Array(LoanMessageSummarySchema, {
      maxItems: 10_000,
    }),
  },
  closed,
);
export const SaveLoanWorkspaceRequestSchema = Type.Object(
  { expectedRevision: revision, data: LoanWorkspaceDataSchema },
  closed,
);
export type LoanWorkspaceData = Static<typeof LoanWorkspaceDataSchema>;
export type LoanWorkspaceSnapshot = Static<typeof LoanWorkspaceSnapshotSchema>;
export type SaveLoanWorkspaceRequest = Static<
  typeof SaveLoanWorkspaceRequestSchema
>;

export function createEmptyLoanWorkspaceData(): LoanWorkspaceData {
  return {
    version: 1,
    contacts: [],
    applications: [],
    campaigns: [],
    agents: [],
    templates: [],
    documents: [],
    funnels: [],
    tasks: [],
    messages: [],
  };
}

/** Additional relational checks after structural validation. No tenant or PII in errors. */
export function validateLoanWorkspaceReferences(
  data: LoanWorkspaceData,
): string | undefined {
  for (const collection of [
    data.contacts,
    data.applications,
    data.campaigns,
    data.agents,
    data.templates,
    data.documents,
    data.funnels,
    data.tasks,
    data.messages,
  ]) {
    if (new Set(collection.map((item) => item.id)).size !== collection.length)
      return "Record IDs must be unique within each collection";
  }
  const contacts = new Set(data.contacts.map((item) => item.id));
  const applications = new Map(
    data.applications.map((item) => [item.id, item]),
  );
  const agents = new Set(data.agents.map((item) => item.id));
  const templates = new Map(data.templates.map((item) => [item.id, item]));
  const documents = new Map(data.documents.map((item) => [item.id, item]));
  const funnels = new Map(data.funnels.map((item) => [item.id, item]));
  for (const app of data.applications) {
    if (!contacts.has(app.contactId))
      return "An application refers to a missing customer";
    if (app.documents.some((item) => item.verified && !item.received))
      return "A verified document must also be received";
    if (app.closure && app.stage !== "Closed" && app.stage !== "Disbursed")
      return "A closed application must have a terminal stage";
  }
  for (const item of data.campaigns) {
    if (!agents.has(item.agentId) || !templates.has(item.templateId))
      return "A campaign refers to a missing agent or template";
    if (funnels.get(item.funnelId)?.product !== item.product)
      return "A campaign must use a funnel for its loan product";
    for (const docId of item.documentIds) {
      const doc = documents.get(docId);
      if (
        !doc ||
        (doc.product !== "All products" && doc.product !== item.product)
      )
        return "A campaign document must exist and match its loan product";
    }
    const seen = new Set<string>();
    for (const lead of item.leads) {
      if (!contacts.has(lead.contactId))
        return "A campaign refers to a missing customer";
      const key = `${lead.contactId}\u0000${lead.applicationId ?? ""}`;
      if (seen.has(key)) return "Campaign leads must be unique";
      seen.add(key);
      if (lead.applicationId !== undefined) {
        const app = applications.get(lead.applicationId);
        if (
          !app ||
          app.contactId !== lead.contactId ||
          app.product !== item.product
        )
          return "A campaign lead must reference its customer's matching loan application";
      }
    }
  }
  for (const item of data.tasks) {
    if (
      !contacts.has(item.contactId) ||
      applications.get(item.applicationId)?.contactId !== item.contactId
    )
      return "A task must reference its customer's application";
  }
  for (const item of data.messages) {
    if (
      !contacts.has(item.contactId) ||
      (item.templateId !== undefined && !templates.has(item.templateId))
    )
      return "A message refers to a missing customer or template";
  }
  for (const item of data.funnels) {
    if (
      item.readyForAdvisorStage !== undefined &&
      (!item.stages.includes(item.readyForAdvisorStage) ||
        ["Closed", "Disbursed"].includes(item.readyForAdvisorStage))
    )
      return "The ready-for-advisor stage must be an open stage in its funnel";
    for (const [stage, sequence] of Object.entries(item.followUps ?? {})) {
      if (
        !item.stages.includes(
          stage as LoanWorkspaceData["applications"][number]["stage"],
        )
      )
        return "Follow-ups must belong to a stage in their funnel";
      if (
        new Set(sequence.steps.map((step) => step.id)).size !==
        sequence.steps.length
      )
        return "Follow-up step IDs must be unique";
      if (sequence.sendingWindow.start >= sequence.sendingWindow.end)
        return "Follow-up sending hours must end after they start";
      if (sequence.enabled && sequence.steps.length === 0)
        return "Enabled follow-ups need at least one message";
      if (
        sequence.afterLast.delay <= 0 ||
        sequence.afterLast.delay *
          (sequence.afterLast.unit === "days" ? 24 : 1) >
          720
      )
        return "The final follow-up wait must be positive and no more than 30 days";
      for (const [index, step] of sequence.steps.entries()) {
        if (
          (index > 0 && step.delay <= 0) ||
          step.delay * (step.unit === "days" ? 24 : 1) > 720
        )
          return "Follow-up delays must be no more than 30 days and positive after the first message";
      }
      for (const step of sequence.steps) {
        if (!sequence.enabled && !step.templateId) continue;
        const template = templates.get(step.templateId);
        if (!template || template.language !== step.language)
          return "A follow-up must reference a template in its selected language";
        if (sequence.enabled && template.status !== "Approved")
          return "Enabled follow-ups require approved templates";
      }
    }
  }
  for (const item of data.agents) {
    if (!item.configuration) continue;
    const document = item.configuration.document;
    const pending: { value: unknown; depth: number }[] = [
      { value: document, depth: 0 },
    ];
    const visited = new Set<object>();
    while (pending.length) {
      const next = pending.pop()!;
      if (next.depth > 64) return "Agent configuration is nested too deeply";
      if (typeof next.value === "number" && !Number.isFinite(next.value))
        return "Agent configuration requires finite JSON numbers";
      if (
        ["undefined", "function", "symbol", "bigint"].includes(
          typeof next.value,
        )
      )
        return "Agent configuration must contain only JSON values";
      if (next.value && typeof next.value === "object") {
        if (visited.has(next.value))
          return "Agent configuration must not contain circular values";
        visited.add(next.value);
        for (const value of Object.values(next.value))
          pending.push({ value, depth: next.depth + 1 });
      }
    }
    if (utf8Bytes(JSON.stringify(document)) > LOAN_AGENT_DOCUMENT_MAX_BYTES)
      return "Agent configuration exceeds 256 KB";
    const nodes = new Set(document.flow.nodes.map((node) => node.id));
    if (
      nodes.size !== document.flow.nodes.length ||
      new Set(document.flow.edges.map((edge) => edge.id)).size !==
        document.flow.edges.length
    )
      return "Agent graph IDs must be unique";
    if (
      document.flow.edges.some(
        (edge) => !nodes.has(edge.source) || !nodes.has(edge.target),
      )
    )
      return "Agent graph connections must reference existing nodes";
  }
  return undefined;
}

function utf8Bytes(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    bytes +=
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
  }
  return bytes;
}
