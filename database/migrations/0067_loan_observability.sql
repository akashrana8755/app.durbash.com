SET LOCAL ROLE durbash_owner;

-- Intake correlation is immutable across duplicate deliveries and worker retries.
ALTER TABLE loan.whatsapp_cloud_inbox ADD COLUMN trace_id text;
UPDATE loan.whatsapp_cloud_inbox SET trace_id=md5(concat_ws(E'\x1f',workspace_id::text,account_id,provider_message_id));
ALTER TABLE loan.whatsapp_cloud_inbox
  ALTER COLUMN trace_id SET DEFAULT replace(gen_random_uuid()::text,'-',''),
  ALTER COLUMN trace_id SET NOT NULL,
  ADD CONSTRAINT loan_inbound_trace_check CHECK(trace_id ~ '^[a-f0-9]{32}$');
CREATE INDEX loan_inbound_trace_idx ON loan.whatsapp_cloud_inbox(workspace_id,trace_id);
CREATE INDEX loan_inbound_activity_order_idx ON loan.whatsapp_cloud_inbox(workspace_id,receipt_sequence DESC);
CREATE INDEX loan_inbound_activity_period_idx ON loan.whatsapp_cloud_inbox(workspace_id,received_at);

CREATE TABLE loan.activity_events (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  trace_id text NOT NULL CHECK(trace_id ~ '^[a-f0-9]{32}$'),
  account_id text CHECK(length(account_id) BETWEEN 1 AND 128),
  provider_message_id text CHECK(length(provider_message_id) BETWEEN 1 AND 256),
  contact_id text CHECK(length(contact_id) BETWEEN 1 AND 128),
  lead_id text CHECK(length(lead_id) BETWEEN 1 AND 128),
  campaign_id text CHECK(length(campaign_id) BETWEEN 1 AND 128),
  turn_id text CHECK(length(turn_id) BETWEEN 1 AND 128),
  job_id text CHECK(length(job_id) BETWEEN 1 AND 128),
  attempt integer CHECK(attempt BETWEEN 0 AND 100),
  stage text NOT NULL CHECK(stage IN ('receipt','queue','context','rag','llm','tools','send','delivery','document')),
  outcome text NOT NULL CHECK(outcome IN ('started','succeeded','failed','paused','suppressed','unknown','retry')),
  occurred_at timestamptz NOT NULL,
  duration_ms double precision CHECK(duration_ms>=0 AND duration_ms<=86400000),
  error_code text CHECK(error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,event_id)
);
CREATE INDEX loan_activity_trace_idx ON loan.activity_events(workspace_id,trace_id,occurred_at,event_id);
CREATE INDEX loan_activity_period_idx ON loan.activity_events(workspace_id,occurred_at,event_id);
CREATE INDEX loan_activity_retention_idx ON loan.activity_events(workspace_id,recorded_at,event_id);
COMMENT ON TABLE loan.activity_events IS '@tenant Bounded technical stage observations only; no transcript, prompt, document text, CRM values or hidden reasoning. Observation loss never changes business outcomes.';

