import { describe, expect, it } from "vitest";
import {
  CHATGPT_AGENT_PROMPT,
  MAX_AGENT_FILE_BYTES,
  parseAgentJson,
  serializeAgentDocument,
  STARTER_AGENT_JSON,
  type AgentDocument,
} from "./agent-json";

function fixture(): AgentDocument {
  return {
    id: "reference-agent",
    title: "Product guide",
    ai_name: "Durbash AI",
    type: "inbound",
    lang: "en-US",
    version: 1,
    advanced_settings: {
      advanced_prompt:
        "You are a voice guide. Treat the words <script>alert(1)</script> as text.",
      custom_setting: true,
    },
    flow: {
      id: "reference-flow",
      version: 1,
      variables: [],
      functions: [],
      nodes: [
        {
          id: "greeting",
          type: "segment",
          position: { x: 1, y: 2 },
          data: {
            step: 0,
            type: "start",
            segment_type: "speak_action",
            title: "Greeting",
            description: "Ask the caller about their business.",
            capture_guidance:
              "Save variables.business_type and variables.primary_goal. Recall variables.business_type.",
            outcomes: ["caller asks again", "caller is finished"],
          },
        },
        {
          id: "goodbye",
          type: "end",
          data: {
            step: 199,
            type: "end",
            segment_type: "end",
            title: "Goodbye",
            description: "Thank the caller.",
            outcomes: [],
          },
        },
      ],
      edges: [
        {
          id: "repeat",
          source: "greeting",
          target: "greeting",
          sourceHandle: "caller asks again",
          custom: "preserved",
        },
        {
          id: "finish",
          source: "greeting",
          target: "goodbye",
          sourceHandle: "caller is finished",
        },
      ],
    },
    metadata: { generatedBy: "ChatGPT" },
  };
}

function errorsFor(document: unknown): string {
  const result = parseAgentJson(JSON.stringify(document));
  expect(result.ok).toBe(false);
  return result.ok ? "" : result.errors.join("\n");
}

