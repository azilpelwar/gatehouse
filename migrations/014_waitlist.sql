-- Waitlist slice (docs/PLAN.md slice 8, SPEC:270–274, D-036, docs/API.md "Waitlist contract").
-- Rows are inserted, deleted on leave or promotion, and deleted in bulk when the event is cancelled. Always written
-- while the ticket type row is locked (L3), so `seq` order is commit order.
CREATE TABLE waitlist_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_type_id uuid NOT NULL REFERENCES ticket_types (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Strictly increasing join order; position = 1 + entries of the same type with a smaller seq (computed on read).
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- One entry per user per list (409 already_on_waitlist).
  CONSTRAINT waitlist_entries_one_per_user UNIQUE (ticket_type_id, user_id)
);
-- Promotion (ORDER BY seq LIMIT k) and position counts (seq < mine), per ticket type.
CREATE INDEX waitlist_entries_type_seq_idx ON waitlist_entries (ticket_type_id, seq);
-- The user_id foreign key.
CREATE INDEX waitlist_entries_user_idx ON waitlist_entries (user_id);