CREATE TABLE loan.provider_call_observations (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  physical_call_id text NOT NULL CHECK(length(physical_call_id) BETWEEN 1 AND 128),
  trace_id text NOT NULL CHECK(trace_id ~ '^[a-f0-9]{32}$'),
  account_id text CHECK(length(account_id) BETWEEN 1 AND 128),
  provider_message_id text CHECK(length(provider_message_id) BETWEEN 1 AND 256),
  contact_id text CHECK(length(contact_id) BETWEEN 1 AND 128),
  lead_id text CHECK(length(lead_id) BETWEEN 1 AND 128),
  campaign_id text CHECK(length(campaign_id) BETWEEN 1 AND 128),
  turn_id text CHECK(length(turn_id) BETWEEN 1 AND 128),
  job_id text CHECK(length(job_id) BETWEEN 1 AND 128),
  attempt integer CHECK(attempt BETWEEN 0 AND 100),
  purpose text NOT NULL CHECK(purpose IN ('reply','continuation','repair','document-classification','document-extraction','document-structure')),
  provider text NOT NULL CHECK(provider ~ '^[a-zA-Z0-9_.:/-]{1,100}$'),
  model text NOT NULL CHECK(model ~ '^[a-zA-Z0-9_.:/-]{1,200}$'),
  status text NOT NULL CHECK(status IN ('succeeded','failed','unknown','throttled')),
  attempted boolean NOT NULL,
  business_round smallint CHECK(business_round IN (1,2)),
  repair_attempt integer CHECK(repair_attempt BETWEEN 0 AND 10),
  http_status integer CHECK(http_status BETWEEN 100 AND 599),
  error_code text CHECK(error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'),
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL CHECK(finished_at>=started_at),
  duration_ms double precision NOT NULL CHECK(duration_ms>=0 AND duration_ms<=86400000),
  input_tokens bigint CHECK(input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens bigint CHECK(output_tokens BETWEEN 0 AND 9007199254740991),
  cached_input_tokens bigint CHECK(cached_input_tokens BETWEEN 0 AND input_tokens),
  estimated_cost_usd double precision CHECK(estimated_cost_usd>=0 AND estimated_cost_usd<1000000),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,physical_call_id),
  CHECK((input_tokens IS NULL AND output_tokens IS NULL AND cached_input_tokens IS NULL) OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cached_input_tokens IS NOT NULL)),
  CHECK(attempted OR (input_tokens IS NULL AND estimated_cost_usd IS NULL))
);
CREATE INDEX loan_provider_call_trace_idx ON loan.provider_call_observations(workspace_id,trace_id,started_at,physical_call_id);
CREATE INDEX loan_provider_call_period_idx ON loan.provider_call_observations(workspace_id,started_at,physical_call_id);
CREATE INDEX loan_provider_call_retention_idx ON loan.provider_call_observations(workspace_id,recorded_at,physical_call_id);
COMMENT ON TABLE loan.provider_call_observations IS '@tenant Actual physical call metadata; token usage is nullable when provider evidence is unavailable, and cost is configured estimation, never an invoice.';

DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['activity_events','provider_call_observations'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;

-- Membership and role remain locked through the actual diagnostics reads.
CREATE FUNCTION loan.assert_observability_owner(p_permissions_version integer)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $body$
BEGIN
  IF NOT loan.assert_current_actor(p_permissions_version,'HUMAN',ARRAY['loan:read']::text[]) THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM iam.workspace_memberships WHERE workspace_id=platform.current_workspace_id() AND principal_id=platform.current_principal_id() AND role='OWNER');
END
$body$;
REVOKE ALL ON FUNCTION loan.assert_observability_owner(integer) FROM PUBLIC,durbash_app,durbash_worker;
GRANT EXECUTE ON FUNCTION loan.assert_observability_owner(integer) TO durbash_app;

-- Fixed retention with bounded work; no caller-controlled tenant or cutoff.
CREATE FUNCTION loan.prune_observability(p_permissions_version integer,p_principal_type text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $body$
DECLARE event_count integer; call_count integer;
BEGIN
  IF NOT loan.assert_current_actor(p_permissions_version,p_principal_type,ARRAY['loan:read']::text[]) THEN
    RAISE EXCEPTION 'Observability maintenance access denied' USING ERRCODE='42501';
  END IF;
  WITH stale AS (SELECT event_id FROM loan.activity_events WHERE workspace_id=platform.current_workspace_id() AND recorded_at<clock_timestamp()-interval '30 days' ORDER BY recorded_at,event_id LIMIT 5000 FOR UPDATE SKIP LOCKED)
    DELETE FROM loan.activity_events e USING stale s WHERE e.workspace_id=platform.current_workspace_id() AND e.event_id=s.event_id;
  GET DIAGNOSTICS event_count=ROW_COUNT;
  WITH stale AS (SELECT physical_call_id FROM loan.provider_call_observations WHERE workspace_id=platform.current_workspace_id() AND recorded_at<clock_timestamp()-interval '30 days' ORDER BY recorded_at,physical_call_id LIMIT 5000 FOR UPDATE SKIP LOCKED)
    DELETE FROM loan.provider_call_observations c USING stale s WHERE c.workspace_id=platform.current_workspace_id() AND c.physical_call_id=s.physical_call_id;
  GET DIAGNOSTICS call_count=ROW_COUNT;
  RETURN jsonb_build_object('events',event_count,'calls',call_count);
END
$body$;
REVOKE ALL ON FUNCTION loan.prune_observability(integer,text) FROM PUBLIC,durbash_app,durbash_worker;
GRANT EXECUTE ON FUNCTION loan.prune_observability(integer,text) TO durbash_app;
