-- due_at answers one question: when should a worker next look at this?
--   waiting: when the next attempt may start
--   sending: when the worker's loan ends, in case that worker has died
-- Finished and held deliveries have none.

ALTER TABLE deliveries
    ADD COLUMN due_at timestamptz,
    ADD COLUMN attempts_started integer NOT NULL DEFAULT 0;

UPDATE deliveries d SET
    due_at = CASE WHEN d.finished_at IS NULL THEN date_trunc('milliseconds', now()) END,
    attempts_started = (SELECT count(*) FROM attempts a WHERE a.delivery_id = d.id);

ALTER TABLE deliveries
    DROP CONSTRAINT deliveries_status_check,
    DROP CONSTRAINT deliveries_check,
    ADD CONSTRAINT deliveries_status CHECK (status IN
        ('waiting', 'sending', 'held', 'delivered', 'failed', 'cancelled')),
    ADD CONSTRAINT deliveries_finished CHECK
        ((finished_at IS NULL) = (status IN ('waiting', 'sending', 'held'))),
    ADD CONSTRAINT deliveries_due CHECK
        ((due_at IS NOT NULL) = (status IN ('waiting', 'sending')));

DROP INDEX deliveries_unfinished;
CREATE INDEX deliveries_unfinished ON deliveries (endpoint_id)
    WHERE finished_at IS NULL;
CREATE INDEX deliveries_by_due ON deliveries (due_at, id) WHERE due_at IS NOT NULL;

-- Unknown when a worker died during the attempt.
ALTER TABLE attempts ALTER COLUMN duration_ms DROP NOT NULL;

ALTER TABLE endpoints
    ADD COLUMN paused_at timestamptz,
    ADD COLUMN pause_reason text;

-- A sender's own key for an event, so that asking twice adds it once.
CREATE TABLE repeat_keys (
    sender_id text COLLATE "C" NOT NULL REFERENCES senders,
    key text COLLATE "C" NOT NULL,
    content_fingerprint text NOT NULL,
    event_id text COLLATE "C" NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (sender_id, key),
    -- Checked at the end, because the key is claimed before the event is saved.
    FOREIGN KEY (event_id, sender_id) REFERENCES events (id, sender_id)
        DEFERRABLE INITIALLY DEFERRED
);
