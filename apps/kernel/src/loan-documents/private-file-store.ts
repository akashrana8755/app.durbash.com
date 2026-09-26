import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, lstat, open, realpath, link, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  MAX_LOAN_ATTACHMENT_BYTES,
  type LoanPrivateFileStore,
} from "./contracts.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
/** Explicit private directory; never exposed by the static web server. */
export class LocalLoanPrivateFileStore implements LoanPrivateFileStore {
  private readonly root: string;
  constructor(directory: string) {
    if (
      !isAbsolute(directory) ||
      /(?:^|\/)(?:public|static)(?:\/|$)/u.test(directory)
    )
      throw new Error(
        "Loan files require an absolute private directory outside public/static",
      );
    this.root = resolve(directory);
  }
  private async directory(workspaceId: string): Promise<string> {
    if (!uuid.test(workspaceId))
      throw new Error("Invalid attachment workspace");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootInfo = await lstat(this.root);
    if (
      rootInfo.isSymbolicLink() ||
      !rootInfo.isDirectory() ||
      (rootInfo.mode & 0o077) !== 0 ||
      (await realpath(this.root)) !== this.root
    )
      throw new Error(
        "Loan file directory must be private and cannot use symlinks",
      );
    const directory = join(this.root, workspaceId);
    await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
    });
    const info = await lstat(directory);
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      (info.mode & 0o077) !== 0
    )
      throw new Error("Invalid private workspace directory");
    return directory;
  }
  async put(workspaceId: string, attachmentId: string, bytes: Uint8Array) {
    if (
      !uuid.test(attachmentId) ||
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_LOAN_ATTACHMENT_BYTES
    )
      throw new Error("Invalid private attachment");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const key = `${attachmentId}-${sha256}.bin`;
    const directory = await this.directory(workspaceId);
    const temporary = join(directory, `${attachmentId}-${randomUUID()}.tmp`);
    let file;
    try {
      file = await open(
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      file = undefined;
      // Publishing a complete private inode is atomic; a crash cannot expose a partial file.
      await link(temporary, join(directory, key));
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
      const existing = await this.read(workspaceId, key);
      if (createHash("sha256").update(existing).digest("hex") !== sha256)
        throw new Error("Private attachment digest mismatch", { cause: error });
    } finally {
      await file?.close();
      await unlink(temporary).catch(() => {});
    }
    return { key, sha256, byteSize: bytes.byteLength };
  }
  async read(workspaceId: string, key: string): Promise<Uint8Array> {
    if (!/^[a-f0-9-]{36}-[a-f0-9]{64}\.bin$/u.test(key))
      throw new Error("Invalid storage key");
    const file = await open(
      join(await this.directory(workspaceId), key),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.size < 1 ||
        info.size > MAX_LOAN_ATTACHMENT_BYTES ||
        (info.mode & 0o077) !== 0
      )
        throw new Error("Invalid private attachment file");
      return await file.readFile();
    } finally {
      await file.close();
    }
  }
}

export function validateLoanAttachmentBytes(
  bytes: Uint8Array,
  mimeType: string,
  expectedDigest?: string | null,
): void {
  if (!bytes.byteLength || bytes.byteLength > MAX_LOAN_ATTACHMENT_BYTES)
    throw new Error("ATTACHMENT_SIZE_INVALID");
  const data = Buffer.from(bytes);
  const valid =
    mimeType === "application/pdf"
      ? data.subarray(0, 5).toString("ascii") === "%PDF-" &&
        data.subarray(-1024).includes(Buffer.from("%%EOF"))
      : mimeType === "image/png"
        ? data
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
          data.subarray(-12).includes(Buffer.from("IEND"))
        : mimeType === "image/jpeg"
          ? data[0] === 255 &&
            data[1] === 216 &&
            data[2] === 255 &&
            data[data.length - 2] === 255 &&
            data[data.length - 1] === 217
          : false;
  if (!valid) throw new Error("ATTACHMENT_TYPE_INVALID");
  if (expectedDigest) {
    const expected = /^[a-f0-9]{64}$/iu.test(expectedDigest)
      ? expectedDigest.toLowerCase()
      : Buffer.from(expectedDigest, "base64").toString("hex");
    if (createHash("sha256").update(bytes).digest("hex") !== expected)
      throw new Error("ATTACHMENT_DIGEST_MISMATCH");
  }
}
