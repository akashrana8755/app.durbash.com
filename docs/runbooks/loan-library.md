# Shared library files and customer delivery

The Library stores real shared files privately, separately from applicant uploads and from the published RAG Database. Existing catalog document IDs and campaign selections remain valid: an upload can create a catalog record or attach immutable bytes to an existing metadata record. New uploads are not approved for customer sharing automatically.

## Upload and approval

- `GET /api/v1/loan-workspace/library-documents` returns `{documents}` containing stored-file descriptors. Legacy metadata records without bytes remain in the workspace catalog but are absent from this file list.
- `POST /api/v1/loan-workspace/library-documents` accepts JSON `{commandId, documentId?, name, product, purpose, fileName, mimeType, contentBase64}` and returns `{document}`. Reuse the same command and body after an uncertain response. A new record uses `commandId` as its catalog ID; `documentId` attaches bytes to an existing record. Uploads cannot replace a stored file; create a new record for a new revision.
- `POST /api/v1/loan-workspace/library-documents/:documentId/approval` accepts `{approvedForCustomerSharing, expectedSha256}` and returns `{document}`. Only a `Customer handout` can be approved. Approval and revocation are explicit authenticated operator actions with append-only audit history. Repeating the same desired state is harmless.
- `GET /api/v1/loan-workspace/library-documents/:documentId/download` returns authenticated attachment bytes with `no-store`, `nosniff` and sandbox headers. No public storage URL or filesystem key is returned by the API.

Uploads accept PDF, PNG, JPEG and UTF-8 TXT, up to 10 MiB of decoded bytes. The server checks extension/type agreement, supported signatures, text validity, size and SHA-256. Upload and approval require current `loan:read` and `loan:write` membership; reads require `loan:read`. Workspace IDs and storage paths are server-owned. Webhook callers cannot upload or approve shared files. The catalog revision advances on upload or approval changes, so the UI refreshes workspace metadata after these actions.

## Customer sending

Advisor attachment selection uses approved customer handouts from the Library. The shared send loader rechecks approval and purpose inside the final send transaction and verifies immutable file bytes against the saved digest. Applicant attachments and internal `Agent reference` files are not customer handouts.

The AI context includes at most 50 approved customer handouts assigned to the active campaign and matching its loan product (or `All products`). It receives safe descriptors, not storage paths or raw file bytes. The `send_library_document` tool proposes one of those IDs with evidence. The response runtime pins the selected file's digest and uses the existing response outbox to send one document with the response caption, rather than sending a separate text reply for that turn. The final sender rechecks the active lead, campaign, consent, ownership and approval before delivery. An ambiguous provider result remains subject to the existing reconciliation rules and is never blindly resent.

Migration `0055_loan_library.sql` stores immutable file metadata and approval audit records in the existing tenant-isolated PostgreSQL database. Bytes use the existing private file store with opaque keys and restrictive filesystem permissions. No file contents are placed in the workspace JSON.

## Limits

Library upload does not publish or index content into RAG. The Database review/publication process is separate. Library file validation does not certify a document's business accuracy or perform malware scanning. The local file store requires persistent private disk storage. This module does not add public sharing links, file replacement/deletion, bulk export or a new retry worker.
