-- Invite-only staff accounts. Secrets are represented by SHA-256 digests only;
-- short-lived PKCE verifiers are removed atomically on callback consumption.
SET LOCAL ROLE durbash_owner;
CREATE TABLE loan.staff_bindings (
 workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
 principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
 issuer text NOT NULL CHECK(length(issuer) BETWEEN 1 AND 2048),
 subject text NOT NULL CHECK(length(subject) BETWEEN 1 AND 512),
 email text NOT NULL CHECK(length(email) BETWEEN 3 AND 254 AND email=lower(email)),
 display_name text NOT NULL CHECK(length(display_name) BETWEEN 1 AND 160),
 last_login_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(workspace_id,principal_id), UNIQUE(workspace_id,issuer,subject), UNIQUE(workspace_id,email)
);
CREATE TABLE loan.staff_invitations (
 workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
 id uuid NOT NULL, email text NOT NULL CHECK(length(email) BETWEEN 3 AND 254 AND email=lower(email)),
 role text NOT NULL CHECK(role IN ('OWNER','MANAGER','ADVISOR')),
 token_hash text NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 invited_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 accepted_at timestamptz, revoked_at timestamptz,
 PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,token_hash)
);
CREATE TABLE loan.staff_login_attempts (
 workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
 state_hash text NOT NULL CHECK(state_hash ~ '^[a-f0-9]{64}$'),
 browser_hash text NOT NULL CHECK(browser_hash ~ '^[a-f0-9]{64}$'),
 nonce_hash text NOT NULL CHECK(nonce_hash ~ '^[a-f0-9]{64}$'),
 verifier text NOT NULL CHECK(length(verifier) BETWEEN 43 AND 128),
 invitation_hash text CHECK(invitation_hash ~ '^[a-f0-9]{64}$'),
 expires_at timestamptz NOT NULL, PRIMARY KEY(workspace_id,state_hash)
);
CREATE TABLE loan.staff_sessions (
 workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
 token_hash text NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 revoked_at timestamptz, PRIMARY KEY(workspace_id,token_hash),
 FOREIGN KEY(workspace_id,principal_id) REFERENCES loan.staff_bindings(workspace_id,principal_id) ON DELETE CASCADE
);
CREATE INDEX staff_sessions_principal ON loan.staff_sessions(workspace_id,principal_id) WHERE revoked_at IS NULL;
CREATE TABLE loan.staff_audit (
 workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
 id uuid NOT NULL, actor_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
 action text NOT NULL CHECK(length(action) BETWEEN 1 AND 100),
 target_principal_id uuid REFERENCES iam.principals(principal_id),
 details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(details)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(workspace_id,id)
);
CREATE INDEX staff_audit_recent ON loan.staff_audit(workspace_id,created_at DESC);
DO $isolation$
DECLARE table_name text;
BEGIN
 FOREACH table_name IN ARRAY ARRAY['staff_bindings','staff_invitations','staff_login_attempts','staff_sessions','staff_audit'] LOOP
  EXECUTE format('COMMENT ON TABLE loan.%I IS %L', table_name, '@tenant Staff identity/session lifecycle data. Never contains raw session or invitation tokens.');
  EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
  EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
  EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
  EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
  EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
  EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
 END LOOP;
END $isolation$;
GRANT UPDATE(revoked_at) ON loan.staff_sessions TO durbash_app;
GRANT UPDATE(revoked_at) ON loan.staff_invitations TO durbash_app;
GRANT DELETE ON loan.staff_login_attempts TO durbash_app;

