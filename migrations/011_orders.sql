-- Orders slice: orders, their line items, tickets and idempotency keys (docs/PLAN.md slice 5, D-027, D-031, D-053).
-- `tickets` is pulled forward from slice 6 because free orders issue their tickets in this slice.
-- No foreign key here uses ON DELETE CASCADE towards users, events or ticket types: none of those are deleted while
-- they have orders or tickets, and NO ACTION makes an accidental delete fail loudly instead of erasing sales.

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id),
  event_id uuid NOT NULL REFERENCES events (id),
  -- Denormalised from the event (copied from the event row the order locked) for the org order list.
  -- No foreign key on purpose, same reasoning as webhook_events (009, D-060): the FK check would take FOR KEY SHARE
  -- on the orgs row at insert time, after this order's membership/event locks, which conflicts with member changes
  -- that hold the org row FOR UPDATE (L1) and then lock memberships. Orgs are never deleted.
  org_id uuid NOT NULL,
  total_cents bigint NOT NULL CHECK (total_cents >= 0),
  status text NOT NULL CHECK (
    status IN ('pending', 'paid', 'cancelled', 'expired', 'partially_refunded', 'refunded')
  ),
  -- Hold deadline. NULL only for orders created directly as paid (free orders, D-027); a pending order always has one.
  expires_at timestamptz,
  -- Last four digits of the card used to pay; never the full number. NULL until paid, and for free orders.
  card_last4 text CHECK (card_last4 ~ '^[0-9]{4}$'),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT orders_pending_has_expiry CHECK (status <> 'pending' OR expires_at IS NOT NULL)
);
-- GET /me/orders: WHERE user_id = $1 ORDER BY created_at, id (keyset). Also serves the user_id foreign key.
CREATE INDEX orders_user_created_idx ON orders (user_id, created_at, id);
-- Org order list: WHERE org_id = $1 ORDER BY created_at, id (keyset).
CREATE INDEX orders_org_created_idx ON orders (org_id, created_at, id);
-- The event_id foreign key, and finding an event's orders when the event is cancelled.
CREATE INDEX orders_event_idx ON orders (event_id);
-- Expiry sweeper: WHERE status = 'pending' AND expires_at <= now(). Small: only live holds are indexed.
CREATE INDEX orders_pending_expires_idx ON orders (expires_at) WHERE status = 'pending';

-- One row per ticket type in an order. Immutable after insert: operations read an order's ticket types before
-- locking them (L3) and then lock the order (L4), so these rows must never change (docs/ARCHITECTURE.md lock order).
CREATE TABLE order_items (
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  ticket_type_id uuid NOT NULL REFERENCES ticket_types (id),
  -- Same upper bound as ticket_types.quantity.
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  -- Unit price at order time; later price edits don't change existing orders.
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
  -- Request lines are summed per ticket type before insert, so one row per (order, type).
  PRIMARY KEY (order_id, ticket_type_id)
);
-- Pending orders holding a given ticket type (inline expiry discovery, D-053). Also serves the ticket_type_id FK.
CREATE INDEX order_items_type_order_idx ON order_items (ticket_type_id, order_id);

CREATE TABLE tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL for comp tickets imported from CSV (later slice).
  order_id uuid REFERENCES orders (id),
  event_id uuid NOT NULL REFERENCES events (id),
  ticket_type_id uuid NOT NULL REFERENCES ticket_types (id),
  holder_email text NOT NULL CHECK (length(holder_email) BETWEEN 3 AND 254),
  holder_name text NOT NULL CHECK (length(holder_name) <= 200),
  -- 32 random bytes as unpadded base64url = 43 characters (SPEC: at least 128 bits). Unique: check-in looks it up.
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9_-]{43}$'),
  status text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'void', 'checked_in')),
  -- Unit price paid; 0 for free tickets and comps.
  price_cents bigint NOT NULL CHECK (price_cents >= 0),
  checked_in_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A check-in time exists exactly when the ticket is checked in.
  CONSTRAINT tickets_checked_in_at_matches CHECK ((status = 'checked_in') = (checked_in_at IS NOT NULL))
);
-- Tickets of an order, in issue order. Also serves the order_id foreign key.
CREATE INDEX tickets_order_created_idx ON tickets (order_id, created_at, id);
-- Event attendee list: WHERE event_id = $1 ORDER BY created_at, id (keyset). Also serves the event_id foreign key.
CREATE INDEX tickets_event_created_idx ON tickets (event_id, created_at, id);
-- GET /me/tickets: WHERE lower(holder_email) = lower($1) ORDER BY created_at, id (keyset).
CREATE INDEX tickets_holder_email_created_idx ON tickets (lower(holder_email), created_at, id);
-- The ticket_type_id foreign key.
CREATE INDEX tickets_type_idx ON tickets (ticket_type_id);

-- Idempotency-Key replay store. Only 2xx responses are stored, inserted in the same transaction as the write they
-- record, so a key exists if and only if its write committed. The primary key is the "one write per key" guarantee.
CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL REFERENCES users (id),
  scope text NOT NULL CHECK (scope IN ('create_order', 'refund')),
  -- Printable ASCII (0x20-0x7E), 1 to 255 characters.
  key text NOT NULL CHECK (key ~ '^[ -~]{1,255}$'),
  -- sha256 (hex) of the normalised request: the same key with a different request is rejected, not replayed.
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response_status integer NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, scope, key)
);
-- Purge of keys older than 48 h (D-031): WHERE created_at < now() - interval '48 hours'.
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
