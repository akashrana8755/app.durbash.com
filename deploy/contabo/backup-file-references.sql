-- Read-only acceptance against the restored database as the bootstrap administrator.
-- Feed psql -X -A -t output into: backup.py check-references RECOVERY_DIRECTORY
SELECT json_build_object(
  'workspaceId', workspace_id::text,
  'storageKey', storage_key,
  'sha256', sha256,
  'byteSize', byte_size
)
FROM loan.lead_attachments WHERE storage_key IS NOT NULL
UNION ALL
SELECT json_build_object(
  'workspaceId', workspace_id::text,
  'storageKey', storage_key,
  'sha256', sha256,
  'byteSize', byte_size
)
FROM loan.library_document_files
UNION ALL
SELECT json_build_object(
  'workspaceId', workspace_id::text,
  'storageKey', storage_key,
  'sha256', storage_sha256,
  'byteSize', storage_byte_size
)
FROM loan.simulator_inbox WHERE storage_key IS NOT NULL;
