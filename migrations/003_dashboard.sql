-- People who sign in to the dashboard. Each belongs to one sender.
CREATE TABLE users (
    id text COLLATE "C" PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL REFERENCES senders,
    email text NOT NULL,
    password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email ON users (lower(email));
CREATE INDEX users_by_sender ON users (sender_id);

CREATE TABLE sessions (
    -- Like API keys, only a fingerprint is kept.
    fingerprint text PRIMARY KEY,
    sender_id text COLLATE "C" NOT NULL REFERENCES senders,
    -- Empty for a demo visitor, who has no account.
    user_id text COLLATE "C" REFERENCES users,
    expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_by_expiry ON sessions (expires_at);
CREATE INDEX sessions_by_sender ON sessions (sender_id);

-- A demo workspace is an ordinary sender with an end.
ALTER TABLE senders ADD COLUMN demo_ends_at timestamptz;
CREATE INDEX senders_by_demo_end ON senders (demo_ends_at)
    WHERE demo_ends_at IS NOT NULL;

-- A receiver inside Retrybell, for the demo. This is a name from a fixed list
-- and not an address, so the rules for private addresses need no exception.
ALTER TABLE endpoints ADD COLUMN built_in_receiver text
    CHECK (built_in_receiver IN ('healthy', 'slow', 'recovers', 'failing', 'gone'));

-- For finding one customer's deliveries, and for removing old workspaces.
CREATE INDEX deliveries_by_endpoint ON deliveries (endpoint_id, id);
CREATE INDEX events_by_sender ON events (sender_id, id);
CREATE INDEX endpoints_by_sender ON endpoints (sender_id);
CREATE INDEX api_keys_by_sender ON api_keys (sender_id);
