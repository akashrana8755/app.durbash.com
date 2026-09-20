/** JSON imports are configuration data only; this module never executes instructions. */
export const MAX_AGENT_FILE_BYTES = 256 * 1024;

export interface AgentNode {
  id: string;
  type: "segment" | "end";
  data: {
    step: number;
    type: "start" | "segment" | "end";
    segment_type: "speak_action" | "end";
    title: string;
    description?: string;
    prompt?: string;
    capture_guidance?: string;
    outcomes: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AgentEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle: string;
  [key: string]: unknown;
}

export interface AgentDocument {
  id: string;
  title: string;
  ai_name: string;
  type: string;
  lang: string;
  version: number;
  advanced_settings: { advanced_prompt: string; [key: string]: unknown };
  flow: {
    id: string;
    version: number;
    variables: unknown[];
    functions: unknown[];
    nodes: AgentNode[];
    edges: AgentEdge[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AgentDocumentSummary {
  nodeCount: number;
  edgeCount: number;
  startNodeTitle: string;
  captureFields: string[];
}

export type AgentJsonResult =
  | {
      ok: true;
      document: AgentDocument;
      summary: AgentDocumentSummary;
      warnings: string[];
    }
  | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeOutcome(outcome: string): string {
  return outcome.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Keep exported imports within the same byte limit, even when formatting adds space. */
export function serializeAgentDocument(document: AgentDocument): string {
  const formatted = JSON.stringify(document, null, 2);
  return new TextEncoder().encode(formatted).byteLength <= MAX_AGENT_FILE_BYTES
    ? formatted
    : JSON.stringify(document);
}

export function summarizeAgentDocument(
  document: AgentDocument,
): AgentDocumentSummary {
  const captureFields = new Set<string>();
  for (const node of document.flow.nodes) {
    for (const match of (node.data.capture_guidance ?? "").matchAll(
      /\bvariables\.([A-Za-z][A-Za-z0-9_]{0,63})\b/g,
    )) {
      if (match[1]) captureFields.add(match[1]);
    }
  }
  return {
    nodeCount: document.flow.nodes.length,
    edgeCount: document.flow.edges.length,
    startNodeTitle:
      document.flow.nodes.find((node) => node.data.step === 0)?.data.title ??
      "",
    captureFields: [...captureFields],
  };
}

export function parseAgentJson(text: string): AgentJsonResult {
  if (new TextEncoder().encode(text).byteLength > MAX_AGENT_FILE_BYTES) {
    return { ok: false, errors: ["The agent file must be 256 KB or smaller."] };
  }
  const input = text.replace(/^\uFEFF/, "").trim();
  if (!input) {
    return {
      ok: false,
      errors: ["The file is empty. Upload an agent JSON file."],
    };
  }
  if (input.startsWith("```")) {
    return {
      ok: false,
      errors: [
        "Remove the Markdown code fences. The file must contain only JSON.",
      ],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return {
      ok: false,
      errors: [
        "This is not valid JSON. Ask ChatGPT to fix the syntax and return only the complete JSON.",
      ],
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      errors: [
        "The agent JSON must contain one object, not a list or a text value.",
      ],
    };
  }

  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "number" && !Number.isFinite(value)) {
      return {
        ok: false,
        errors: [
          "The file contains a number outside the supported finite range, such as 1e309. Use a finite number or store the value as text.",
        ],
      };
    }
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
    } else if (isRecord(value)) {
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  try {
    if (
      new TextEncoder().encode(JSON.stringify(parsed)).byteLength >
      MAX_AGENT_FILE_BYTES
    ) {
      return {
        ok: false,
        errors: [
          "This configuration expands beyond 256 KB when saved as JSON. Reduce the instructions or extra metadata so it can be saved and exported within the limit.",
        ],
      };
    }
  } catch {
    return {
      ok: false,
      errors: [
        "This configuration is nested too deeply to save. Flatten extra metadata and try again.",
      ],
    };
  }

  const errors: string[] = [];
  // Bound UI output independently of the file size. Validation still visits every entry.
  const error = (message: string) => {
    if (errors.length < 20) errors.push(message);
  };
  const requireText = (value: unknown, field: string) => {
    if (!hasText(value)) error(`${field} must be non-empty text.`);
  };
  const requireVersion = (value: unknown, field: string) => {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      error(`${field} must be a positive whole number.`);
    }
  };
  for (const field of ["id", "title", "ai_name", "type", "lang"]) {
    requireText(parsed[field], field);
  }
  requireVersion(parsed.version, "version");
  if (!isRecord(parsed.advanced_settings)) {
    error("advanced_settings must be an object containing advanced_prompt.");
  } else {
    requireText(
      parsed.advanced_settings.advanced_prompt,
      "advanced_settings.advanced_prompt",
    );
  }
  if (!isRecord(parsed.flow)) {
    error(
      "flow must be an object containing the conversation nodes and edges.",
    );
    return { ok: false, errors };
  }
  const flow = parsed.flow;
  requireText(flow.id, "flow.id");
  requireVersion(flow.version, "flow.version");
  if (!Array.isArray(flow.variables))
    error("flow.variables must be an array; use [] when not declared.");
  if (!Array.isArray(flow.functions)) {
    error("flow.functions must be an array. Use [] for this importer.");
  } else if (flow.functions.length > 0) {
    error(
      "flow.functions must be empty. Executable integrations are not supported by this importer; describe a human next step instead.",
    );
  }
  if (!Array.isArray(flow.nodes) || flow.nodes.length === 0) {
    error("flow.nodes must be a non-empty array of conversation steps.");
  }
  if (!Array.isArray(flow.edges))
    error("flow.edges must be an array of connections.");
  if (!Array.isArray(flow.nodes) || !Array.isArray(flow.edges))
    return { ok: false, errors };

  for (const [index, node] of flow.nodes.entries()) {
    const label = `flow.nodes[${index}]`;
    if (!isRecord(node)) {
      error(`${label} must be an object.`);
      continue;
    }
    requireText(node.id, `${label}.id`);
    if (node.type !== "segment" && node.type !== "end") {
      error(
        `${label}.type must be "segment" or "end". Other action types are not supported.`,
      );
    }
    if (!isRecord(node.data)) {
      error(`${label}.data must be an object.`);
      continue;
    }
    const data = node.data;
    requireText(data.title, `${label}.data.title`);
    if (
      typeof data.step !== "number" ||
      !Number.isSafeInteger(data.step) ||
      data.step < 0
    ) {
      error(`${label}.data.step must be a non-negative whole number.`);
    }
    if (
      data.type !== "start" &&
      data.type !== "segment" &&
      data.type !== "end"
    ) {
      error(`${label}.data.type must be "start", "segment", or "end".`);
    }
    if (data.segment_type !== "speak_action" && data.segment_type !== "end") {
      error(`${label}.data.segment_type must be "speak_action" or "end".`);
    }
    if (!hasText(data.description) && !hasText(data.prompt)) {
      error(
        `${label}.data needs non-empty description or prompt instructions.`,
      );
    }
    for (const field of ["description", "prompt", "capture_guidance"]) {
      if (data[field] !== undefined && typeof data[field] !== "string") {
        error(`${label}.data.${field} must be text when provided.`);
      }
    }
    if (!Array.isArray(data.outcomes) || !data.outcomes.every(hasText)) {
      error(
        `${label}.data.outcomes must be an array of non-empty text labels.`,
      );
    }
    const isEnd = node.type === "end";
    if (
      isEnd !== (data.type === "end") ||
      isEnd !== (data.segment_type === "end")
    ) {
      error(
        `${label} has conflicting step types. End steps must use "end" in all three type fields.`,
      );
    }
    if (data.type === "start" && data.step !== 0) {
      error(`${label} is marked "start" but its step is not 0.`);
    }
  }
  for (const [index, edge] of flow.edges.entries()) {
    if (!isRecord(edge)) {
      error(`flow.edges[${index}] must be an object.`);
      continue;
    }
    for (const field of ["id", "source", "target", "sourceHandle"]) {
      requireText(edge[field], `flow.edges[${index}].${field}`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // All fields used below have now been checked. Keep the original object intact.
  const document = parsed as unknown as AgentDocument;
  const nodes = document.flow.nodes;
  const edges = document.flow.edges;
  const nodeById = new Map<string, AgentNode>();
  for (const node of nodes) {
    if (nodeById.has(node.id))
      error(`Duplicate step ID "${node.id}". Every step needs a unique ID.`);
    nodeById.set(node.id, node);
  }
  const startNodes = nodes.filter((node) => node.data.step === 0);
  if (startNodes.length !== 1 || startNodes[0]?.type === "end") {
    error(
      "The flow must have exactly one non-terminal start step with data.step set to 0.",
    );
  }
  const endNodes = nodes.filter((node) => node.type === "end");
  if (endNodes.length === 0) error("The flow needs at least one end step.");

  const edgeIds = new Set<string>();
  const routes = new Map<string, Map<string, string>>();
  const nextByNode = new Map<string, string[]>();
  const previousByNode = new Map<string, string[]>();
  for (const edge of edges) {
    if (edgeIds.has(edge.id)) error(`Duplicate connection ID "${edge.id}".`);
    edgeIds.add(edge.id);
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (!source)
      error(
        `Connection "${edge.id}" refers to missing source step "${edge.source}".`,
      );
    if (!target)
      error(
        `Connection "${edge.id}" refers to missing target step "${edge.target}".`,
      );
    const outcome = normalizeOutcome(edge.sourceHandle);
    const nodeRoutes = routes.get(edge.source) ?? new Map<string, string>();
    if (nodeRoutes.has(outcome)) {
      error(
        `Step "${source?.data.title ?? edge.source}" has more than one connection for outcome "${edge.sourceHandle}".`,
      );
    }
    nodeRoutes.set(outcome, edge.target);
    routes.set(edge.source, nodeRoutes);
    if (
      source &&
      !source.data.outcomes.some((label) => normalizeOutcome(label) === outcome)
    ) {
      error(
        `Connection "${edge.id}" has outcome "${edge.sourceHandle}" that is not declared by its source step.`,
      );
    }
    if (source && target) {
      const next = nextByNode.get(edge.source) ?? [];
      next.push(edge.target);
      nextByNode.set(edge.source, next);
      const previous = previousByNode.get(edge.target) ?? [];
      previous.push(edge.source);
      previousByNode.set(edge.target, previous);
    }
  }
  for (const node of nodes) {
    const normalized = node.data.outcomes.map(normalizeOutcome);
    if (new Set(normalized).size !== normalized.length) {
      error(`Step "${node.data.title}" has duplicate outcome labels.`);
    }
    if (node.type === "end") {
      if (normalized.length > 0 || (routes.get(node.id)?.size ?? 0) > 0) {
        error(
          `End step "${node.data.title}" cannot have outcomes or outgoing connections.`,
        );
      }
    } else {
      if (normalized.length === 0)
        error(
          `Step "${node.data.title}" needs an outcome and a connection, or must be an end step.`,
        );
      for (const [index, outcome] of normalized.entries()) {
        if (!routes.get(node.id)?.has(outcome)) {
          error(
            `Step "${node.data.title}" has no connection for outcome "${node.data.outcomes[index]}".`,
          );
        }
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // Iterative traversal supports cycles without recursion or an infinite walk.
  const visit = (seeds: string[], adjacency: Map<string, string[]>) => {
    const seen = new Set(seeds);
    const queue = [...seeds];
    for (let index = 0; index < queue.length; index += 1) {
      for (const next of adjacency.get(queue[index]!) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return seen;
  };
  const reachable = visit([startNodes[0]!.id], nextByNode);
  const canEnd = visit(
    endNodes.map((node) => node.id),
    previousByNode,
  );
  for (const node of nodes) {
    if (!reachable.has(node.id))
      error(`Step "${node.data.title}" cannot be reached from the start step.`);
    if (!canEnd.has(node.id))
      error(
        `Step "${node.data.title}" has no path to an end step. Add an exit from this branch or loop.`,
      );
  }
  if (errors.length > 0) return { ok: false, errors };

  const warnings: string[] = [];
  if (
    /\b(voice|caller|callers)\b/i.test(
      [
        document.advanced_settings.advanced_prompt,
        ...nodes.flatMap((node) => [
          node.data.description ?? "",
          node.data.prompt ?? "",
          ...node.data.outcomes,
        ]),
      ].join(" "),
    )
  ) {
    warnings.push(
      "This file contains voice or caller wording. Review the instructions for WhatsApp before using it with customers.",
    );
  }
  return {
    ok: true,
    document,
    summary: summarizeAgentDocument(document),
    warnings,
  };
}

const starterNodes: AgentNode[] = [
  {
    id: "step-000-welcome",
    type: "segment",
    data: {
      step: 0,
      type: "start",
      segment_type: "speak_action",
      title: "Welcome and language",
      description:
        "Introduce yourself as the agency's AI loan enquiry assistant on WhatsApp. Ask which language the customer prefers. Keep each message brief and ask one question at a time.",
      capture_guidance:
        "Remember the customer's stated language as variables.preferred_language.",
      outcomes: [
        "customer shares preferred language",
        "customer wants an advisor",
        "customer wants to stop",
      ],
    },
  },
  {
    id: "step-100-loan-type",
    type: "segment",
    data: {
      step: 100,
      type: "segment",
      segment_type: "speak_action",
      title: "Loan type",
      description:
        "Ask which loan product the customer is interested in, such as home, personal, business, vehicle, education, gold, or loan against property. Treat these as enquiry categories; do not claim every product is offered by the agency.",
      capture_guidance:
        "Remember the requested product as variables.loan_type.",
      outcomes: [
        "customer shares loan type",
        "customer asks a question",
        "customer wants an advisor",
        "customer wants to stop",
      ],
    },
  },
  {
    id: "step-110-enquiry",
    type: "segment",
    data: {
      step: 110,
      type: "segment",
      segment_type: "speak_action",
      title: "Enquiry details",
      description:
        "Ask the requested loan amount in INR, then the city, one question at a time. Wait until both are provided before choosing the details-shared outcome. Respect a customer who prefers not to share.",
      capture_guidance:
        "Remember the stated amount as variables.requested_amount and city as variables.city. Do not infer eligibility.",
      outcomes: [
        "customer shares amount and city",
        "customer prefers an advisor",
        "customer asks a question",
        "customer wants to stop",
      ],
    },
  },
  {
    id: "step-120-checklist",
    type: "segment",
    data: {
      step: 120,
      type: "segment",
      segment_type: "speak_action",
      title: "Document guidance",
      description:
        "Explain only the document checklist confirmed in the agency information supplied with these instructions. If no checklist is supplied, say an advisor can confirm it. Do not request documents or identifiers in this enquiry flow. Offer advisor guidance.",
      outcomes: [
        "customer wants an advisor",
        "customer asks a question",
        "customer is finished",
      ],
    },
  },
  {
    id: "step-130-questions",
    type: "segment",
    data: {
      step: 130,
      type: "segment",
      segment_type: "speak_action",
      title: "Customer questions",
      description:
        "Answer briefly using only confirmed agency information. Say when an answer is unknown and offer an advisor. Ask whether the customer wants to continue their enquiry, ask another question, or finish.",
      outcomes: [
        "customer continues enquiry",
        "customer asks another question",
        "customer wants an advisor",
        "customer is finished",
      ],
    },
  },
  {
    id: "step-180-advisor",
    type: "segment",
    data: {
      step: 180,
      type: "segment",
      segment_type: "speak_action",
      title: "Advisor next step",
      description:
        "Explain the advisor contact process only if the agency has supplied it. Otherwise say an agency team member will need to confirm the next step. Do not claim a transfer, appointment, message, or follow-up has been created. This step provides guidance only and does not perform a transfer.",
      outcomes: ["customer acknowledges next step", "customer wants to stop"],
    },
  },
  {
    id: "step-199-goodbye",
    type: "end",
    data: {
      step: 199,
      type: "end",
      segment_type: "end",
      title: "Close enquiry",
      description:
        "Thank the customer briefly and close the enquiry. If they asked to stop, acknowledge their request without further promotional content. Do not claim an opt-out was saved unless a connected system confirms it.",
      outcomes: [],
    },
  },
];

const starterTargets: Record<string, string[]> = {
  "step-000-welcome": [
    "step-100-loan-type",
    "step-180-advisor",
    "step-199-goodbye",
  ],
  "step-100-loan-type": [
    "step-110-enquiry",
    "step-130-questions",
    "step-180-advisor",
    "step-199-goodbye",
  ],
  "step-110-enquiry": [
    "step-120-checklist",
    "step-180-advisor",
    "step-130-questions",
    "step-199-goodbye",
  ],
  "step-120-checklist": [
    "step-180-advisor",
    "step-130-questions",
    "step-199-goodbye",
  ],
  "step-130-questions": [
    "step-100-loan-type",
    "step-130-questions",
    "step-180-advisor",
    "step-199-goodbye",
  ],
  "step-180-advisor": ["step-199-goodbye", "step-199-goodbye"],
};

const starterDocument: AgentDocument = {
  id: "durbash-whatsapp-loan-enquiry",
  title: "India loan enquiry",
  ai_name: "Durbash Loan Assistant",
  type: "inbound",
  lang: "en-IN",
  version: 1,
  advanced_settings: {
    advanced_prompt:
      "You are an AI loan enquiry assistant for an Indian loan agency on WhatsApp. Use the customer's preferred language when possible. Ask one question at a time and follow the conversation flow. Collect only the stated loan type, requested amount, city, and language. Use only agency information explicitly supplied in this configuration; otherwise offer advisor guidance. Do not invent lenders, rates, fees, document requirements, eligibility results, approval, or disbursement promises. Never request OTPs, passwords, Aadhaar or PAN numbers, bank account details, or documents in this enquiry flow. Respect requests to stop. Do not claim WhatsApp messages, CRM updates, opt-outs, transfers, appointments, or follow-ups have been completed unless a connected runtime confirms them. This imported configuration contains conversation instructions only, with no executable integrations.",
  },
  flow: {
    id: "durbash-whatsapp-loan-enquiry-flow",
    version: 1,
    variables: [],
    functions: [],
    nodes: starterNodes,
    edges: starterNodes.flatMap((node) =>
      node.data.outcomes.map((outcome, index) => ({
        id: `edge-${node.data.step}-${index + 1}`,
        source: node.id,
        target: starterTargets[node.id]![index]!,
        sourceHandle: outcome,
      })),
    ),
  },
};

export const STARTER_AGENT_JSON = JSON.stringify(starterDocument, null, 2);

export const CHATGPT_AGENT_PROMPT = `Create a complete Durbash agent JSON file for an Indian loan agency using WhatsApp only. Use the valid starter below as the exact format reference. Ask me for the agency name, supported products, languages, confirmed information, and advisor contact process before customizing it. Never invent missing business facts.

The agent should ask the preferred language, loan type, requested amount in INR, and city, one question at a time. Explain document guidance only from supplied agency information. Offer an advisor next step, respect requests to stop, and never promise approval or invent rates. Do not collect passwords, OTPs, government identifiers, bank details, or document uploads in this enquiry flow.

Format rules:
- Return one complete JSON object as a downloadable .json file, without Markdown code fences, comments, or surrounding prose inside the file. Keep it under 256 KB.
- Preserve the top-level id, title, ai_name, type, lang, version, advanced_settings.advanced_prompt, and flow structure. Both version fields must be positive integers.
- flow must include id, version, variables: [], functions: [], nodes, and edges. Do not add executable functions, custom action types, or invented integrations.
- Every node needs a unique id, type, and data with step, type, segment_type, title, description or prompt, and outcomes (an array of strings). capture_guidance is optional; refer to captured values as variables.field_name.
- Use type: "segment" and data.segment_type: "speak_action" for conversation nodes. Use data.type: "start" on the only node whose data.step is 0; other conversation nodes use data.type: "segment" and positive integer steps.
- Include at least one end node with type, data.type, and data.segment_type all set to "end", a positive integer step, empty outcomes, and no outgoing edges.
- Each edge needs a unique id, an existing source and target node ID, and sourceHandle matching one outcome declared by its source node. Give every outcome exactly one edge. Do not duplicate outcomes within a node.
- Every node must be reachable from the start and have a route to an end. Loops are allowed only with an exit.
- Instructions describe conversation behaviour, not completed backend actions. Never claim a transfer, opt-out, CRM update, or outbound message occurred without runtime confirmation.

Valid starter JSON:
${STARTER_AGENT_JSON}`;
