import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evidenceLocationLabel,
  knowledgeRequest,
  readKnowledgeFile,
} from "./knowledge-api";

beforeEach(() => vi.stubEnv("VITE_API_BASE_URL", ""));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("knowledge upload transport", () => {
  it("reads the actual text and Markdown file contents", async () => {
    expect(
      await readKnowledgeFile(new File(["Loan checklist"], "guide.txt")),
    ).toEqual({ sourceType: "TEXT", text: "Loan checklist" });
    expect(
      await readKnowledgeFile(new File(["# Eligibility"], "guide.md")),
    ).toEqual({ sourceType: "MARKDOWN", markdown: "# Eligibility" });
  });
  it("encodes PDF bytes without altering binary content", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255]);
    const result = await readKnowledgeFile(new File([bytes], "guide.pdf"));
    expect(result).toEqual({
      sourceType: "PDF",
      mediaType: "application/pdf",
      artifactBase64: "JVBERgD/",
      fileName: "guide.pdf",
    });
  });
  it("rejects empty, oversized, and unsupported uploads before sending them", async () => {
    await expect(readKnowledgeFile(new File([], "empty.txt"))).rejects.toThrow(
      "containing document text",
    );
    await expect(
      readKnowledgeFile(new File([new Uint8Array(524289)], "large.txt")),
    ).rejects.toThrow("512 KB");
    await expect(
      readKnowledgeFile(new File(["content"], "private.docx")),
    ).rejects.toThrow("TXT, or Markdown");
    await expect(
      readKnowledgeFile(new File([" \n"], "empty.md")),
    ).rejects.toThrow("empty");
  });
});

describe("knowledge API boundary", () => {
  it("sends authentication and an explicit idempotency key with the real body", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ collection: { id: "c1" } }), {
        status: 201,
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      knowledgeRequest("  workspace-token  ", "/collections", {
        method: "POST",
        body: { name: "Home loans", description: "" },
        idempotencyKey: "attempt-123",
      }),
    ).resolves.toEqual({ collection: { id: "c1" } });
    expect(fetcher).toHaveBeenCalledWith(
      "/api/v1/knowledge/collections",
      expect.objectContaining({
        method: "POST",
        body: '{"name":"Home loans","description":""}',
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: "Bearer workspace-token",
          "Idempotency-Key": "attempt-123",
        },
      }),
    );
  });
  it("uses safe error messages from the kernel error envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: "STALE_REVISION",
              message: "This answer was updated by another reviewer.",
            },
          }),
          { status: 409 },
        ),
      ),
    );
    await expect(knowledgeRequest("token", "/documents/doc1")).rejects.toThrow(
      "updated by another reviewer",
    );
  });
  it("does not request data without authentication or treat HTML as successful data", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response("<html>Wrong server</html>", { status: 200 }),
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(knowledgeRequest("", "/collections")).rejects.toThrow(
      "Connect your workspace",
    );
    expect(fetcher).not.toHaveBeenCalled();
    await expect(knowledgeRequest("token", "/collections")).rejects.toThrow(
      "invalid response",
    );
  });
  it("preserves source locations for review", () => {
    expect(evidenceLocationLabel({ kind: "PDF", pageNumber: 8 })).toBe(
      "Page 8",
    );
    expect(
      evidenceLocationLabel({
        kind: "MARKDOWN",
        startLine: 3,
        endLine: 7,
        headingPath: ["Home loan", "Documents"],
      }),
    ).toBe("Home loan › Documents · Lines 3–7");
    expect(evidenceLocationLabel({ kind: "MANUAL_FAQ", entryNumber: 2 })).toBe(
      "FAQ 2",
    );
  });
});
