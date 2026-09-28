SET LOCAL ROLE durbash_owner;
CREATE TABLE loan.ai_provider_settings (
  workspace_id uuid PRIMARY KEY REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
  encrypted_api_key text CHECK(length(encrypted_api_key) BETWEEN 40 AND 8192),
  conversation_model text NOT NULL CHECK(conversation_model IN ('gpt-4.1-2025-04-14','gpt-4.1-mini-2025-04-14')),
  document_model text NOT NULL CHECK(document_model IN ('gpt-4.1-2025-04-14','gpt-4.1-mini-2025-04-14')),
  updated_at timestamptz,
  updated_by_principal_id uuid REFERENCES iam.principals(principal_id),
  test_started_at timestamptz,
  test_id uuid,
  tested_at timestamptz,
  tested_fingerprint text CHECK(tested_fingerprint ~ '^[a-f0-9]{64}$'),
  test_error_code text CHECK(test_error_code IN ('INVALID_KEY','MODEL_UNAVAILABLE','RATE_LIMITED','PROVIDER_UNAVAILABLE','INVALID_RESPONSE','TIMEOUT','LIVE_DISABLED','NOT_CONFIGURED')),
  test_success boolean,
  CHECK((updated_at IS NULL)=(updated_by_principal_id IS NULL))
);
COMMENT ON TABLE loan.ai_provider_settings IS '@tenant Workspace OpenAI settings; API keys use workspace-bound AES-256-GCM. The encryption key is stored outside PostgreSQL. Test metadata contains no request or provider content.';
ALTER TABLE loan.ai_provider_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.ai_provider_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_provider_owner_maintenance ON loan.ai_provider_settings FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY ai_provider_tenant_access ON loan.ai_provider_settings FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.ai_provider_settings FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT,UPDATE ON loan.ai_provider_settings TO durbash_app;
