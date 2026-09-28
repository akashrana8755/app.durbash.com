SET LOCAL ROLE durbash_owner;
CREATE TABLE loan.whatsapp_cloud_settings (
  workspace_id uuid PRIMARY KEY REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  connection_id uuid NOT NULL UNIQUE,
  revision integer NOT NULL CHECK(revision>0),
  phone_number_id text NOT NULL CHECK(phone_number_id ~ '^[0-9]{1,32}$'),
  waba_id text NOT NULL CHECK(waba_id ~ '^[0-9]{1,32}$'),
  app_id text NOT NULL CHECK(app_id ~ '^[0-9]{1,32}$'),
  encrypted_credentials text NOT NULL CHECK(length(encrypted_credentials) BETWEEN 40 AND 16384),
  token_last4 text NOT NULL CHECK(length(token_last4)=4),
  enabled boolean NOT NULL DEFAULT false,
  enabled_at timestamptz,
  campaign_ids text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  validation_id uuid,
  validation_started_at timestamptz,
  tested_at timestamptz,
  tested_fingerprint text CHECK(tested_fingerprint ~ '^[a-f0-9]{64}$'),
  validation_success boolean,
  validation_error_code text CHECK(validation_error_code IN ('INVALID_CREDENTIALS','PERMISSION_DENIED','PHONE_UNAVAILABLE','TEMPLATE_UNAVAILABLE','RATE_LIMITED','PROVIDER_UNAVAILABLE','INVALID_RESPONSE','TIMEOUT','LIVE_DISABLED')),
  webhook_verified_at timestamptz,
  test_message_id uuid,
  test_message_started_at timestamptz,
  CHECK(NOT enabled OR (enabled_at IS NOT NULL AND cardinality(campaign_ids)>0 AND validation_success IS TRUE AND webhook_verified_at IS NOT NULL)),
  CHECK(cardinality(campaign_ids)<=100)
);
COMMENT ON TABLE loan.whatsapp_cloud_settings IS '@tenant One stable Meta connection per workspace; workspace/connection-bound AES-256-GCM credentials. Owner-only control plane; live campaigns explicitly assigned and retained on deactivation.';
ALTER TABLE loan.whatsapp_cloud_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.whatsapp_cloud_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY whatsapp_cloud_owner_maintenance ON loan.whatsapp_cloud_settings FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY whatsapp_cloud_tenant_access ON loan.whatsapp_cloud_settings FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.whatsapp_cloud_settings FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT,UPDATE ON loan.whatsapp_cloud_settings TO durbash_app;
