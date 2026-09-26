-- Local development access only. Production memberships are provisioned separately.
-- This grants access to an empty loan workspace; it never inserts demo customers.
UPDATE iam.workspace_memberships AS membership
SET permissions = ARRAY(
    SELECT DISTINCT permission
    FROM unnest(membership.permissions || ARRAY['loan:read', 'loan:write']::text[]) AS permission
    ORDER BY permission
), permissions_version = membership.permissions_version + 1
WHERE (membership.workspace_id, membership.principal_id) IN (
    ('00000000-0000-7000-8000-000000000001'::uuid, '00000000-0000-7000-8000-000000000101'::uuid),
    ('00000000-0000-7000-8000-000000000002'::uuid, '00000000-0000-7000-8000-000000000102'::uuid)
) AND NOT permissions @> ARRAY['loan:read', 'loan:write']::text[];
