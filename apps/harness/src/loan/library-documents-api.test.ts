import { afterEach, describe, expect, it, vi } from "vitest";
import {
  eligibleLibraryFiles,
  LIBRARY_MAX_BYTES,
  loadLibraryFiles,
  parseLibraryFile,
  prepareLibraryUpload,
  setLibraryApproval,
  uploadLibraryFile,
  type LibraryFile,
} from "./library-documents-api";

const document: LibraryFile = {
  id: "library-1",
  name: "Home loan brochure",
  product: "Home loan",
  purpose: "Customer handout",
  size: "1 KB",
  updatedAt: "2026-09-26",
  fileName: "home.pdf",
  mimeType: "application/pdf",
  byteSize: 32,
  sha256: "a".repeat(64),
  approvedForCustomerSharing: false,
  createdAt: "2026-09-26T00:00:00Z",
  downloadPath: "/api/v1/loan-workspace/library-documents/library-1/download",
};
afterEach(() => vi.unstubAllGlobals());

describe("stored library files", () => {
  it("uploads actual file bytes with a stable request and existing catalog ID", async () => {
    const bytes = "%PDF-1.4\nactual sample file bytes";
    const input = await prepareLibraryUpload(
      new File([bytes], "home.pdf", { type: "application/pdf" }),
      {
        commandId: "stable-request",
        documentId: "library-1",
        name: document.name,
        product: document.product,
        purpose: document.purpose,
      },
    );
    expect(atob(input.contentBase64)).toBe(bytes);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValueOnce(Response.json({ document }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadLibraryFile("token", input)).rejects.toThrow(
      "Retry the same request",
    );
    expect(await uploadLibraryFile("token", input)).toEqual(document);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      fetchMock.mock.calls[1]?.[1]?.body,
    );
    expect(
      JSON.parse(fetchMock.mock.calls[1]![1]!.body as string),
    ).toMatchObject({
      commandId: "stable-request",
      documentId: "library-1",
      contentBase64: btoa(bytes),
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      credentials: "omit",
      headers: { Authorization: "Bearer token" },
    });
  });
  it("rejects empty, oversized, and unsupported files before making an upload", async () => {
    const metadata = {
      commandId: "id",
      name: document.name,
      product: document.product,
      purpose: document.purpose,
    };
    for (const file of [
      new File([], "empty.pdf", { type: "application/pdf" }),
      new File([new Uint8Array(LIBRARY_MAX_BYTES + 1)], "big.pdf", {
        type: "application/pdf",
      }),
      new File(["word"], "file.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    ]) {
      await expect(prepareLibraryUpload(file, metadata)).rejects.toThrow();
    }
  });
  it("requires approval and customer purpose while ranking campaign files first", () => {
    const files = [
      document,
      {
        ...document,
        id: "team",
        purpose: "Agent reference" as const,
        approvedForCustomerSharing: true,
      },
      {
        ...document,
        id: "outside",
        name: "A brochure",
        approvedForCustomerSharing: true,
      },
      {
        ...document,
        id: "campaign",
        name: "Z checklist",
        approvedForCustomerSharing: true,
      },
    ];
    expect(
      eligibleLibraryFiles(files, ["campaign"]).map((file) => file.id),
    ).toEqual(["campaign", "outside"]);
  });
  it("pins approval to the actual file digest and rejects malformed library records", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          document: { ...document, approvedForCustomerSharing: true },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ documents: [{ ...document, byteSize: -1 }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await setLibraryApproval("token", document, true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/loan-workspace/library-documents/library-1/approval",
    );
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      approvedForCustomerSharing: true,
      expectedSha256: document.sha256,
    });
    await expect(loadLibraryFiles("token")).rejects.toThrow(
      "invalid library file",
    );
    expect(() =>
      parseLibraryFile({ ...document, approvedForCustomerSharing: "yes" }),
    ).toThrow();
  });
});
