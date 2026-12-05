-- Webhooks slice: subscriptions, transactional outbox, deliveries and attempts (SPEC:317–341, D-033, D-034, D-060).

CREATE TABLE webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  url text NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  events text[] NOT NULL CHECK (
    cardinality(events) BETWEEN 1 AND 5
    AND events <@ ARRAY['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled']
  ),
  -- 32 random bytes as hex. Needed to sign every delivery, so stored as-is; returned only by the create call (D-034).
  secret text NOT NULL CHECK (secret ~ '^[0-9a-f]{64}$'),
  -- Soft delete: pending deliveries are cancelled and the webhook disappears from every route (D-034).
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Webhook list (keyset on created_at, id) and the fan-out lookup in emit(). Also serves the org_id foreign key for
-- live rows; the plain index below covers deleted ones for ON DELETE CASCADE.
CREATE INDEX webhooks_org_live_idx ON webhooks (org_id, created_at, id) WHERE deleted_at IS NULL;
CREATE INDEX webhooks_org_idx ON webhooks (org_id);

-- Outbox: one row per triggering action, written in the action's transaction. `body` is the exact JSON sent on every
-- attempt, fixed at emit time, so the `id` and the bytes are the same on every retry and after a restart.
-- No foreign key on org_id, on purpose: the FK check would take FOR KEY SHARE on the orgs row at the end of every
-- action that emits, after that action's membership lock (L2m). Member removal takes the org (L1) first and then the
-- membership, so the two would deadlock (D-060). Orgs are never deleted, and emit() only runs for an org it has read.
CREATE TABLE webhook_events (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  type text NOT NULL CHECK (
    type IN ('order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled')
  ),
  body text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX webhook_events_org_idx ON webhook_events (org_id);

-- One row per (event, webhook subscribed at that moment). The worker claims due rows with FOR UPDATE SKIP LOCKED and
-- a lease; only the holder of the current lease token may mark an attempt started or record it (D-060).
CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id uuid NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES webhook_events (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled')),
  -- Attempts started (counted just before the connection opens, or when an attempt fails before connecting).
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  -- True from "attempt `attempts` is about to connect" until its outcome is recorded. A lease that expires while this
  -- is true means the worker died with the outcome unknown: recovery writes that attempt's history row with a null
  -- status. A lease that expires while it is false was an unused claim and costs no attempt (D-061).
  in_flight boolean NOT NULL DEFAULT false,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  locked_until timestamptz,
  lease_token uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Exactly one logical delivery per action per webhook (SPEC:335).
  CONSTRAINT webhook_deliveries_once UNIQUE (webhook_id, event_id)
);
-- Worker claim: WHERE status = 'pending' AND next_attempt_at <= now ORDER BY next_attempt_at.
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_event_idx ON webhook_deliveries (event_id);

-- One row per HTTP attempt; what GET .../deliveries lists.
CREATE TABLE webhook_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL REFERENCES webhook_deliveries (id) ON DELETE CASCADE,
  webhook_id uuid NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 5),
  -- Null when there was no HTTP response (timeout, connection error, blocked address).
  status_code integer CHECK (status_code BETWEEN 100 AND 599),
  -- Internal only, never returned: short reason for a failed attempt.
  error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT webhook_attempts_once UNIQUE (delivery_id, attempt)
);
-- Deliveries list: WHERE webhook_id = $1 ORDER BY created_at, id (keyset).
CREATE INDEX webhook_attempts_webhook_created_idx ON webhook_attempts (webhook_id, created_at, id);
