# Whap browser chat

A small, dependency-free browser interface for the local Whap simulator. Choose a customer in the sidebar to act as that customer. Each customer/account pair has its own history, draft, and sending/error state. Add a customer with **New customer**; adding an existing number/account opens its saved chat instead of creating a duplicate. Customer messages appear on the right; business replies appear on the left. History refreshes every two seconds.

With Whap already running on port 3310, run from the repository root:

```sh
pnpm dev:whap-ui
```

Open **http://127.0.0.1:3311**. New browser sessions start with an empty customer list. Use **New customer** to add a fictional customer already present in Durbash, using receiving account `whap-account` when configured. **Back up and clear customers** downloads the browser list and drafts before clearing them; it does not delete server history or repopulate demo customers. Your previous single-chat selection is preserved when upgrading. Names, customer list, selection, and drafts are saved in this browser; history is loaded from Whap when selecting a customer. Switching customers while sending is supported: a pending response only updates its originating chat, and newer drafts are preserved. Adding a number here does not create a customer in Durbash. Use the receiving account configured in `WHAP_ACCOUNTS_JSON` and a customer phone that exists in the local workspace.

Use the paperclip to attach one file up to 10 MiB (10,485,760 bytes), optionally add a caption up to 3,000 characters, and send. A file stays with its selected customer when switching chats. Failed sends keep the file and caption for retry. Pending files remain in browser memory and must be reselected after refreshing; text drafts still persist.

Uploads store actual file bytes on the local chat server. Sent files appear as downloadable cards. The default standalone mode retains the original text notice behavior. To attach documents to Durbash leads, enable the **native media bridge** below. The pinned upstream Whap simulator only emits text, so this explicit local bridge signs a WhatsApp-shaped PDF/image webhook directly to Durbash. It never sends a second text webhook for the same file.

Configure the UI server with `WHAP_MEDIA_WEBHOOK_URL=http://127.0.0.1:3319/webhooks/loan-whatsapp/whap` and `WHAP_MEDIA_WEBHOOK_SECRET` matching the local Durbash webhook secret. Keep this secret in the server environment; it is never sent to the browser. Configure Durbash's media provider to use the explicit UI origin `http://127.0.0.1:3311`, and its private document storage outside any public directory. Only PDF, JPEG and PNG are accepted by the native bridge; each file is limited to 10 MiB. Durbash checks content signatures and the signed SHA-256 before marking the file received.

To receive documents sent from Durbash's Library, also set `WHAP_DOCUMENT_BASE_URL=http://127.0.0.1:3311` in the Durbash backend environment. The backend sends actual bytes to the UI server's signed `/internal/business-documents` endpoint using the same server-only webhook secret. The endpoint verifies the signature and a five-minute timestamp window, stores the file privately, and returns a stable simulator message ID. Business document cards and their downloads survive a UI restart with the same upload directory; text history continues to come from the upstream simulator. This is a local document transport, with no public file URLs or real WhatsApp delivery. An uncertain backend attempt remains `UNKNOWN` for reconciliation instead of being resent automatically.

Durbash pins the attachment to the campaign lead admitted with its source message. A later campaign switch does not retarget a file in flight. Missing/ambiguous scope leaves the file pending assignment; receipt is separate from verification. The current implementation does not claim OCR or document verification. Private customer documents are separate from campaign knowledge/RAG.

Downloads are bound to the customer/account pair, use opaque IDs, and force attachment disposition. Uploads and metadata are stored with private filesystem permissions in an OS temporary directory (`durbash-whap-ui-uploads/<simulator-origin-hash>`). Files survive UI server restarts until that directory is removed by the OS or operator. Storage is capped at 100 MiB per simulator origin. Whap still keeps its message history in memory, so restarting Whap clears the conversation view.

The UI binds only to loopback. Optional environment variables:

- `WHAP_BASE_URL`: simulator origin, default `http://127.0.0.1:3310`; only loopback HTTP origins are accepted.
- `WHAP_UI_PORT`: browser UI port, default `3311`.
- `WHAP_UPLOAD_DIR`: optional private directory for attachment storage.
- `WHAP_MEDIA_WEBHOOK_URL`: optional loopback Durbash native media webhook; must use `/webhooks/loan-whatsapp/whap`.
- `WHAP_MEDIA_WEBHOOK_SECRET`: required together with the native URL; at least 32 bytes, supplied only to the UI server.

No browser token or webhook secret is needed in the browser. The local server proxies simulator status, scoped conversation history, incoming text simulation and, when explicitly configured, signed native media. It does not expose the simulator's global delete endpoints.

Text messages use the simulator's existing webhook connection. A successful text send means **accepted by Whap**, not processed by Durbash or delivered to WhatsApp. Native file sends wait for the local Durbash handler's acknowledgement, retaining the same message ID, timestamp and digest across retries. Neither mode delivers to a real customer. Campaign activation and backend admission still apply. Reply behavior depends on the configured response runtime. See [the local Whap integration guide](../../apps/kernel/src/loan-whatsapp/WHAP.md).

Use synthetic messages only. Whap stores conversation history in memory; restarting the simulator clears that view. The backend may persist admitted messages in its local database.

Run the proxy boundary checks without sending any messages to a real simulator:

```sh
node --test scripts/whap-ui/*.test.mjs
```

## Authenticated hosted mode

The production portal can publish the same UI at `/whap/`, without a separate Whap server or container. The harness build emits these shared assets with hosted mode enabled. Owners open **Account menu → Test with Whap**, choose an existing fictional campaign under **Enable a test campaign**, and explicitly declare its contacts and documents to be test data. Current lead membership is registered; new leads require registration again. Campaign activation remains in Durbash.

Hosted mode uses same-origin staff cookies and CSRF-protected `/api/v1/loan-whap` APIs. The server resolves the selected lead’s campaign, contact and account. Only registered leads appear; inactive leads cannot send. Text and PDF/PNG/JPEG files use durable inbound commands with stable IDs on retry. History reads are paginated from Durbash’s database and private downloads retain the existing staff authorization. There is no browser-local persisted customer or draft list in hosted mode. Session expiry, role changes or switching signed-in owners clears visible conversation state.

The original loopback UI, local API and its storage behavior remain available through `pnpm dev:whap-ui`.