-- These narrow functions are the only IAM mutation path available to the app.
CREATE FUNCTION loan.staff_permissions(staff_role text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT CASE staff_role
 WHEN 'OWNER' THEN ARRAY['loan:read','loan:write','knowledge:read','knowledge:write','knowledge:curate','staff:owner','staff:manage']
 WHEN 'MANAGER' THEN ARRAY['loan:read','loan:write','knowledge:read','knowledge:write','knowledge:curate','staff:manager']
 ELSE ARRAY['loan:read','loan:write','staff:advisor'] END
$$;
REVOKE ALL ON FUNCTION loan.staff_permissions(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION loan.staff_permissions(text) TO durbash_app;

CREATE FUNCTION loan.staff_admit_identity(p_issuer text,p_subject text,p_email text,p_name text,p_invitation_hash text,p_bootstrap uuid,p_bootstrap_email text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := platform.current_workspace_id(); chosen uuid; desired_role text; invitation uuid;
BEGIN
 IF w IS NULL OR platform.current_principal_id() IS DISTINCT FROM p_bootstrap THEN RAISE EXCEPTION 'Staff admission scope invalid' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('loan-staff:'||w::text,0));
 PERFORM 1 FROM platform.workspaces WHERE workspace_id=w AND status='ACTIVE';
 IF NOT FOUND THEN RAISE EXCEPTION 'Staff admission unavailable' USING ERRCODE='42501'; END IF;
 SELECT b.principal_id INTO chosen FROM loan.staff_bindings b WHERE b.workspace_id=w AND b.issuer=p_issuer AND b.subject=p_subject;
 IF chosen IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id)
   WHERE m.workspace_id=w AND m.principal_id=chosen AND m.status='ACTIVE' AND p.status='ACTIVE' AND p.principal_type='HUMAN') THEN
   RAISE EXCEPTION 'Staff account inactive' USING ERRCODE='42501';
  END IF;
  UPDATE loan.staff_bindings SET last_login_at=clock_timestamp() WHERE workspace_id=w AND principal_id=chosen;
  RETURN chosen;
 END IF;
 IF p_email=p_bootstrap_email AND NOT EXISTS(SELECT 1 FROM loan.staff_bindings WHERE workspace_id=w AND principal_id=p_bootstrap)
  AND NOT EXISTS(SELECT 1 FROM loan.staff_bindings WHERE workspace_id=w)
  AND EXISTS(SELECT 1 FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id) WHERE m.workspace_id=w AND m.principal_id=p_bootstrap AND m.role IN('OWNER','OPERATOR') AND m.status='ACTIVE' AND p.status='ACTIVE' AND p.principal_type='HUMAN') THEN
  chosen := p_bootstrap; desired_role := 'OWNER';
 ELSE
  SELECT id,role INTO invitation,desired_role FROM loan.staff_invitations
   WHERE workspace_id=w AND token_hash=p_invitation_hash AND email=p_email AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE;
  IF invitation IS NULL THEN RAISE EXCEPTION 'Staff invitation invalid' USING ERRCODE='42501'; END IF;
  -- Do not silently link an email already claimed by another external identity.
  IF EXISTS(SELECT 1 FROM loan.staff_bindings WHERE workspace_id=w AND email=p_email) THEN RAISE EXCEPTION 'Staff identity already registered' USING ERRCODE='42501'; END IF;
  SELECT principal_id INTO chosen FROM iam.principals WHERE identity_provider=p_issuer AND external_subject=p_subject AND status='ACTIVE' AND principal_type='HUMAN';
  IF chosen IS NULL THEN
   chosen := uuidv7();
   INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,email,display_name)
    VALUES(chosen,'HUMAN',p_issuer,p_subject,p_email,p_name);
  END IF;
  IF EXISTS(SELECT 1 FROM iam.workspace_memberships WHERE workspace_id=w AND principal_id=chosen) THEN RAISE EXCEPTION 'Staff membership already exists' USING ERRCODE='42501'; END IF;
  INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions,invited_by_principal_id)
   SELECT w,chosen,CASE WHEN desired_role='OWNER' THEN 'OWNER' ELSE 'OPERATOR' END,loan.staff_permissions(desired_role),invited_by_principal_id
   FROM loan.staff_invitations WHERE workspace_id=w AND id=invitation;
  UPDATE loan.staff_invitations SET accepted_at=clock_timestamp() WHERE workspace_id=w AND id=invitation;
 END IF;
 IF chosen=p_bootstrap THEN
  UPDATE iam.workspace_memberships SET role='OWNER',permissions=loan.staff_permissions('OWNER'),permissions_version=permissions_version+1 WHERE workspace_id=w AND principal_id=chosen;
 END IF;
 INSERT INTO loan.staff_bindings(workspace_id,principal_id,issuer,subject,email,display_name) VALUES(w,chosen,p_issuer,p_subject,p_email,p_name);
 RETURN chosen;
END $$;
REVOKE ALL ON FUNCTION loan.staff_admit_identity(text,text,text,text,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION loan.staff_admit_identity(text,text,text,text,text,uuid,text) TO durbash_app;

CREATE FUNCTION loan.staff_update_member(p_target uuid,p_role text,p_status text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := platform.current_workspace_id(); old_role text; old_status text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('loan-staff:'||w::text,0));
 IF NOT EXISTS(SELECT 1 FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id) WHERE m.workspace_id=w AND m.principal_id=platform.current_principal_id() AND m.role='OWNER' AND m.status='ACTIVE' AND p.status='ACTIVE') THEN RAISE EXCEPTION 'Owner permission required' USING ERRCODE='42501'; END IF;
 IF p_role NOT IN('OWNER','MANAGER','ADVISOR') OR p_status NOT IN('ACTIVE','SUSPENDED') THEN RAISE EXCEPTION 'Invalid staff role/status' USING ERRCODE='22023'; END IF;
 SELECT m.role,m.status INTO old_role,old_status FROM iam.workspace_memberships m JOIN loan.staff_bindings b USING(workspace_id,principal_id) WHERE m.workspace_id=w AND m.principal_id=p_target FOR UPDATE OF m;
 IF old_role IS NULL THEN RAISE EXCEPTION 'Staff member missing' USING ERRCODE='22023'; END IF;
 IF old_role='OWNER' AND old_status='ACTIVE' AND (p_role<>'OWNER' OR p_status<>'ACTIVE') AND
  (SELECT count(*) FROM iam.workspace_memberships m JOIN loan.staff_bindings b USING(workspace_id,principal_id) JOIN iam.principals p USING(principal_id) WHERE m.workspace_id=w AND m.role='OWNER' AND m.status='ACTIVE' AND p.status='ACTIVE')<=1 THEN
  RAISE EXCEPTION 'The last active owner cannot be removed' USING ERRCODE='23514';
 END IF;
 UPDATE iam.workspace_memberships SET role=CASE WHEN p_role='OWNER' THEN 'OWNER' ELSE 'OPERATOR' END,permissions=loan.staff_permissions(p_role),status=p_status,permissions_version=permissions_version+1 WHERE workspace_id=w AND principal_id=p_target;
 UPDATE loan.staff_sessions SET revoked_at=clock_timestamp() WHERE workspace_id=w AND principal_id=p_target AND revoked_at IS NULL;
END $$;
REVOKE ALL ON FUNCTION loan.staff_update_member(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION loan.staff_update_member(uuid,text,text) TO durbash_app;
