-- Migration 0027: make lease expiry part of outbox completion/failure fences.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE OR REPLACE FUNCTION infra.complete_outbox_event(
    p_workspace_id uuid,
    p_event_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_publish_reference text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_updated_count integer;
BEGIN
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'outbox completion workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid outbox completion fence';
    END IF;

    UPDATE infra.outbox_events AS event
       SET status = 'PUBLISHED',
           published_at = pg_catalog.clock_timestamp(),
           completed_at = pg_catalog.clock_timestamp(),
           publish_reference = p_publish_reference,
           lease_owner = NULL,
           lease_until = NULL
     WHERE event.workspace_id = p_workspace_id
       AND event.event_id = p_event_id
       AND event.status = 'PROCESSING'
       AND event.lease_owner = p_worker_id
       AND event.lease_version = p_lease_version
       AND event.lease_until > pg_catalog.clock_timestamp();

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

CREATE OR REPLACE FUNCTION infra.fail_outbox_event(
    p_workspace_id uuid,
    p_event_id uuid,
    p_worker_id text,
    p_lease_version bigint,
    p_error_code text,
    p_available_at timestamp with time zone
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_updated_count integer;
BEGIN
    IF p_workspace_id IS DISTINCT FROM platform.current_workspace_id() THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'outbox failure workspace does not match tenant context';
    END IF;

    IF p_worker_id IS NULL
       OR pg_catalog.btrim(p_worker_id) = ''
       OR pg_catalog.length(p_worker_id) > 128
       OR p_lease_version IS NULL
       OR p_lease_version < 1
       OR p_error_code IS NULL
       OR pg_catalog.btrim(p_error_code) = ''
       OR pg_catalog.length(p_error_code) > 128
       OR p_available_at IS NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid outbox failure fence or retry metadata';
    END IF;

    UPDATE infra.outbox_events AS event
       SET status = CASE
               WHEN event.attempt_count >= event.max_attempts THEN 'DEAD_LETTER'
               ELSE 'FAILED'
           END,
           available_at = p_available_at,
           last_error = pg_catalog.jsonb_build_object('code', p_error_code),
           completed_at = CASE
               WHEN event.attempt_count >= event.max_attempts
                   THEN pg_catalog.clock_timestamp()
               ELSE NULL
           END,
           lease_owner = NULL,
           lease_until = NULL
     WHERE event.workspace_id = p_workspace_id
       AND event.event_id = p_event_id
       AND event.status = 'PROCESSING'
       AND event.lease_owner = p_worker_id
       AND event.lease_version = p_lease_version
       AND event.lease_until > pg_catalog.clock_timestamp();

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    RETURN v_updated_count = 1;
END
$function$;

ALTER FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text)
    OWNER TO durbash_owner;
ALTER FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone)
    OWNER TO durbash_owner;

REVOKE ALL ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text)
    FROM PUBLIC, durbash_app;
REVOKE ALL ON FUNCTION infra.fail_outbox_event(
    uuid,
    uuid,
    text,
    bigint,
    text,
    timestamp with time zone
) FROM PUBLIC, durbash_app;
GRANT EXECUTE ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text)
    TO durbash_worker;
GRANT EXECUTE ON FUNCTION infra.fail_outbox_event(
    uuid,
    uuid,
    text,
    bigint,
    text,
    timestamp with time zone
) TO durbash_worker;

COMMENT ON FUNCTION infra.complete_outbox_event(uuid, uuid, text, bigint, text) IS
    'Publishes one tenant PROCESSING event only under the matching unexpired worker lease fence.';
COMMENT ON FUNCTION infra.fail_outbox_event(uuid, uuid, text, bigint, text, timestamp with time zone) IS
    'Fails one tenant PROCESSING event only under the matching unexpired worker lease fence.';
