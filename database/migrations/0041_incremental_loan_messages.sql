-- Preserve historical messages while separating their writes from UI metadata.
SET LOCAL ROLE durbash_owner;

ALTER TABLE loan.messages ALTER COLUMN position TYPE bigint;
CREATE SEQUENCE loan.message_position_seq AS bigint MINVALUE 0 START WITH 0;
SELECT pg_catalog.setval('loan.message_position_seq',
    COALESCE((SELECT max(position) + 1 FROM loan.messages), 0), false);
ALTER SEQUENCE loan.message_position_seq OWNED BY loan.messages.position;
ALTER TABLE loan.messages
    ALTER COLUMN position SET DEFAULT nextval('loan.message_position_seq'),
    ADD COLUMN occurred_at timestamptz,
    ADD COLUMN direction text GENERATED ALWAYS AS (payload ->> 'direction') STORED,
    ADD COLUMN is_handoff boolean GENERATED ALWAYS AS (
        payload ->> 'direction' = 'note'
        AND starts_with(payload ->> 'text', 'Conversation assigned to')
    ) STORED;
UPDATE loan.messages SET occurred_at = (payload ->> 'at')::timestamptz;
ALTER TABLE loan.messages ALTER COLUMN occurred_at SET NOT NULL;

CREATE INDEX loan_messages_direction_time_idx
    ON loan.messages (workspace_id, contact_id, direction, occurred_at DESC, position DESC);
CREATE INDEX loan_messages_preview_idx
    ON loan.messages (workspace_id, contact_id, position DESC)
    WHERE direction <> 'note';
CREATE INDEX loan_messages_handoff_idx
    ON loan.messages (workspace_id, contact_id, position DESC)
    WHERE is_handoff;
CREATE INDEX loan_messages_template_idx
    ON loan.messages (workspace_id, template_id)
    WHERE template_id IS NOT NULL;

-- Metadata row order can change without deleting stable IDs referenced by history.
DO $ordering$
DECLARE table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'contacts', 'agents', 'templates', 'documents', 'funnels',
        'applications', 'campaigns', 'tasks'
    ] LOOP
        EXECUTE format('ALTER TABLE loan.%I DROP CONSTRAINT %I',
            table_name, table_name || '_workspace_id_position_key');
        EXECUTE format('ALTER TABLE loan.%I ADD CONSTRAINT %I UNIQUE (workspace_id, position) DEFERRABLE INITIALLY DEFERRED',
            table_name, table_name || '_workspace_id_position_key');
    END LOOP;
END
$ordering$;

-- Validate the final metadata graph after an atomic reorder/update/removal.
DO $relationships$
DECLARE reference record;
BEGIN
    FOR reference IN
        SELECT conrelid::regclass AS relation, conname
        FROM pg_constraint
        WHERE contype = 'f' AND connamespace = 'loan'::regnamespace
          AND conrelid <> 'loan.messages'::regclass
    LOOP
        EXECUTE format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',
            reference.relation, reference.conname);
    END LOOP;
END
$relationships$;

REVOKE ALL ON SEQUENCE loan.message_position_seq FROM PUBLIC, durbash_app, durbash_worker;
GRANT USAGE ON SEQUENCE loan.message_position_seq TO durbash_app;
REVOKE UPDATE, DELETE ON loan.messages FROM durbash_app;

COMMENT ON TABLE loan.messages IS
    '@tenant Append-only loan UI transcript. Individual inserts and indexed contact pages are independent of metadata revisions.';
