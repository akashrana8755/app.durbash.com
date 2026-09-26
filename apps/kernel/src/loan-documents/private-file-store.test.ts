import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalLoanPrivateFileStore,
  validateLoanAttachmentBytes,
} from "./private-file-store.js";
import { LocalWhapMediaProvider } from "./local-media-provider.js";

const directories: string[] = [];
const pdf = Buffer.from("%PDF-1.4\nSynthetic loan document\n%%EOF");
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function directory() {
  const path = await mkdtemp("/private/tmp/loan-files-test-");
  directories.push(path);
  return path;
}

describe("private customer document storage", () => {
  it("stores bytes privately, isolates workspaces, and replays idempotently", async () => {
    const root = await directory();
    const store = new LocalLoanPrivateFileStore(root);
    const workspace = randomUUID();
    const id = randomUUID();
    const first = await store.put(workspace, id, pdf);
    expect(await store.put(workspace, id, pdf)).toEqual(first);
    expect(
      await Promise.all([
        store.put(workspace, id, pdf),
        store.put(workspace, id, pdf),
      ]),
    ).toEqual([first, first]);
    expect(await store.read(workspace, first.key)).toEqual(pdf);
    expect((await lstat(join(root, workspace))).mode & 0o777).toBe(0o700);
    expect((await lstat(join(root, workspace, first.key))).mode & 0o777).toBe(
      0o600,
    );
    await expect(store.read(randomUUID(), first.key)).rejects.toThrow();
    await expect(store.read(workspace, "../secret")).rejects.toThrow(
      "Invalid storage key",
    );
    expect(() => new LocalLoanPrivateFileStore("./public")).toThrow();
    expect(
      () => new LocalLoanPrivateFileStore("/private/tmp/public/files"),
    ).toThrow();
  });
  it("rejects permissive or symlink directories instead of exposing files", async () => {
    const root = await directory();
    await chmod(root, 0o755);
    await expect(
      new LocalLoanPrivateFileStore(root).put(randomUUID(), randomUUID(), pdf),
    ).rejects.toThrow("private");
    const parent = await directory();
    const linked = join(parent, "link");
    await symlink(root, linked);
    await expect(
      new LocalLoanPrivateFileStore(linked).put(
        randomUUID(),
        randomUUID(),
        pdf,
      ),
    ).rejects.toThrow("symlinks");
  });
  it("checks type signatures, truncation, size and provider digest", () => {
    const digest = createHash("sha256").update(pdf).digest("base64");
    expect(() =>
      validateLoanAttachmentBytes(pdf, "application/pdf", digest),
    ).not.toThrow();
    expect(() => validateLoanAttachmentBytes(pdf, "image/png")).toThrow(
      "TYPE_INVALID",
    );
    expect(() =>
      validateLoanAttachmentBytes(Buffer.from("%PDF-1.4"), "application/pdf"),
    ).toThrow("TYPE_INVALID");
    expect(() =>
      validateLoanAttachmentBytes(pdf, "application/pdf", "0".repeat(64)),
    ).toThrow("DIGEST_MISMATCH");
    expect(() =>
      validateLoanAttachmentBytes(
        new Uint8Array(10 * 1024 * 1024 + 1),
        "application/pdf",
      ),
    ).toThrow("SIZE_INVALID");
  });
  it("constructs the allowlisted media URL rather than following message URLs", async () => {
    const id = randomUUID();
    const seen: string[] = [];
    const provider = new LocalWhapMediaProvider(
      "http://127.0.0.1:3311",
      ["local-account"],
      async (url, options) => {
        seen.push(
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.href
              : url.url,
        );
        expect(options?.redirect).toBe("error");
        return new Response(pdf);
      },
    );
    expect(
      await provider.download({
        accountId: "local-account",
        sender: "919000000001",
        mediaId: id,
      }),
    ).toEqual(pdf);
    expect(seen).toEqual([
      `http://127.0.0.1:3311/api/attachments/${id}?from=919000000001&to=local-account`,
    ]);
    await expect(
      provider.download({
        accountId: "other",
        sender: "919000000001",
        mediaId: id,
      }),
    ).rejects.toThrow("MEDIA_ID_INVALID");
    await expect(
      provider.download({
        accountId: "local-account",
        sender: "919000000001",
        mediaId: "http://example.com/private",
      }),
    ).rejects.toThrow("MEDIA_ID_INVALID");
    expect(
      () => new LocalWhapMediaProvider("https://example.com", []),
    ).toThrow();
  });
  it("bounds chunked media responses even without Content-Length", async () => {
    const provider = new LocalWhapMediaProvider(
      "http://127.0.0.1:3311",
      ["local-account"],
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1));
              controller.close();
            },
          }),
        ),
    );
    await expect(
      provider.download({
        accountId: "local-account",
        sender: "919000000001",
        mediaId: randomUUID(),
      }),
    ).rejects.toThrow("SIZE_INVALID");
  });
});
