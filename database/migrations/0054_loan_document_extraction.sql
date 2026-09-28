SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.document_extraction_jobs (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  source_sha256 text NOT NULL CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
  extractor_version text NOT NULL CHECK(length(extractor_version) BETWEEN 1 AND 200),
  contact_id text NOT NULL,
  campaign_id text NOT NULL,
  lead_id text NOT NULL,
  inbound_message_id text NOT NULL,
  provider text NOT NULL CHECK(length(provider) BETWEEN 1 AND 100),
  provider_version text NOT NULL CHECK(length(provider_version) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','PROCESSING','EXTRACTED','NEEDS_REVIEW','FAILED','UNSUPPORTED')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
  processing_token uuid,
  lease_until timestamptz,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  error_code text CHECK(error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'),
  result jsonb CHECK(result IS NULL OR (jsonb_typeof(result)='object' AND octet_length(result::text)<=262144)),
  preview text NOT NULL DEFAULT '' CHECK(length(preview)<=12000),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,job_id),
  UNIQUE(workspace_id,attachment_id,source_sha256,extractor_version),
  FOREIGN KEY(workspace_id,attachment_id) REFERENCES loan.lead_attachments(workspace_id,attachment_id),
  FOREIGN KEY(workspace_id,campaign_id) REFERENCES loan.campaigns(workspace_id,id),
  FOREIGN KEY(workspace_id,lead_id,contact_id) REFERENCES loan.applications(workspace_id,id,contact_id),
  CHECK((status='PROCESSING')=(processing_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK((processing_token IS NULL)=(lease_until IS NULL))
);
COMMENT ON TABLE loan.document_extraction_jobs IS '@tenant Private bounded customer-document extraction, keyed by immutable attachment hash and extractor recipe. Original lead ownership never follows later active campaign switches. Extraction never verifies a document.';
CREATE INDEX loan_document_extraction_due_idx ON loan.document_extraction_jobs(workspace_id,extractor_version,available_at,job_id) WHERE status IN ('QUEUED','PROCESSING');
CREATE INDEX loan_document_extraction_attachment_idx ON loan.document_extraction_jobs(workspace_id,attachment_id,created_at DESC,job_id);

CREATE TABLE loan.document_extraction_attempts (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 3),
  processing_token uuid NOT NULL,
  status text NOT NULL CHECK(status IN ('PROCESSING','EXTRACTED','NEEDS_REVIEW','FAILED','UNSUPPORTED','ABANDONED')),
  error_code text CHECK(error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'),
  result jsonb CHECK(result IS NULL OR (jsonb_typeof(result)='object' AND octet_length(result::text)<=262144)),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY(workspace_id,job_id,attempt),
  FOREIGN KEY(workspace_id,job_id) REFERENCES loan.document_extraction_jobs(workspace_id,job_id)
);
COMMENT ON TABLE loan.document_extraction_attempts IS '@tenant Private extraction attempt provenance, including bounded raw-label page/field results and abandoned-worker outcomes. No tokens, storage keys or provider diagnostics.';

CREATE TABLE loan.document_extraction_retries (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,command_id),
  FOREIGN KEY(workspace_id,job_id) REFERENCES loan.document_extraction_jobs(workspace_id,job_id)
);
COMMENT ON TABLE loan.document_extraction_retries IS '@tenant Idempotent human retry commands for the same private document bytes. At most three total attempts per extractor recipe.';

DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['document_extraction_jobs','document_extraction_attempts','document_extraction_retries'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
GRANT UPDATE(status,attempts,processing_token,lease_until,available_at,error_code,result,preview,completed_at,updated_at,provider,provider_version) ON loan.document_extraction_jobs TO durbash_app;
GRANT UPDATE(status,error_code,result,completed_at) ON loan.document_extraction_attempts TO durbash_app;
