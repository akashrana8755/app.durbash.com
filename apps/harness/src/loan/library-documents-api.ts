import { loanProducts, type LibraryDocument } from "./types";
import { WorkspaceRequestError } from "./workspace-store";

export const LIBRARY_MAX_BYTES = 10 * 1024 * 1024;
export const LIBRARY_ACCEPT = ".pdf,.png,.jpg,.jpeg,.txt";
export interface LibraryFile extends LibraryDocument {
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  approvedForCustomerSharing: boolean;
  createdAt: string;
  downloadPath: string;
}
export interface LibraryUpload {
  commandId: string;
  documentId?: string;
  name: string;
  product: LibraryDocument["product"];
  purpose: LibraryDocument["purpose"];
  fileName: string;
  mimeType: string;
  contentBase64: string;
}
const basePath = "/api/v1/loan-workspace/library-documents";
const mimeTypes = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "text/plain",
]);

export function parseLibraryFile(value: unknown): LibraryFile {
  const item = value as Partial<LibraryFile> | null;
  if (
    !item ||
    ![
      "id",
      "name",
      "size",
      "updatedAt",
      "fileName",
      "createdAt",
      "downloadPath",
    ].every((key) => typeof item[key as keyof LibraryFile] === "string") ||
    ![...loanProducts, "All products"].includes(item.product ?? "") ||
    !["Customer handout", "Agent reference"].includes(item.purpose ?? "") ||
    !mimeTypes.has(item.mimeType ?? "") ||
    !Number.isSafeInteger(item.byteSize) ||
    (item.byteSize ?? 0) < 1 ||
    (item.byteSize ?? Infinity) > LIBRARY_MAX_BYTES ||
    typeof item.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(item.sha256) ||
    typeof item.approvedForCustomerSharing !== "boolean"
  ) {
    throw new WorkspaceRequestError(
      502,
      "The server returned invalid library file details. Refresh the library before continuing.",
    );
  }
  return item as LibraryFile;
}

async function libraryRequest(
  token: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  if (!token)
    throw new WorkspaceRequestError(
      401,
      "Connect your workspace to use the document library.",
    );
  let response: Response;
  try {
    response = await fetch(`${basePath}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      signal: signal ?? AbortSignal.timeout(60000),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new WorkspaceRequestError(
      0,
      "The library request was not confirmed. Retry the same request to continue.",
    );
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new WorkspaceRequestError(
      response.status,
      response.status === 401
        ? "Your workspace session expired. Reconnect to use the library."
        : response.status === 413
          ? "Choose a file no larger than 10 MB."
          : (payload?.error?.message ??
            "The document request could not be completed. Refresh the library and retry."),
    );
  }
  return response;
}

export async function loadLibraryFiles(
  token: string,
  signal?: AbortSignal,
): Promise<LibraryFile[]> {
  const result = (await (
    await libraryRequest(token, "", undefined, signal)
  ).json()) as { documents?: unknown[] };
  if (!Array.isArray(result.documents))
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid library list.",
    );
  return result.documents.map(parseLibraryFile);
}
export async function uploadLibraryFile(
  token: string,
  input: LibraryUpload,
): Promise<LibraryFile> {
  const result = (await (await libraryRequest(token, "", input)).json()) as {
    document?: unknown;
  };
  return parseLibraryFile(result.document);
}
export async function setLibraryApproval(
  token: string,
  file: LibraryFile,
  approved: boolean,
): Promise<LibraryFile> {
  const result = (await (
    await libraryRequest(token, `/${encodeURIComponent(file.id)}/approval`, {
      approvedForCustomerSharing: approved,
      expectedSha256: file.sha256,
    })
  ).json()) as { document?: unknown };
  return parseLibraryFile(result.document);
}
export async function prepareLibraryUpload(
  file: File,
  metadata: Omit<LibraryUpload, "fileName" | "mimeType" | "contentBase64">,
): Promise<LibraryUpload> {
  if (file.size < 1 || file.size > LIBRARY_MAX_BYTES)
    throw new Error("Choose a non-empty file no larger than 10 MB.");
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  const mimeType =
    file.type ||
    (
      {
        pdf: "application/pdf",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        txt: "text/plain",
      } as Record<string, string>
    )[extension ?? ""] ||
    "";
  if (!mimeTypes.has(mimeType))
    throw new Error("Choose a PDF, PNG, JPG, or plain text file.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16384)
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
  return {
    ...metadata,
    fileName: file.name,
    mimeType,
    contentBase64: btoa(chunks.join("")),
  };
}
export async function downloadLibraryFile(
  token: string,
  id: string,
  fileName: string,
): Promise<void> {
  // Resolve the authenticated endpoint ourselves; never navigate a supplied file URL.
  const response = await libraryRequest(
    token,
    `/${encodeURIComponent(id)}/download`,
  );
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function eligibleLibraryFiles(
  files: LibraryFile[],
  documentIds: readonly string[],
): LibraryFile[] {
  return files
    .filter(
      (file) =>
        file.purpose === "Customer handout" && file.approvedForCustomerSharing,
    )
    .sort(
      (left, right) =>
        Number(documentIds.includes(right.id)) -
          Number(documentIds.includes(left.id)) ||
        left.name.localeCompare(right.name),
    );
}
