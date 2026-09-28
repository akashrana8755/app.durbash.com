SET LOCAL ROLE durbash_owner;

-- Update only the caller's workspace-specific preferred name. Direct table
-- mutation remains denied, and IAM identity, email, role and sessions are unchanged.
CREATE FUNCTION loan.staff_update_profile(p_display_name text,p_permissions_version integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := platform.current_workspace_id(); actor uuid := platform.current_principal_id();
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('loan-staff:'||w::text,0));
 IF NOT loan.assert_current_actor(p_permissions_version,'HUMAN',ARRAY['loan:read']::text[])
  OR NOT EXISTS(SELECT 1 FROM iam.workspace_memberships m JOIN loan.staff_bindings b USING(workspace_id,principal_id)
    WHERE m.workspace_id=w AND m.principal_id=actor AND m.permissions && ARRAY['staff:owner','staff:manager','staff:advisor']::text[]) THEN
  RAISE EXCEPTION 'Active staff profile required' USING ERRCODE='42501';
 END IF;
 IF p_display_name IS NULL OR length(btrim(p_display_name)) NOT BETWEEN 1 AND 160
  OR p_display_name ~ U&'[\0001-\001f\007f-\009f\061c\200b-\200f\2028-\202e\2060-\206f\feff]' THEN
  RAISE EXCEPTION 'Invalid staff display name' USING ERRCODE='22023';
 END IF;
 UPDATE loan.staff_bindings SET display_name=btrim(p_display_name) WHERE workspace_id=w AND principal_id=actor;
END $$;
REVOKE ALL ON FUNCTION loan.staff_update_profile(text,integer) FROM PUBLIC,durbash_app,durbash_worker;
GRANT EXECUTE ON FUNCTION loan.staff_update_profile(text,integer) TO durbash_app;
COMMENT ON FUNCTION loan.staff_update_profile(text,integer) IS 'Updates only current active staff binding preferred name after a fresh IAM permission fence; cannot modify other identity or authorization fields.';
