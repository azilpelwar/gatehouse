-- Events slice: events and their ticket types (SPEC:153–187, D-020–D-026, D-032).

CREATE TABLE events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 10000),
  -- IANA name as sent (validated by Intl in the app, D-058).
  timezone text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  -- Wall-clock times as echoed back: YYYY-MM-DDTHH:mm, or with :ss when the seconds aren't 0 (D-021).
  starts_at_local text NOT NULL CHECK (starts_at_local ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$'),
  ends_at_local text NOT NULL CHECK (ends_at_local ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$'),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT events_ends_after_starts CHECK (ends_at > starts_at)
);
-- Org event list: WHERE org_id = $1 ORDER BY created_at, id (keyset). Also serves the org_id foreign key and the
-- public list filtered by org slug.
CREATE INDEX events_org_created_idx ON events (org_id, created_at, id);
-- Public event list: published only, oldest first.
CREATE INDEX events_published_created_idx ON events (created_at, id) WHERE status = 'published';

CREATE TABLE ticket_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- SPEC:183, all bounds inclusive. 100,000,000 fits in integer.
  price_cents integer NOT NULL CHECK (price_cents BETWEEN 0 AND 100000000),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  max_per_order integer NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 1000),
  sales_start timestamptz,
  sales_end timestamptz,
  -- Inventory counters (D-032): changed only under SELECT ... FOR UPDATE on this row, locked in id order (D-049).
  sold_count integer NOT NULL DEFAULT 0 CHECK (sold_count >= 0),
  held_count integer NOT NULL DEFAULT 0 CHECK (held_count >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Last line of defence against oversell, and against lowering quantity below sold + held (SPEC:186).
  CONSTRAINT ticket_types_no_oversell CHECK (sold_count + held_count <= quantity),
  CONSTRAINT ticket_types_sales_window CHECK (sales_start IS NULL OR sales_end IS NULL OR sales_end > sales_start)
);
-- Names are unique per event, case-insensitive: CSV import resolves types by name (D-024).
CREATE UNIQUE INDEX ticket_types_event_name_key ON ticket_types (event_id, lower(name));
-- Ticket types of an event, oldest first. Also serves the event_id foreign key.
CREATE INDEX ticket_types_event_created_idx ON ticket_types (event_id, created_at, id);
