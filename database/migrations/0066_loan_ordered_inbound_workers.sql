SET LOCAL ROLE durbash_owner;

-- Native Whap and Cloud share the same ordered durable inbox. Receipt order is
-- assigned by PostgreSQL; provider timestamps never determine execution order.
ALTER TABLE loan.whatsapp_cloud_inbox
  DROP CONSTRAINT whatsapp_cloud_inbox_state_check,
  ADD CONSTRAINT whatsapp_cloud_inbox_state_check
    CHECK(state IN ('PENDING','PROCESSING','DONE','IGNORED','DEAD_LETTER','UNKNOWN')),
  ADD COLUMN receipt_sequence bigint,
  ADD COLUMN partition_key text GENERATED ALWAYS AS
    (CASE WHEN length(message->>'sender')=10 THEN '91'||(message->>'sender') ELSE message->>'sender' END) STORED,
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 100),
  ADD COLUMN completed_at timestamptz,
  ADD COLUMN retried_at timestamptz,
  ADD COLUMN retried_by_principal_id uuid REFERENCES iam.principals(principal_id);
WITH ordered AS (
  SELECT workspace_id,account_id,provider_message_id,
    row_number() OVER(ORDER BY received_at,workspace_id,account_id,provider_message_id) AS ordinal
  FROM loan.whatsapp_cloud_inbox
) UPDATE loan.whatsapp_cloud_inbox i SET receipt_sequence=o.ordinal
  FROM ordered o WHERE i.workspace_id=o.workspace_id AND i.account_id=o.account_id
    AND i.provider_message_id=o.provider_message_id;
CREATE SEQUENCE loan.inbound_receipt_sequence AS bigint;
SELECT setval('loan.inbound_receipt_sequence',coalesce((SELECT max(receipt_sequence)+1 FROM loan.whatsapp_cloud_inbox),1),false);
ALTER SEQUENCE loan.inbound_receipt_sequence OWNED BY loan.whatsapp_cloud_inbox.receipt_sequence;
ALTER TABLE loan.whatsapp_cloud_inbox
  ALTER COLUMN receipt_sequence SET DEFAULT nextval('loan.inbound_receipt_sequence'),
  ALTER COLUMN receipt_sequence SET NOT NULL,
  ALTER COLUMN partition_key SET NOT NULL,
  ADD CONSTRAINT loan_inbound_partition_phone_check CHECK(partition_key ~ '^[1-9][0-9]{7,14}$'),
  ADD CONSTRAINT loan_inbound_receipt_order_unique UNIQUE(receipt_sequence),
  ADD CONSTRAINT loan_inbound_attempts_nonnegative CHECK(attempts>=0);
-- An old retrying event is retained, but receives only a bounded recovery budget.
UPDATE loan.whatsapp_cloud_inbox SET max_attempts=least(100,greatest(5,attempts));

CREATE TABLE loan.inbound_partitions (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  partition_key text NOT NULL CHECK(partition_key ~ '^[1-9][0-9]{7,14}$'),
  lease_token uuid,
  lease_until timestamptz,
  active_receipt_sequence bigint,
  PRIMARY KEY(workspace_id,partition_key),
  CHECK((lease_token IS NULL)=(lease_until IS NULL)),
  CHECK((lease_token IS NULL)=(active_receipt_sequence IS NULL))
);
INSERT INTO loan.inbound_partitions(workspace_id,partition_key)
  SELECT DISTINCT workspace_id,partition_key FROM loan.whatsapp_cloud_inbox;
ALTER TABLE loan.whatsapp_cloud_inbox ADD CONSTRAINT loan_inbound_partition_fkey
  FOREIGN KEY(workspace_id,partition_key) REFERENCES loan.inbound_partitions(workspace_id,partition_key);
CREATE INDEX loan_inbound_partition_order_idx ON loan.whatsapp_cloud_inbox(workspace_id,partition_key,receipt_sequence)
  WHERE state IN ('PENDING','PROCESSING','DEAD_LETTER','UNKNOWN');
CREATE INDEX loan_inbound_pending_order_idx ON loan.whatsapp_cloud_inbox(workspace_id,receipt_sequence)
  WHERE state IN ('PENDING','PROCESSING');
COMMENT ON TABLE loan.inbound_partitions IS '@tenant Canonical sender partitions shared across provider accounts; a lease admits one ordered conversation worker at a time.';
COMMENT ON TABLE loan.whatsapp_cloud_inbox IS '@tenant Signature-verified Whap/Cloud events, receipt-ordered by canonical sender; poison and unknown-delivery barriers require explicit owner recovery.';
REVOKE ALL ON SEQUENCE loan.inbound_receipt_sequence FROM PUBLIC,durbash_app,durbash_worker;
GRANT USAGE ON SEQUENCE loan.inbound_receipt_sequence TO durbash_app;

ALTER TABLE loan.response_outbox ADD COLUMN send_started_at timestamptz, ADD COLUMN dispatch_token uuid;
ALTER TABLE loan.outbound_commands ADD COLUMN send_started_at timestamptz;
-- Legacy SENDING intents may already have reached a provider. Never reinterpret
-- them as unattempted after the dispatch-fence upgrade.
UPDATE loan.response_outbox SET send_started_at=created_at WHERE status='SENDING';
UPDATE loan.outbound_commands SET send_started_at=created_at WHERE status='SENDING';
CREATE TABLE loan.messaging_provider_budgets (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  budget_key text NOT NULL CHECK(length(budget_key) BETWEEN 1 AND 128),
  window_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_count bigint NOT NULL DEFAULT 0 CHECK(request_count>=0),
  token_count bigint NOT NULL DEFAULT 0 CHECK(token_count>=0),
  blocked_until timestamptz,
  PRIMARY KEY(workspace_id,budget_key)
);
COMMENT ON TABLE loan.messaging_provider_budgets IS '@tenant Shared provider request/token reservations and retry-after backoff across bounded workers.';
DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['inbound_partitions','messaging_provider_budgets'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
