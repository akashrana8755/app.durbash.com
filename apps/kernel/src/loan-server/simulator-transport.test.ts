import { describe, expect, it, vi } from "vitest";
import { withHostedSimulatorTransport } from "./simulator-transport.js";

function fixture() {
  return {
    sendText: vi.fn(async () => ({ providerMessageId: "receipt" })),
    sendDocument: vi.fn(async () => ({ providerMessageId: "file-receipt" })),
    sendTemplate: vi.fn(async () => ({
      providerMessageId: "template-receipt",
    })),
    download: vi.fn(async () => new Uint8Array([1, 2, 3])),
  };
}

describe("hosted simulator transport isolation", () => {
  it("never falls back to the real provider when a simulator send fails", async () => {
    const simulator = fixture();
    const real = fixture();
    simulator.sendText.mockRejectedValue(new Error("stale registration"));
    const transport = withHostedSimulatorTransport(simulator, real);
    await expect(
      transport.sendText({
        accountId: "simulator:campaign",
        recipient: "919000000001",
        text: "test",
      }),
    ).rejects.toThrow("stale registration");
    expect(real.sendText).not.toHaveBeenCalled();
  });

  it("routes simulator documents, templates and media only through private storage", async () => {
    const simulator = fixture();
    const real = fixture();
    const transport = withHostedSimulatorTransport(simulator, real);
    const identity = {
      accountId: "simulator:campaign",
      recipient: "919000000001",
    };
    await transport.sendDocument!({
      ...identity,
      caption: "Sample",
      fileName: "sample.pdf",
      mimeType: "application/pdf",
      bytes: new Uint8Array([1]),
    });
    await transport.sendTemplate!({
      ...identity,
      template: {
        id: "sample",
        name: "sample",
        language: "English",
        body: "Hello {{name}}",
        category: "Marketing",
        status: "Approved",
      },
      variables: { name: "Test", loan_type: "Home" },
    });
    await transport.download({
      accountId: identity.accountId,
      sender: identity.recipient,
      mediaId: "file",
    });
    expect(simulator.sendDocument).toHaveBeenCalledOnce();
    expect(simulator.sendTemplate).toHaveBeenCalledOnce();
    expect(simulator.download).toHaveBeenCalledOnce();
    expect(real.sendDocument).not.toHaveBeenCalled();
    expect(real.sendTemplate).not.toHaveBeenCalled();
    expect(real.download).not.toHaveBeenCalled();
  });

  it("retains the real transport's guards for non-simulator accounts", async () => {
    const simulator = fixture();
    const real = fixture();
    const message = {
      accountId: "meta:connection",
      recipient: "919000000001",
      text: "test",
    };
    await withHostedSimulatorTransport(simulator, real).sendText(message);
    expect(real.sendText).toHaveBeenCalledWith(message);
    expect(simulator.sendText).not.toHaveBeenCalled();
    await expect(
      withHostedSimulatorTransport(simulator).sendText(message),
    ).rejects.toMatchObject({ providerAttempted: false });
  });
});
