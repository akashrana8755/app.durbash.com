SET LOCAL ROLE durbash_owner;

-- Read authority does not grant general knowledge UPDATE privileges. This
-- capability locks only the campaign's mapped references and agent collections.
CREATE FUNCTION loan.lock_context_knowledge(p_campaign_id text,p_agent_id text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $body$
DECLARE
    v_workspace_id uuid := platform.current_workspace_id();
    v_documents uuid[];
    v_collections uuid[];
    v_document_id uuid;
BEGIN
    IF v_workspace_id IS NULL OR p_campaign_id IS NULL OR p_agent_id IS NULL
       OR length(p_campaign_id) NOT BETWEEN 1 AND 128
       OR length(p_agent_id) NOT BETWEEN 1 AND 128
       OR NOT EXISTS (
            SELECT 1 FROM iam.workspace_memberships m
            JOIN iam.principals p ON p.principal_id=m.principal_id
            JOIN platform.workspaces w ON w.workspace_id=m.workspace_id
            WHERE m.workspace_id=v_workspace_id AND m.principal_id=platform.current_principal_id()
              AND m.status='ACTIVE' AND p.status='ACTIVE' AND w.status='ACTIVE' AND w.deleted_at IS NULL
              AND m.permissions @> ARRAY['loan:read','knowledge:read']::text[]
       ) THEN RETURN false; END IF;

    -- Loan mapping/assignment writers already take the workspace update lock.
    -- Take it first here too, including direct fingerprint callers.
    PERFORM workspace_id FROM loan.workspaces WHERE workspace_id=v_workspace_id FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (
        SELECT 1 FROM loan.campaigns WHERE workspace_id=v_workspace_id
          AND id=p_campaign_id AND agent_id=p_agent_id
    ) THEN RETURN false; END IF;

    SELECT coalesce(array_agg(DISTINCT document.document_id ORDER BY document.document_id),ARRAY[]::uuid[]),
           coalesce(array_agg(DISTINCT document.knowledge_base_id ORDER BY document.knowledge_base_id),ARRAY[]::uuid[])
      INTO v_documents,v_collections
      FROM loan.campaigns campaign
      JOIN loan.campaign_documents assignment ON assignment.workspace_id=campaign.workspace_id AND assignment.campaign_id=campaign.id
      JOIN loan.documents reference ON reference.workspace_id=assignment.workspace_id AND reference.id=assignment.document_id
        AND reference.payload->>'purpose'='Agent reference'
        AND reference.payload->>'product' IN (campaign.product,'All products')
      JOIN loan.context_document_links link ON link.workspace_id=assignment.workspace_id AND link.loan_document_id=assignment.document_id
      JOIN knowledge.curated_documents document ON document.workspace_id=link.workspace_id AND document.document_id=link.knowledge_document_id
      JOIN loan.context_agent_collections access ON access.workspace_id=document.workspace_id AND access.agent_id=p_agent_id AND access.collection_id=document.knowledge_base_id
      WHERE campaign.workspace_id=v_workspace_id AND campaign.id=p_campaign_id AND campaign.agent_id=p_agent_id;
    IF cardinality(v_documents)>1000 THEN RETURN false; END IF;

    -- Curation takes this exact exclusive advisory lock before its first source
    -- insertion. Shared locks also avoid a missing-source phantom at first publish.
    -- Do not take curated-version row locks: publishers hold them before source
    -- admission, and published Q&A/version content is already immutable.
    FOREACH v_document_id IN ARRAY v_documents LOOP
        PERFORM pg_advisory_xact_lock_shared(hashtextextended(v_workspace_id::text||':curated-document:'||v_document_id::text,0));
    END LOOP;

    -- Stable order: collection then source. The ingestion worker itself locks
    -- source before run/version writes; holding source therefore fences its
    -- replacement publication and current-version archival without a cycle.
    PERFORM knowledge_base_id FROM knowledge.knowledge_bases
      WHERE workspace_id=v_workspace_id AND knowledge_base_id=ANY(v_collections)
      ORDER BY knowledge_base_id FOR SHARE;
    PERFORM source_id FROM knowledge.sources
      WHERE workspace_id=v_workspace_id AND source_id=ANY(v_documents)
      ORDER BY source_id FOR SHARE;
    RETURN true;
END
$body$;
REVOKE ALL ON FUNCTION loan.lock_context_knowledge(text,text) FROM PUBLIC,durbash_app,durbash_worker;
GRANT EXECUTE ON FUNCTION loan.lock_context_knowledge(text,text) TO durbash_app;
COMMENT ON FUNCTION loan.lock_context_knowledge(text,text) IS 'Transaction-scoped shared locks on only the current tenant campaign assigned knowledge. Fences first/replacement publication and archival through tool execution or bounded reply sending; no general knowledge mutation grant.';
