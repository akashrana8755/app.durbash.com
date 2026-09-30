import type { LoanResponseSender } from "../loan-response/contracts.js";
import type { LoanMediaProvider } from "../loan-documents/contracts.js";
import { cloudRoutingFailure } from "../loan-whatsapp-cloud/routing.js";

type Transport = LoanResponseSender & LoanMediaProvider;

/** A persisted simulator account can never fall through to a real provider. */
export function withHostedSimulatorTransport(
  simulator: Transport,
  base?: Transport,
): Transport {
  function select(accountId: string): Transport {
    if (accountId.startsWith("simulator:")) return simulator;
    if (!base) throw cloudRoutingFailure("WHATSAPP_CONNECTION_MISMATCH");
    return base;
  }
  return {
    sendText: async (message) => select(message.accountId).sendText(message),
    async sendDocument(message) {
      const transport = select(message.accountId);
      if (!transport.sendDocument)
        throw cloudRoutingFailure("DOCUMENT_TRANSPORT_UNAVAILABLE");
      return transport.sendDocument(message);
    },
    async sendTemplate(message) {
      const transport = select(message.accountId);
      if (!transport.sendTemplate)
        throw cloudRoutingFailure("TEMPLATE_TRANSPORT_UNAVAILABLE");
      return transport.sendTemplate(message);
    },
    download: async (message) => select(message.accountId).download(message),
  };
}
