import { localWhapBaseUrl } from "../loan-whatsapp/config.js";
import {
  MAX_LOAN_ATTACHMENT_BYTES,
  type LoanMediaProvider,
} from "./contracts.js";

/** Local simulator bridge only. Never follows user URLs or provider redirects. */
export class LocalWhapMediaProvider implements LoanMediaProvider {
  private readonly origin: string;
  constructor(
    origin: string,
    private readonly accountIds: readonly string[],
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.origin = localWhapBaseUrl(origin);
  }
  async download(input: {
    accountId: string;
    sender: string;
    mediaId: string;
  }): Promise<Uint8Array> {
    if (
      !this.accountIds.includes(input.accountId) ||
      !/^[1-9]\d{7,14}$/u.test(input.sender) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(
        input.mediaId,
      )
    )
      throw new Error("ATTACHMENT_MEDIA_ID_INVALID");
    const query = new URLSearchParams({
      from: input.sender,
      to: input.accountId,
    });
    const response = await this.fetchImpl(
      `${this.origin}/api/attachments/${input.mediaId}?${query.toString()}`,
      { redirect: "error", signal: AbortSignal.timeout(10_000) },
    );
    if (
      !response.ok ||
      !response.body ||
      Number(response.headers.get("content-length")) > MAX_LOAN_ATTACHMENT_BYTES
    ) {
      await response.body?.cancel();
      throw new Error("ATTACHMENT_DOWNLOAD_FAILED");
    }
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_LOAN_ATTACHMENT_BYTES) {
          await reader.cancel();
          throw new Error("ATTACHMENT_SIZE_INVALID");
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
}
