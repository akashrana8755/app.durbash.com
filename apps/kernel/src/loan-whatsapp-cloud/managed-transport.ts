import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import type { ActorContext, TenantUnitOfWork } from "@durbash/shared";
import type { LoanResponseSender } from "../loan-response/contracts.js";
import type { LoanMediaProvider } from "../loan-documents/contracts.js";
import type { LoanWhatsappCloudRuntime } from "./contracts.js";
import { createCloudWhatsappAdapter } from "./adapter.js";
import { campaignMessagingAccount, cloudRoutingFailure } from "./routing.js";

/** Exact account identity travels with every persisted send; never fall back between providers. */
export function createManagedWhatsappTransport(input: {
  unitOfWork: TenantUnitOfWork;
  actor: () => Promise<ActorContext>;
  connection: () => Promise<LoanWhatsappCloudRuntime | undefined>;
  allowLive: boolean;
  whap?: {
    accountId: string;
    sender: LoanResponseSender;
    media?: LoanMediaProvider;
  };
  fetchImpl?: typeof fetch;
}): LoanResponseSender & LoanMediaProvider {
  async function connection(accountId: string) {
    const current = await input.connection();
    if (
      !input.allowLive ||
      !current?.enabled ||
      current.accountId !== accountId
    )
      throw cloudRoutingFailure("WHATSAPP_CLOUD_DISABLED");
    return current;
  }
  async function recipient(
    accountId: string,
    phone: string,
    requireWindow: boolean,
  ) {
    const actor = await input.actor();
    await input.unitOfWork.withActor(actor, async (scope) => {
      const result = await sql<{
        campaign_id: string;
        recent: boolean;
      }>`SELECT b.campaign_id,EXISTS(SELECT 1 FROM loan.whatsapp_admissions a JOIN loan.messages m ON m.workspace_id=a.workspace_id AND m.id=a.inbound_message_id WHERE a.workspace_id=c.workspace_id AND a.contact_id=c.id AND a.account_id=${accountId} AND m.occurred_at>clock_timestamp()-interval '24 hours' AND m.occurred_at<=clock_timestamp()+interval '5 minutes') AS recent FROM loan.contacts c JOIN loan.whatsapp_bindings b ON b.workspace_id=c.workspace_id AND b.contact_id=c.id WHERE c.workspace_id=${scope.workspaceId}::uuid AND b.active AND (regexp_replace(c.phone,'[^0-9]','','g')=${phone} OR ('91'||regexp_replace(c.phone,'[^0-9]','','g')=${phone} AND length(regexp_replace(c.phone,'[^0-9]','','g'))=10)) LIMIT 2`.execute(
        tenantDatabase(scope),
      );
      if (result.rows.length !== 1)
        throw cloudRoutingFailure("WHATSAPP_CONNECTION_MISMATCH");
      const row = result.rows[0]!;
      if (
        (await campaignMessagingAccount(
          scope,
          row.campaign_id,
          input.whap?.accountId,
        )) !== accountId
      )
        throw cloudRoutingFailure("WHATSAPP_CONNECTION_MISMATCH");
      if (requireWindow && !row.recent)
        throw cloudRoutingFailure("WHATSAPP_TEMPLATE_REQUIRED");
    });
  }
  const adapter = (credentials: LoanWhatsappCloudRuntime) =>
    createCloudWhatsappAdapter(credentials, input.fetchImpl);
  return {
    async sendText(message) {
      await recipient(
        message.accountId,
        message.recipient,
        message.accountId.startsWith("meta:"),
      );
      if (input.whap && message.accountId === input.whap.accountId)
        return input.whap.sender.sendText(message);
      return adapter(await connection(message.accountId)).sendText(message);
    },
    async sendDocument(message) {
      await recipient(
        message.accountId,
        message.recipient,
        message.accountId.startsWith("meta:"),
      );
      if (input.whap && message.accountId === input.whap.accountId) {
        if (!input.whap.sender.sendDocument)
          throw cloudRoutingFailure("DOCUMENT_TRANSPORT_UNAVAILABLE");
        return input.whap.sender.sendDocument(message);
      }
      return adapter(await connection(message.accountId)).sendDocument(message);
    },
    async sendTemplate(message) {
      await recipient(message.accountId, message.recipient, false);
      const cloud = adapter(await connection(message.accountId));
      return cloud.sendResolvedTemplate({
        recipient: message.recipient,
        resolve: (templates) => {
          const languages: Record<string, string[]> = {
            English: ["en", "en_US", "en_GB"],
            Hindi: ["hi"],
            Marathi: ["mr"],
            Tamil: ["ta"],
            Telugu: ["te"],
            Kannada: ["kn"],
            Bengali: ["bn"],
            Gujarati: ["gu"],
            Malayalam: ["ml"],
            Punjabi: ["pa"],
          };
          const candidates = templates.filter(
            (t) =>
              t.name === message.template.name &&
              (t.language === message.template.language ||
                languages[message.template.language]?.includes(t.language)),
          );
          if (candidates.length !== 1)
            throw cloudRoutingFailure("WHATSAPP_APPROVED_TEMPLATE_REQUIRED");
          const template = candidates[0]!;
          const body = template.components.find((c) => c["type"] === "BODY");
          // Only body text templates are supported by the app editor. Never omit provider-required components.
          if (
            !body ||
            body["text"] !== message.template.body ||
            template.components.some((c) => c["type"] !== "BODY")
          )
            throw cloudRoutingFailure("WHATSAPP_TEMPLATE_DEFINITION_MISMATCH");
          const names = [
            ...new Set(
              [
                ...message.template.body.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g),
              ].map((m) => m[1]!),
            ),
          ];
          if (names.some((name) => name !== "name" && name !== "loan_type"))
            throw cloudRoutingFailure("WHATSAPP_TEMPLATE_VARIABLE_UNSUPPORTED");
          return {
            template: { name: template.name, language: template.language },
            parameters: names.map((name) => ({
              text: message.variables[name as "name" | "loan_type"],
              parameterName: name,
            })),
          };
        },
      });
    },
    async download(message) {
      if (input.whap && message.accountId === input.whap.accountId) {
        if (!input.whap.media)
          throw cloudRoutingFailure("DOCUMENT_TRANSPORT_UNAVAILABLE");
        return input.whap.media.download(message);
      }
      const cloud = adapter(await connection(message.accountId));
      return (await cloud.downloadMedia({ mediaId: message.mediaId })).bytes;
    },
  };
}
