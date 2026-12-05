-- Covers slice: one cover image per event, stored in Postgres so it survives restarts with no extra volume
-- (docs/PLAN.md slice 12, SPEC:310–315, D-043).
CREATE TABLE event_covers (
  -- One cover per event; a new upload replaces the row (SPEC:314). Events are never deleted (cancel is a status).
  event_id uuid PRIMARY KEY REFERENCES events (id) ON DELETE CASCADE,
  -- Sniffed from the file's bytes, never from the filename or the request's Content-Type (SPEC:312).
  content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  -- 1 byte to 5 MB (5,242,880 bytes, SPEC:313).
  data bytea NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 5242880),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
