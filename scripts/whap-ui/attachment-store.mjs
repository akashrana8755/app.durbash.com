import {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
  readdir,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";

const ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export class AttachmentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createAttachmentStore(directory) {
  const records = new Map();
  let totalBytes = 0;
  let uploading = 0;
  const ready = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const name of await readdir(directory)) {
      const id = name.replace(/\.json$/, "");
      if (!name.endsWith(".json") || !ID_PATTERN.test(id)) continue;
      try {
        const entry = JSON.parse(await readFile(join(directory, name), "utf8"));
        const info = await stat(join(directory, `${id}.bin`));
        if (
          entry.id !== id ||
          !/^[1-9]\d{7,14}$/.test(entry.from) ||
          !/^[a-zA-Z0-9_+.-]{1,100}$/.test(entry.to) ||
          typeof entry.name !== "string" ||
          typeof entry.mimeType !== "string" ||
          !info.isFile() ||
          info.size > MAX_FILE_BYTES ||
          entry.size !== info.size ||
          (entry.caption !== null && typeof entry.caption !== "string")
        )
          continue;
        records.set(id, entry);
        totalBytes += info.size;
      } catch {
        /* Incomplete writes are not exposed as downloadable attachments. */
      }
    }
  })();

  // Surface storage failures on attachment requests without crashing text chat.
  ready.catch(() => {});

  function details(entry) {
    return {
      id: entry.id,
      name: entry.name,
      size: entry.size,
      mimeType: entry.mimeType,
      url: `/api/attachments/${entry.id}?${new URLSearchParams({ from: entry.from, to: entry.to })}`,
    };
  }
  async function metadata(entry) {
    const temporary = join(directory, `${entry.id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(entry), {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, join(directory, `${entry.id}.json`));
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  async function get(pair, id) {
    await ready;
    const entry =
      typeof id === "string" && ID_PATTERN.test(id) ? records.get(id) : null;
    if (!entry || entry.from !== pair.from || entry.to !== pair.to)
      throw new AttachmentError(404, "Attachment not found for this customer.");
    return entry;
  }

  return {
    async receiveBusinessDocument({
      id,
      pair,
      fileName,
      mimeType,
      bytes,
      caption,
    }) {
      await ready;
      if (
        !ID_PATTERN.test(id) ||
        typeof fileName !== "string" ||
        !fileName.trim() ||
        fileName.length > 180 ||
        /[\\/\p{Cc}]/u.test(fileName) ||
        typeof mimeType !== "string" ||
        mimeType.length > 120 ||
        !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mimeType) ||
        typeof caption !== "string" ||
        caption.length > 1024 ||
        !(bytes instanceof Uint8Array) ||
        !bytes.byteLength ||
        bytes.byteLength > MAX_FILE_BYTES
      )
        throw new AttachmentError(400, "Invalid business document.");
      const digest = createHash("sha256").update(bytes).digest("hex");
      const prior = records.get(id);
      if (prior) {
        if (
          !prior.business ||
          prior.from !== pair.from ||
          prior.to !== pair.to ||
          prior.name !== fileName ||
          prior.mimeType !== mimeType ||
          prior.caption !== caption ||
          prior.digest !== digest
        )
          throw new AttachmentError(
            409,
            "Document delivery identity was reused.",
          );
        return { providerMessageId: `wamid.whap-ui.business.${id}` };
      }
      if (uploading >= 4)
        throw new AttachmentError(
          429,
          "Other files are uploading. Retry shortly.",
        );
      if (totalBytes + (uploading + 1) * MAX_FILE_BYTES > MAX_TOTAL_BYTES)
        throw new AttachmentError(
          413,
          "Local attachment storage is full (100 MB).",
        );
      const entry = {
        id,
        ...pair,
        name: fileName,
        mimeType,
        size: bytes.byteLength,
        caption,
        digest,
        business: true,
        native: true,
        sent: true,
        createdAt: new Date().toISOString(),
      };
      const path = join(directory, `${id}.bin`);
      uploading += 1;
      try {
        await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
        try {
          await metadata(entry);
        } catch (error) {
          await unlink(path).catch(() => {});
          throw error;
        }
        records.set(id, entry);
        totalBytes += bytes.byteLength;
        return { providerMessageId: `wamid.whap-ui.business.${id}` };
      } finally {
        uploading -= 1;
      }
    },
    async upload(request, pair) {
      await ready;
      let filename;
      try {
        filename = decodeURIComponent(request.headers["x-file-name"] || "");
      } catch {
        throw new AttachmentError(400, "The filename is invalid.");
      }
      filename = filename
        .split(/[\\/]/)
        .at(-1)
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim();
      if (
        !filename ||
        filename === "." ||
        filename === ".." ||
        filename.length > 180
      )
        throw new AttachmentError(
          400,
          "Choose a file with a name up to 180 characters.",
        );
      const givenType =
        request.headers["x-file-type"] || "application/octet-stream";
      const mimeType =
        /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(givenType) &&
        givenType.length <= 120
          ? givenType
          : "application/octet-stream";
      if (Number(request.headers["content-length"]) > MAX_FILE_BYTES)
        throw new AttachmentError(413, "Choose a file no larger than 10 MB.");
      if (uploading >= 4)
        throw new AttachmentError(
          429,
          "Other files are uploading. Please retry shortly.",
        );
      if (totalBytes + (uploading + 1) * MAX_FILE_BYTES > MAX_TOTAL_BYTES)
        throw new AttachmentError(
          413,
          "Local attachment storage is full (100 MB).",
        );
      uploading += 1;
      const id = randomUUID();
      const path = join(directory, `${id}.bin`);
      let created = false;
      try {
        let size = 0;
        const chunks = [];
        for await (const chunk of request.iterator({
          destroyOnReturn: false,
        })) {
          size += chunk.length;
          if (size > MAX_FILE_BYTES)
            throw new AttachmentError(
              413,
              "Choose a file no larger than 10 MB.",
            );
          chunks.push(chunk);
        }
        if (!size)
          throw new AttachmentError(400, "The selected file is empty.");
        const entry = {
          id,
          ...pair,
          name: filename,
          mimeType,
          size,
          caption: null,
          sent: false,
          createdAt: new Date().toISOString(),
        };
        await writeFile(path, Buffer.concat(chunks), {
          mode: 0o600,
          flag: "wx",
        });
        created = true;
        await metadata(entry);
        records.set(id, entry);
        totalBytes += size;
        return details(entry);
      } catch (error) {
        if (created) await unlink(path).catch(() => {});
        throw error;
      } finally {
        uploading -= 1;
      }
    },
    async download(pair, id) {
      const entry = await get(pair, id);
      return {
        attachment: details(entry),
        data: await readFile(join(directory, `${entry.id}.bin`)),
      };
    },
    async prepareSend(pair, id, caption) {
      const entry = await get(pair, id);
      if (entry.caption !== null && entry.caption !== caption)
        throw new AttachmentError(
          409,
          "This file was already submitted with a different caption. Attach it again to send a new message.",
        );
      if (entry.caption === null) {
        const next = { ...entry, caption };
        await metadata(next);
        records.set(id, next);
        return {
          attachment: details(next),
          sent: next.sent,
          occurredAt: next.createdAt,
        };
      }
      return {
        attachment: details(entry),
        sent: entry.sent,
        occurredAt: entry.createdAt,
      };
    },
    async markSent(pair, id, native = false) {
      const entry = await get(pair, id);
      const next = { ...entry, sent: true, native };
      await metadata(next);
      records.set(id, next);
    },
    async enrich(pair, messages) {
      await ready;
      const combined = [...messages];
      for (const entry of records.values()) {
        const id = `wamid.whap-ui.${entry.business ? "business" : "file"}.${entry.id}`;
        if (
          entry.native &&
          entry.sent &&
          entry.from === pair.from &&
          entry.to === pair.to &&
          !combined.some((message) => message.id === id)
        )
          combined.push({
            id,
            from: entry.business ? entry.to : entry.from,
            to: entry.business ? entry.from : entry.to,
            text: entry.caption,
            timestamp: entry.createdAt,
            direction: entry.business ? "sent" : "received",
          });
      }
      combined.sort(
        (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
      );
      return combined.map((message) => {
        const prefix =
          typeof message.id === "string" &&
          message.id.startsWith("wamid.whap-ui.business.")
            ? "wamid.whap-ui.business."
            : "wamid.whap-ui.file.";
        const entry =
          typeof message.id === "string" && message.id.startsWith(prefix)
            ? records.get(message.id.slice(prefix.length))
            : null;
        if (
          !entry ||
          entry.from !== pair.from ||
          entry.to !== pair.to ||
          entry.caption === null ||
          message.direction !== (entry.business ? "sent" : "received") ||
          String(message.from).replace(/^\+/, "") !==
            (entry.business ? entry.to : entry.from) ||
          String(message.to).replace(/^\+/, "") !==
            (entry.business ? entry.from : entry.to)
        )
          return message;
        return { ...message, text: entry.caption, attachment: details(entry) };
      });
    },
  };
}
