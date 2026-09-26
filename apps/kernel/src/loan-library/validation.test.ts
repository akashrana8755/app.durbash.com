import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_LIBRARY_FILE_BYTES,
  type UploadLibraryDocument,
} from "./contracts.js";
import { decodeLibraryUpload, validateLibraryBytes } from "./validation.js";

const pdf = Buffer.from("%PDF-1.4\nShared checklist\n%%EOF");
const input = (): UploadLibraryDocument => ({
  commandId: randomUUID(),
  name: "Checklist",
  product: "Home loan",
  purpose: "Customer handout",
  fileName: "checklist.pdf",
  mimeType: "application/pdf",
  contentBase64: pdf.toString("base64"),
});
describe("shared library file validation", () => {
  it("validates bytes and provides stable content identity without interpreting file contents", () => {
    const upload = input();
    const decoded = decodeLibraryUpload(upload);
    expect(decoded.document.id).toBe(upload.commandId);
    expect(decoded.bytes).toEqual(pdf);
    expect(decodeLibraryUpload(upload).fingerprint).toBe(decoded.fingerprint);
    expect(() =>
      validateLibraryBytes(
        pdf,
        "application/pdf",
        "checklist.pdf",
        decoded.sha256,
      ),
    ).not.toThrow();
    expect(() =>
      validateLibraryBytes(
        pdf,
        "application/pdf",
        "checklist.pdf",
        "a".repeat(64),
      ),
    ).toThrow();
  });
  it.each([
    "../checklist.pdf",
    "folder/checklist.pdf",
    "folder\\checklist.pdf",
    "evil\n.pdf",
    "checklist.html",
  ])("rejects unsafe or mismatched filename %s", (fileName) => {
    expect(() => decodeLibraryUpload({ ...input(), fileName })).toThrow();
  });
  it("rejects mislabeled, truncated, empty and oversized files", () => {
    expect(() =>
      decodeLibraryUpload({
        ...input(),
        contentBase64: Buffer.from("<script>alert(1)</script>").toString(
          "base64",
        ),
      }),
    ).toThrow();
    expect(() =>
      validateLibraryBytes(Buffer.from("%PDF-1.4"), "application/pdf", "a.pdf"),
    ).toThrow();
    expect(() =>
      validateLibraryBytes(Buffer.alloc(0), "application/pdf", "a.pdf"),
    ).toThrow();
    expect(() =>
      validateLibraryBytes(
        Buffer.alloc(MAX_LIBRARY_FILE_BYTES + 1),
        "text/plain",
        "a.txt",
      ),
    ).toThrow();
    expect(() =>
      decodeLibraryUpload({
        ...input(),
        contentBase64: `${pdf.toString("base64")}\n`,
      }),
    ).toThrow();
  });
  it("accepts UTF-8 text and rejects binary data disguised as text", () => {
    expect(() =>
      validateLibraryBytes(
        Buffer.from("दस्तावेज़ सूची\nProof of income"),
        "text/plain",
        "checklist.txt",
      ),
    ).not.toThrow();
    expect(() =>
      validateLibraryBytes(Buffer.from([0, 1, 2]), "text/plain", "binary.txt"),
    ).toThrow();
    expect(() =>
      validateLibraryBytes(
        Buffer.from([255, 254]),
        "text/plain",
        "invalid.txt",
      ),
    ).toThrow();
  });
});
