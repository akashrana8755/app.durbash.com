# Private documents received in chat

The signed inbound parser supports text, `document` (`application/pdf`) and `image` (`image/jpeg`, `image/png`) payloads. Media IDs are opaque references. URLs or filesystem paths in message text are never fetched.

`captureLoanAttachment(scope, admission, message)` runs in the same tenant transaction as message/admission creation. Its unique admission/media constraint makes provider retries idempotent. Lead and campaign identity are pinned at admission; they are not recomputed when a download completes. Conflicting captions, older quotes or no active lead retain a private pending-assignment document rather than silently assigning another campaign.

`PostgresLoanDocumentService.processAdmission()` retrieves through an explicitly configured media provider and stores bytes in a private filesystem directory. Metadata lives in `loan.lead_attachments` in the existing PostgreSQL database. It checks the 10 MiB cap, supported file signatures, and provider SHA-256. Failed downloads can be retried through the same admission. A failure never marks a checklist received. Stored files use 0700 workspace directories and 0600 files, with opaque digest-based keys and no symlink traversal. Database access is tenant-scoped; the app role cannot modify the `verified` field.

The local Whap provider only accesses an explicitly configured HTTP loopback origin, a UUID attachment route and the admission's account/sender pair. Redirects and arbitrary remote media URLs are rejected. The Whap UI native bridge signs media webhooks using a server-only secret because upstream Whap currently emits text only. See [Whap UI setup](../../../../scripts/whap-ui/README.md).

Authenticated endpoints require `loan:read`:

- `GET /api/v1/loan-documents/leads/:leadId` returns attachment metadata for that lead.
- `GET /api/v1/loan-documents/contacts/:contactId` returns contact attachments, including pending files, plus the current active binding.
- `GET /api/v1/loan-documents/:attachmentId/download` streams the bounded private bytes as an attachment with `no-store` and `nosniff` headers.

`POST /api/v1/loan-documents/:attachmentId/assign` is a human operator action requiring `loan:write`, a current active membership, `{commandId, expectedBindingVersion, reason}`, and a stored pending file. The backend derives the target from the same contact's current active campaign lead. The request cannot supply an arbitrary target. The assignment is version-fenced, idempotent, and recorded in the append-only `loan.attachment_assignments` audit table. The original message/admission remains unchanged. Already assigned documents cannot be retargeted, and webhook/model callers cannot invoke this workflow.

The context projection contains safe metadata, source-message provenance and extraction status. Documents remain unverified. The current local implementation has no OCR; `extractionStatus: UNSUPPORTED` is explicit and no synthetic extracted text is supplied. Classification tools may set the document type/checklist item, but cannot alter ownership, raw bytes or verification. Customer files never become shared campaign RAG sources.

Tests cover signed PDF/image admission, file type/digest/size rejection, filesystem permissions, private routes, sender/workspace scope, retries, campaign switches, pending assignment, and actual Whap UI upload through signed admission into PostgreSQL and private file storage.
