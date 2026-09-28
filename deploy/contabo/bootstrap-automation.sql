-- Provision the unattended loan runtime separately from human staff accounts.
\set ON_ERROR_STOP on
\getenv workspace_id DURBASH_WORKSPACE_ID
\getenv owner_id DURBASH_PRINCIPAL_ID
\getenv automation_id LOAN_AUTOMATION_PRINCIPAL_ID
BEGIN;
SET LOCAL ROLE durbash_owner;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '30s';
CREATE TEMP TABLE loan_automation_bootstrap (
  workspace_id uuid NOT NULL, owner_id uuid NOT NULL, automation_id uuid NOT NULL
) ON COMMIT DROP;
INSERT INTO loan_automation_bootstrap VALUES (:'workspace_id'::uuid, :'owner_id'::uuid, :'automation_id'::uuid);
DO $bootstrap$
DECLARE configured record;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(1146442323,1280262478);
  SELECT * INTO STRICT configured FROM loan_automation_bootstrap;
  IF configured.automation_id IN (configured.workspace_id,configured.owner_id)
    OR configured.automation_id::text LIKE '00000000-%' THEN
    RAISE EXCEPTION 'A distinct automation service UUID is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id)
    WHERE m.workspace_id=configured.workspace_id AND m.principal_id=configured.owner_id
      AND p.status='ACTIVE' AND p.principal_type='HUMAN'
      AND (m.status='ACTIVE' OR EXISTS(SELECT 1 FROM loan.staff_bindings b WHERE b.workspace_id=configured.workspace_id AND b.principal_id=configured.owner_id))
  ) THEN RAISE EXCEPTION 'The configured workspace operator was not found'; END IF;
  INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name)
    VALUES(configured.automation_id,'SERVICE','durbash-loan-automation',configured.automation_id::text,'Loan automation')
    ON CONFLICT(principal_id) DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM iam.principals WHERE principal_id=configured.automation_id
      AND principal_type='SERVICE' AND status='ACTIVE' AND identity_provider='durbash-loan-automation'
      AND external_subject=configured.automation_id::text
  ) THEN RAISE EXCEPTION 'The automation identity conflicts with an existing principal'; END IF;
  INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions)
    VALUES(configured.workspace_id,configured.automation_id,'SERVICE',ARRAY['loan:read','loan:write','knowledge:read'])
    ON CONFLICT(workspace_id,principal_id) DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM iam.workspace_memberships WHERE workspace_id=configured.workspace_id AND principal_id=configured.automation_id
      AND role='SERVICE' AND status='ACTIVE'
      AND permissions @> ARRAY['loan:read','loan:write','knowledge:read'] AND cardinality(permissions)=3
  ) THEN RAISE EXCEPTION 'The automation membership must have only loan read/write and knowledge read permission'; END IF;
END
$bootstrap$;
COMMIT;
