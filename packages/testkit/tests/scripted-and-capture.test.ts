import { describe, expect, it } from "vitest";

import {
  CaptureEventSink,
  CaptureLogSink,
  CaptureTraceSink,
  ScriptExhaustedError,
  ScriptMismatchError,
  ScriptedLlmProvider,
  ScriptedToolProvider,
  UnconsumedScriptError,
} from "../src/index.js";

describe("scripted providers", () => {
  it("validates and consumes an LLM script in order", async () => {
    const provider = new ScriptedLlmProvider<
      { prompt: string },
      { text: string }
    >([
      { expect: { prompt: "hello" }, response: { text: "hi" } },
      { handle: ({ prompt }) => ({ text: prompt.toUpperCase() }) },
    ]);

    await expect(provider.complete({ prompt: "hello" })).resolves.toEqual({
      text: "hi",
    });
    await expect(provider.generate({ prompt: "again" })).resolves.toEqual({
      text: "AGAIN",
    });
    provider.assertExhausted();
    await expect(provider.invoke({ prompt: "extra" })).rejects.toBeInstanceOf(
      ScriptExhaustedError,
    );
  });

  it("reports mismatched and unconsumed scripts", async () => {
    const mismatch = new ScriptedLlmProvider([
      { expect: { prompt: "expected" }, response: "unused" },
    ]);
    await expect(mismatch.invoke({ prompt: "actual" })).rejects.toBeInstanceOf(
      ScriptMismatchError,
    );

    const unconsumed = new ScriptedLlmProvider([{ response: "unused" }]);
    expect(() => unconsumed.assertExhausted()).toThrow(UnconsumedScriptError);
  });

  it("scripts tools independently and captures calls", async () => {
    const tools = new ScriptedToolProvider<
      { slot: string },
      { available: boolean }
    >({
      availability: [
        { expect: { slot: "11:00" }, response: { available: true } },
      ],
    });

    await expect(
      tools.execute("availability", { slot: "11:00" }),
    ).resolves.toEqual({ available: true });
    expect(tools.calls).toEqual([
      { name: "availability", input: { slot: "11:00" } },
    ]);
    tools.assertExhausted();
  });
});

describe("capture sinks", () => {
  it("captures events, logs, and traces without adding nondeterministic metadata", async () => {
    const events = new CaptureEventSink<{ type: string }>();
    const logs = new CaptureLogSink();
    const traces = new CaptureTraceSink<{ name: string }>();

    events.emit({ type: "created" });
    await events.publish({ type: "published" });
    logs.info("ready", { port: 3000 });
    traces.record({ name: "turn" });

    expect(events.values).toEqual([{ type: "created" }, { type: "published" }]);
    expect(logs.entries).toEqual([
      { level: "info", message: "ready", context: { port: 3000 } },
    ]);
    expect(traces.last).toEqual({ name: "turn" });
    expect(events.drain()).toHaveLength(2);
    expect(events.count).toBe(0);
  });
});
