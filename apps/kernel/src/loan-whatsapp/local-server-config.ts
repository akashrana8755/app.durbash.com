import {
  loadLoanServerConfig,
  type LoanServerConfig,
} from "../loan-server/config.js";
import {
  loadLoanWhatsappConfig,
  localWhapBaseUrl,
  type LoanWhatsappConfig,
} from "./config.js";
import { isAbsolute } from "node:path";
import {
  loadLoanDocumentExtractionConfig,
  type LoanDocumentExtractionConfig,
} from "../loan-documents/extraction-config.js";
import {
  loadLoanResponseModelConfig,
  type LoanResponseModelConfig,
} from "../loan-response/model.js";

export interface LocalLoanWhatsappServerConfig {
  readonly server: LoanServerConfig;
  readonly whatsapp: LoanWhatsappConfig;
  readonly response?: LoanResponseModelConfig;
  readonly extraction?: LoanDocumentExtractionConfig;
  readonly documents?: {
    readonly storageDirectory: string;
    readonly mediaBaseUrl: string;
  };
}

/** Separate local entrypoint configuration; never used by the production entrypoint. */
export function loadLocalLoanWhatsappServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): LocalLoanWhatsappServerConfig {
  if (env["NODE_ENV"] !== "development" && env["NODE_ENV"] !== "test") {
    throw new Error(
      "The local Whap server requires NODE_ENV=development or test",
    );
  }
  if (
    env["HOST"] !== undefined &&
    !["127.0.0.1", "::1"].includes(env["HOST"])
  ) {
    throw new Error("The local Whap server must bind to loopback");
  }
  let database: URL;
  try {
    database = new URL(env["DATABASE_URL"] ?? "");
  } catch {
    throw new Error("The local Whap server requires a local PostgreSQL URL");
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname)) {
    throw new Error(
      "The local Whap server requires a loopback PostgreSQL database",
    );
  }
  const whatsapp = loadLoanWhatsappConfig(env);
  if (!whatsapp)
    throw new Error(
      "The local Whap server requires LOAN_WHATSAPP_ENABLED=true",
    );
  // Reuse the existing strict credential, role, expiry and port validator, after
  // independently attesting this distinct local-only invocation. No env mutation.
  const server = loadLoanServerConfig(
    { ...env, NODE_ENV: "production", HOST: env["HOST"] ?? "127.0.0.1" },
    now,
  );
  if (
    whatsapp.accounts.some(
      (account) => account.workspaceId !== server.workspaceId,
    )
  ) {
    throw new Error(
      "Every Whap receiving account must belong to the configured loan workspace",
    );
  }
  const response = loadLoanResponseModelConfig(env);
  const directory = env["LOAN_DOCUMENT_STORAGE_DIR"],
    media = env["WHAP_MEDIA_BASE_URL"];
  const extraction = loadLoanDocumentExtractionConfig(env);
  if (extraction !== undefined && directory === undefined)
    throw new Error(
      "Document extraction requires configured private chat file storage",
    );
  if ((directory === undefined) !== (media === undefined))
    throw new Error(
      "Configure both LOAN_DOCUMENT_STORAGE_DIR and WHAP_MEDIA_BASE_URL for chat files",
    );
  if (
    directory !== undefined &&
    (!isAbsolute(directory) ||
      /(?:^|\/)(?:public|static)(?:\/|$)/u.test(directory))
  )
    throw new Error(
      "LOAN_DOCUMENT_STORAGE_DIR must be an absolute private path",
    );
  return Object.freeze({
    server,
    whatsapp,
    ...(response === undefined ? {} : { response }),
    ...(extraction === undefined ? {} : { extraction }),
    ...(directory === undefined || media === undefined
      ? {}
      : {
          documents: {
            storageDirectory: directory,
            mediaBaseUrl: localWhapBaseUrl(media),
          },
        }),
  });
}
