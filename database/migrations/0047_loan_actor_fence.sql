SET LOCAL ROLE durbash_owner;

-- A scoped lock capability, not an IAM mutation grant. Authorization remains
-- stable through an atomic tool batch or the final bounded simulator send.
CREATE FUNCTION loan.assert_current_actor(p_permissions_version integer,p_principal_type text,p_required_permissions text[])
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $body$
DECLARE current_membership record;
BEGIN
  IF p_permissions_version IS NULL OR p_principal_type NOT IN ('HUMAN','SERVICE')
     OR p_required_permissions IS NULL OR cardinality(p_required_permissions)>256 THEN RETURN false; END IF;
  SELECT m.permissions,m.permissions_version,p.principal_type
    INTO current_membership
    FROM iam.workspace_memberships m
    JOIN iam.principals p ON p.principal_id=m.principal_id
    JOIN platform.workspaces w ON w.workspace_id=m.workspace_id
    WHERE m.workspace_id=platform.current_workspace_id()
      AND m.principal_id=platform.current_principal_id()
      AND m.status='ACTIVE' AND p.status='ACTIVE' AND w.status='ACTIVE' AND w.deleted_at IS NULL
    FOR SHARE OF m,p,w;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN current_membership.principal_type=p_principal_type
     AND current_membership.permissions_version=p_permissions_version
     AND current_membership.permissions @> p_required_permissions;
END
$body$;
REVOKE ALL ON FUNCTION loan.assert_current_actor(integer,text,text[]) FROM PUBLIC,durbash_app,durbash_worker;
GRANT EXECUTE ON FUNCTION loan.assert_current_actor(integer,text,text[]) TO durbash_app;
COMMENT ON FUNCTION loan.assert_current_actor(integer,text,text[]) IS 'Checks and locks only the current tenant principal membership. Does not expose or mutate IAM data.';
