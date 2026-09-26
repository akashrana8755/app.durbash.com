import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canRetryExtraction,
  documentRequest,
  filesForLead,
  hasPendingExtraction,
  parseContactAttachments,
  parseExtractionMetadata,
  providerConfidence,
  watchLeadAttachments,
  type ContactAttachments,
  type ExtractionMetadata,
} from "./lead-attachments-api";

export const extractionFixture: ExtractionMetadata = {
  status: "EXTRACTED",
  provider: "openai",
  providerVersion: "gpt-4.1-mini-2025-04-14/v1",
  sha256: "a".repeat(64),
  attempts: 1,
  retryable: false,
  errorCode: null,
  warnings: [],
  pages: [
    {
      pageNumber: 1,
      text: "Gross salary: 120000\nNet salary: 98000",
      confidence: null,
    },
  ],
  fields: [
    { label: "Gross salary", value: "120000", pageNumber: 1, confidence: null },
    { label: "Net salary", value: "98000", pageNumber: 1, confidence: null },
  ],
  preview: "Gross salary: 120000",
  completedAt: "2026-09-26T12:00:00.000Z",
};
function snapshot(
  status: ExtractionMetadata["status"],
  leadId: string | null = "lead-a",
): ContactAttachments {
  return {
    activeBinding: {
      leadId: "lead-a",
      campaignId: "campaign-a",
      bindingVersion: "v1",
    },
    attachments: [
      {
        id: "file-a",
        fileName: "salary.pdf",
        mimeType: "application/pdf",
        status: "READY",
        leadId,
        documentType: "Income proof",
        checklistItem: "Income proof",
        byteSize: 2400,
        verified: false,
        extractionStatus: "SUCCEEDED",
        extraction: { ...extractionFixture, status },
      },
    ],
  };
}
beforeEach(() => {
  vi.stubEnv("VITE_API_BASE_URL", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("document extraction boundary", () => {
  it("keeps source labels, pages and null confidence without inventing income or verification", () => {
    const data = parseContactAttachments(snapshot("EXTRACTED"));
    expect(data.attachments[0]?.extraction?.fields).toEqual(
      extractionFixture.fields,
    );
    expect(data.attachments[0]?.verified).toBe(false);
    expect(providerConfidence(null)).toBeNull();
    expect(providerConfidence(Number.NaN)).toBeNull();
    expect(providerConfidence(91)).toBeNull();
    expect(providerConfidence(0.91)).toBe("91%");
    expect(providerConfidence(0)).toBe("0%");
  });
  it.each([
    { fields: [{ ...extractionFixture.fields[0], confidence: 95 }] },
    { pages: [{ pageNumber: 0, text: "bad page", confidence: null }] },
    { sha256: "bad" },
    { status: "VERIFIED" },
    { warnings: [{ html: "untrusted" }] },
  ])("rejects malformed extraction data before displaying it: %j", (change) => {
    expect(() =>
      parseExtractionMetadata({ ...extractionFixture, ...change }),
    ).toThrow("invalid document details");
  });
  it("accepts older files with no extraction job", () => {
    const data = snapshot("EXTRACTED");
    delete data.attachments[0]?.extraction;
    expect(parseContactAttachments(data)).toEqual(data);
    expect(hasPendingExtraction(data, "lead-a")).toBe(false);
  });
  it("exposes only this lead and unassigned files, with retries limited by server eligibility", () => {
    const current = snapshot("NEEDS_REVIEW");
    current.attachments.push(
      ...snapshot("PROCESSING", "lead-b").attachments,
      ...snapshot("QUEUED", null).attachments,
    );
    expect(filesForLead(current, "lead-a")).toHaveLength(2);
    expect(hasPendingExtraction(current, "lead-a")).toBe(true);
    const file = current.attachments[0]!;
    expect(canRetryExtraction(file)).toBe(false);
    file.extraction!.retryable = true;
    expect(canRetryExtraction(file)).toBe(true);
    file.extraction!.status = "EXTRACTED";
    expect(canRetryExtraction(file)).toBe(false);
    file.extraction!.status = "PROCESSING";
    expect(canRetryExtraction(file)).toBe(false);
  });
  it("authenticates private requests and never caches or displays provider response bodies", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response("private provider payload", { status: 503 }),
      );
    vi.stubGlobal("fetch", fetcher);
    const signal = new AbortController().signal;
    await expect(
      documentRequest("/file-a/extraction/retry", "test-token", {
        signal,
        method: "POST",
        body: '{"commandId":"a"}',
      }),
    ).rejects.toThrow("Document extraction is unavailable");
    expect(fetcher).toHaveBeenCalledWith(
      "/api/v1/loan-documents/file-a/extraction/retry",
      expect.objectContaining({
        signal,
        cache: "no-store",
        credentials: "omit",
        headers: { Authorization: "Bearer test-token" },
      }),
    );
    fetcher.mockRejectedValue(new Error("secret provider details"));
    await expect(documentRequest("/file-a", "test-token")).rejects.toThrow(
      "has not been confirmed",
    );
    await expect(documentRequest("/file-a", "")).rejects.toThrow(
      "Reconnect your workspace",
    );
  });
});

describe("lead-scoped extraction polling", () => {
  it("polls queued and processing jobs then stops once extraction finishes", async () => {
    vi.useFakeTimers();
    const load = vi
      .fn()
      .mockResolvedValueOnce(snapshot("QUEUED"))
      .mockResolvedValueOnce(snapshot("PROCESSING"))
      .mockResolvedValue(snapshot("EXTRACTED"));
    const onData = vi.fn(),
      onError = vi.fn();
    const stop = watchLeadAttachments({
      load,
      onData,
      onError,
      signal: new AbortController().signal,
      leadId: "lead-a",
    });
    await vi.advanceTimersByTimeAsync(12000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(onData).toHaveBeenCalledTimes(3);
    expect(onError).not.toHaveBeenCalled();
    stop();
  });
  it("does not poll jobs or undiscovered files for another lead", async () => {
    vi.useFakeTimers();
    const foreign = snapshot("QUEUED", "lead-b");
    foreign.attachments.push({
      ...snapshot("UNSUPPORTED", "lead-b").attachments[0]!,
      extraction: undefined,
      extractionStatus: "UNSUPPORTED",
    });
    const load = vi.fn().mockResolvedValue(foreign);
    const stop = watchLeadAttachments({
      load,
      onData: vi.fn(),
      onError: vi.fn(),
      signal: new AbortController().signal,
      leadId: "lead-a",
    });
    await vi.advanceTimersByTimeAsync(15000);
    expect(load).toHaveBeenCalledTimes(1);
    stop();
  });
  it("discovers extraction after a download while limiting empty discovery polling to one minute", async () => {
    vi.useFakeTimers();
    const downloading = snapshot("QUEUED");
    downloading.attachments[0]!.status = "PENDING_DOWNLOAD";
    delete downloading.attachments[0]!.extraction;
    const received = snapshot("UNSUPPORTED");
    delete received.attachments[0]!.extraction;
    received.attachments[0]!.extractionStatus = "UNSUPPORTED";
    const load = vi
      .fn()
      .mockResolvedValueOnce(downloading)
      .mockResolvedValueOnce(received)
      .mockResolvedValueOnce(snapshot("QUEUED"))
      .mockResolvedValue(snapshot("EXTRACTED"));
    const stop = watchLeadAttachments({
      load,
      onData: vi.fn(),
      onError: vi.fn(),
      signal: new AbortController().signal,
      leadId: "lead-a",
    });
    await vi.advanceTimersByTimeAsync(12000);
    expect(load).toHaveBeenCalledTimes(4);
    stop();
    const disabledLoad = vi.fn().mockResolvedValue(received);
    const disabledStop = watchLeadAttachments({
      load: disabledLoad,
      onData: vi.fn(),
      onError: vi.fn(),
      signal: new AbortController().signal,
      leadId: "lead-a",
    });
    await vi.advanceTimersByTimeAsync(90000);
    expect(disabledLoad).toHaveBeenCalledTimes(21);
    disabledStop();
  });
  it("stops network polling while hidden and resumes for the same in-progress job", async () => {
    vi.useFakeTimers();
    let visible = false;
    const load = vi
      .fn()
      .mockResolvedValueOnce(snapshot("PROCESSING"))
      .mockResolvedValue(snapshot("EXTRACTED"));
    const stop = watchLeadAttachments({
      load,
      onData: vi.fn(),
      onError: vi.fn(),
      signal: new AbortController().signal,
      leadId: "lead-a",
      isVisible: () => visible,
    });
    await vi.advanceTimersByTimeAsync(9000);
    expect(load).toHaveBeenCalledTimes(1);
    visible = true;
    await vi.advanceTimersByTimeAsync(6000);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
  });
  it("fences delayed results after the contact changes and aborts active fetches", async () => {
    vi.useFakeTimers();
    let resolve!: (data: ContactAttachments) => void;
    const load = vi.fn(
      () =>
        new Promise<ContactAttachments>((done) => {
          resolve = done;
        }),
    );
    const controller = new AbortController(),
      onData = vi.fn(),
      onError = vi.fn();
    watchLeadAttachments({
      load,
      onData,
      onError,
      signal: controller.signal,
      leadId: "lead-a",
    });
    controller.abort();
    resolve(snapshot("PROCESSING"));
    await vi.advanceTimersByTimeAsync(15000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onData).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledWith(controller.signal);
  });
  it("stops after an error so expired credentials do not create an endless loop", async () => {
    vi.useFakeTimers();
    const load = vi
        .fn()
        .mockResolvedValueOnce(snapshot("QUEUED"))
        .mockRejectedValue(new Error("Session expired")),
      onError = vi.fn();
    const stop = watchLeadAttachments({
      load,
      onData: vi.fn(),
      onError,
      signal: new AbortController().signal,
      leadId: "lead-a",
    });
    await vi.advanceTimersByTimeAsync(15000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledOnce();
    stop();
  });
});
