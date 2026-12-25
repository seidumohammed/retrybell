-- How an endpoint has been doing lately. The queue uses this to share places
-- fairly. It is kept here so that losing Redis does not lose it.
ALTER TABLE endpoints
    -- A running average that favours new attempts. Empty until the first one.
    ADD COLUMN usual_ms integer CHECK (usual_ms >= 0),
    ADD COLUMN failures_in_a_row integer NOT NULL DEFAULT 0,
    -- When the first of those failures happened.
    ADD COLUMN failing_since timestamptz,
    -- Set while the endpoint rests, and kept until a test delivery succeeds.
    ADD COLUMN rests_until timestamptz,
    ADD COLUMN rests_in_a_row integer NOT NULL DEFAULT 0;
