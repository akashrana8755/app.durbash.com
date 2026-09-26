SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.library_document_files (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  document_id text NOT NULL,
  file_id uuid NOT NULL,
  upload_command_id uuid NOT NULL,
  upload_fingerprint text NOT NULL CHECK(upload_fingerprint ~ '^[a-f0-9]{64}$'),
  file_name text NOT NULL CHECK(length(file_name) BETWEEN 1 AND 180),
  mime_type text NOT NULL CHECK(mime_type IN ('application/pdf','image/png','image/jpeg','text/plain')),
  byte_size integer NOT NULL CHECK(byte_size BETWEEN 1 AND 10485760),
  sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
  storage_key text NOT NULL,
  approved_for_customer_sharing boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  approved_at timestamptz,
  approved_by_principal_id uuid REFERENCES iam.principals(principal_id),
  PRIMARY KEY(workspace_id,document_id),
  UNIQUE(workspace_id,file_id),
  UNIQUE(workspace_id,upload_command_id),
  FOREIGN KEY(workspace_id,document_id) REFERENCES loan.documents(workspace_id,id),
  CHECK(NOT approved_for_customer_sharing OR (approved_at IS NOT NULL AND approved_by_principal_id IS NOT NULL))
);
COMMENT ON TABLE loan.library_document_files IS '@tenant Immutable shared library file storage metadata. Customer-sharing approval is explicit and separate from knowledge publication.';
CREATE TABLE loan.library_document_approvals (
  workspace_id uuid NOT NULL,
  approval_id uuid NOT NULL,
  document_id text NOT NULL,
  approved boolean NOT NULL,
  sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,approval_id),
  FOREIGN KEY(workspace_id,document_id) REFERENCES loan.library_document_files(workspace_id,document_id) ON DELETE CASCADE
);
COMMENT ON TABLE loan.library_document_approvals IS '@tenant Append-only audit of explicit customer-sharing approval and revocation.';
DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['library_document_files','library_document_approvals'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
GRANT UPDATE(approved_for_customer_sharing,approved_at,approved_by_principal_id) ON loan.library_document_files TO durbash_app;