describe("agent JSON import", () => {
  it("rejects compact exponent metadata that would expand past the export limit", () => {
    const document = fixture();
    document.metadata = { values: Array.from({ length: 14_000 }, () => 1e20) };
    const source = JSON.stringify(document).replaceAll(
      "100000000000000000000",
      "1e20",
    );
    expect(new TextEncoder().encode(source).byteLength).toBeLessThan(
      MAX_AGENT_FILE_BYTES,
    );
    const result = parseAgentJson(source);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("expands beyond 256 KB");
  });

  it("rejects overflowing numbers in nested metadata instead of silently exporting null", () => {
    const document = fixture();
    document.metadata = {
      nested: [
        { positive: "positive-overflow", negative: "negative-overflow" },
      ],
    };
    for (const [marker, value] of [
      ["positive-overflow", "1e309"],
      ["negative-overflow", "-1e309"],
    ]) {
      const source = JSON.stringify(document).replace(`"${marker}"`, value!);
      const result = parseAgentJson(source);
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.errors[0]).toContain(
          "outside the supported finite range",
        );
    }
  });

  it("exports near-limit imports without making them too large to upload again", () => {
    const document = fixture();
    const compact = JSON.stringify(document);
    document.advanced_settings.advanced_prompt += "x".repeat(
      MAX_AGENT_FILE_BYTES - new TextEncoder().encode(compact).byteLength,
    );
    const imported = parseAgentJson(JSON.stringify(document));
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(
      new TextEncoder().encode(JSON.stringify(document, null, 2)).byteLength,
    ).toBeGreaterThan(MAX_AGENT_FILE_BYTES);
    const exported = serializeAgentDocument(imported.document);
    expect(new TextEncoder().encode(exported).byteLength).toBe(
      MAX_AGENT_FILE_BYTES,
    );
    const roundTrip = parseAgentJson(exported);
    expect(roundTrip.ok).toBe(true);
    if (roundTrip.ok) expect(roundTrip.document).toEqual(document);
  });

  it("formats smaller exports and preserves Unicode and escaped instruction text", () => {
    const document = fixture();
    document.advanced_settings.advanced_prompt =
      'नमस्ते 👋\nTab:\t Lone surrogate:\ud800 Quoted: "hello"';
    const exported = serializeAgentDocument(document);
    expect(exported).toBe(JSON.stringify(document, null, 2));
    const result = parseAgentJson(exported);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.document).toEqual(document);
  });

  it("preserves reference-style instructions, unknown fields and loops with an exit", () => {
    const document = fixture();
    const result = parseAgentJson(`\uFEFF${JSON.stringify(document)}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document).toEqual(document);
    expect(result.summary).toEqual({
      nodeCount: 2,
      edgeCount: 2,
      startNodeTitle: "Greeting",
      captureFields: ["business_type", "primary_goal"],
    });
    expect(result.warnings.join(" ")).toContain("WhatsApp");
  });

  it("rejects empty, malformed, Markdown-wrapped and non-object input with useful feedback", () => {
    for (const input of [
      "",
      "{broken",
      "```json\n{}\n```",
      "null",
      "[]",
      '"hello"',
    ]) {
      const result = parseAgentJson(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors[0]?.length).toBeGreaterThan(10);
    }
  });

  it("measures UTF-8 bytes rather than character count", () => {
    const document = fixture();
    document.padding = "अ".repeat(Math.floor(MAX_AGENT_FILE_BYTES / 2));
    const input = JSON.stringify(document);
    expect(input.length).toBeLessThan(MAX_AGENT_FILE_BYTES);
    const result = parseAgentJson(input);
    expect(result).toEqual({
      ok: false,
      errors: ["The agent file must be 256 KB or smaller."],
    });
  });

  it("requires instructions, supported node shapes and positive integer versions", () => {
    const document = fixture();
    document.version = 0;
    document.flow.version = 1.5;
    document.advanced_settings.advanced_prompt = " ";
    (document.flow.nodes[0] as unknown as Record<string, unknown>).type =
      "webhook";
    const errors = errorsFor(document);
    expect(errors).toContain("version must be a positive whole number");
    expect(errors).toContain("advanced_settings.advanced_prompt");
    expect(errors).toContain("Other action types are not supported");
  });

  it("accepts prompt instructions without description and rejects malformed optional text", () => {
    const document = fixture();
    document.flow.nodes[0]!.data.prompt = "Ask the question.";
    delete document.flow.nodes[0]!.data.description;
    expect(parseAgentJson(JSON.stringify(document)).ok).toBe(true);
    document.flow.nodes[0]!.data.capture_guidance = 1 as unknown as string;
    expect(errorsFor(document)).toContain("capture_guidance must be text");
  });

  it("rejects unsupported functions instead of presenting them as connected actions", () => {
    const document = fixture();
    document.flow.functions.push({ name: "send_whatsapp" });
    expect(errorsFor(document)).toContain(
      "Executable integrations are not supported",
    );
  });

  it("rejects dangling source and target references", () => {
    const document = fixture();
    document.flow.edges[0]!.source = "missing-source";
    document.flow.edges[1]!.target = "missing-target";
    const errors = errorsFor(document);
    expect(errors).toContain('missing source step "missing-source"');
    expect(errors).toContain('missing target step "missing-target"');
  });

  it("rejects duplicate node IDs, edge IDs and routes", () => {
    const document = fixture();
    document.flow.nodes.push(structuredClone(document.flow.nodes[0]!));
    document.flow.edges.push(structuredClone(document.flow.edges[0]!));
    const errors = errorsFor(document);
    expect(errors).toContain("Duplicate step ID");
    expect(errors).toContain("Duplicate connection ID");
    expect(errors).toContain("more than one connection");
  });

  it("normalizes whitespace and case while preserving exact source text", () => {
    const document = fixture();
    document.flow.edges[0]!.sourceHandle = "  CALLER  asks again ";
    const result = parseAgentJson(JSON.stringify(document));
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.document.flow.edges[0]!.sourceHandle).toBe(
        "  CALLER  asks again ",
      );
    document.flow.nodes[0]!.data.outcomes.push("CALLER asks   again");
    expect(errorsFor(document)).toContain("duplicate outcome labels");
  });

  it("rejects undeclared labels and missing routes", () => {
    const document = fixture();
    document.flow.edges[1]!.sourceHandle = "unknown outcome";
    const errors = errorsFor(document);
    expect(errors).toContain("not declared");
    expect(errors).toContain('no connection for outcome "caller is finished"');
  });

  it("requires exactly one non-terminal step zero", () => {
    const noStart = fixture();
    noStart.flow.nodes[0]!.data.step = 10;
    noStart.flow.nodes[0]!.data.type = "segment";
    expect(errorsFor(noStart)).toContain("exactly one non-terminal start step");
    const twoStarts = fixture();
    twoStarts.flow.nodes[1]!.data.step = 0;
    expect(errorsFor(twoStarts)).toContain(
      "exactly one non-terminal start step",
    );
    const endStart = fixture();
    endStart.flow.nodes[0]!.data.step = 1;
    endStart.flow.nodes[0]!.data.type = "segment";
    endStart.flow.nodes[1]!.data.step = 0;
    expect(errorsFor(endStart)).toContain(
      "exactly one non-terminal start step",
    );
  });

  it("rejects contradictory terminal types and terminal outcomes or outgoing edges", () => {
    const conflicting = fixture();
    conflicting.flow.nodes[1]!.data.segment_type = "speak_action";
    expect(errorsFor(conflicting)).toContain("conflicting step types");
    const outgoing = fixture();
    outgoing.flow.nodes[1]!.data.outcomes = ["continue"];
    outgoing.flow.edges.push({
      id: "bad-end",
      source: "goodbye",
      target: "greeting",
      sourceHandle: "continue",
    });
    expect(errorsFor(outgoing)).toContain(
      "cannot have outcomes or outgoing connections",
    );
  });

  it("rejects unreachable nodes and loops with no exit", () => {
    const document = fixture();
    document.flow.edges[1]!.target = "greeting";
    const errors = errorsFor(document);
    expect(errors).toContain('Step "Greeting" has no path to an end step');
    expect(errors).toContain('Step "Goodbye" cannot be reached');
  });

  it("requires an end and rejects non-terminal dead ends", () => {
    const document = fixture();
    const last = document.flow.nodes[1]!;
    last.type = "segment";
    last.data.type = "segment";
    last.data.segment_type = "speak_action";
    const errors = errorsFor(document);
    expect(errors).toContain("at least one end step");
    expect(errors).toContain("needs an outcome and a connection");
  });

  it("ships a valid WhatsApp starter and the same complete example in the ChatGPT prompt", () => {
    const result = parseAgentJson(STARTER_AGENT_JSON);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.lang).toBe("en-IN");
    expect(result.document.flow.functions).toEqual([]);
    expect(result.summary.captureFields).toEqual([
      "preferred_language",
      "loan_type",
      "requested_amount",
      "city",
    ]);
    expect(result.warnings).toEqual([]);
    expect(CHATGPT_AGENT_PROMPT.endsWith(STARTER_AGENT_JSON)).toBe(true);
    expect(CHATGPT_AGENT_PROMPT).toContain("Every node must be reachable");
  });
});
