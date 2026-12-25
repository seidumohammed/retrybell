-- IDs sort by the time they were made. The "C" collation keeps that true on
-- every server, whatever language it is set to.

CREATE TABLE senders (
    id text COLLATE "C" PRIMARY KEY,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
    id text COLLATE "C" PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL REFERENCES senders,
    name text NOT NULL,
    -- Only a fingerprint is kept, so a stolen database holds no usable keys.
    fingerprint text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

CREATE TABLE customers (
    id text COLLATE "C" PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL REFERENCES senders,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, sender_id)
);
CREATE INDEX customers_by_sender ON customers (sender_id, id);

-- The two-column links below make the database itself refuse a row that joins
-- one sender's data to another's.

CREATE TABLE endpoints (
    id text COLLATE "C" PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL,
    customer_id text COLLATE "C" NOT NULL,
    url text NOT NULL,
    -- An empty list means every type of event.
    event_types text[] NOT NULL DEFAULT '{}',
    encrypted_secret text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    UNIQUE (id, sender_id),
    FOREIGN KEY (customer_id, sender_id) REFERENCES customers (id, sender_id)
);
CREATE INDEX endpoints_by_customer ON endpoints (customer_id, id)
    WHERE deleted_at IS NULL;

CREATE TABLE events (
    id text COLLATE "C" PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL,
    customer_id text COLLATE "C" NOT NULL,
    type text NOT NULL,
    occurred_at timestamptz NOT NULL,
    -- The exact text that is signed and sent. Kept as text because jsonb would
    -- reorder it.
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, sender_id),
    FOREIGN KEY (customer_id, sender_id) REFERENCES customers (id, sender_id)
);

CREATE TABLE deliveries (
    id text COLLATE "C" PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL,
    event_id text COLLATE "C" NOT NULL,
    endpoint_id text COLLATE "C" NOT NULL,
    status text NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'sending', 'delivered', 'failed', 'cancelled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK ((finished_at IS NULL) = (status IN ('waiting', 'sending'))),
    UNIQUE (event_id, endpoint_id),
    FOREIGN KEY (event_id, sender_id) REFERENCES events (id, sender_id),
    FOREIGN KEY (endpoint_id, sender_id) REFERENCES endpoints (id, sender_id)
);
CREATE INDEX deliveries_by_sender ON deliveries (sender_id, id);
CREATE INDEX deliveries_unfinished ON deliveries (endpoint_id)
    WHERE status IN ('waiting', 'sending');

CREATE TABLE attempts (
    delivery_id text COLLATE "C" NOT NULL REFERENCES deliveries,
    number integer NOT NULL CHECK (number > 0),
    started_at timestamptz NOT NULL,
    duration_ms integer NOT NULL CHECK (duration_ms >= 0),
    -- What went wrong, or 'delivered'.
    result text NOT NULL,
    status_code integer,
    -- The start of the receiver's reply, for finding problems.
    reply text,
    PRIMARY KEY (delivery_id, number)
);

CREATE FUNCTION refuse_attempt_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'attempts are never edited';
END;
$$;
CREATE TRIGGER attempts_never_change BEFORE UPDATE ON attempts
    FOR EACH ROW EXECUTE FUNCTION refuse_attempt_change();
