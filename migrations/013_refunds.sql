-- Refunds slice (docs/PLAN.md slice 7, SPEC:253–259, D-042, D-048). Also used by event cancellation (slice 9, D-037).
-- org_id has no foreign key, same reasoning as orders.org_id and ledger_entries.org_id (D-060, D-068): it is copied
-- from the order locked in the same transaction, and an FK would take an L1 org lock after L4.
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE NO ACTION,
  org_id uuid NOT NULL,
  -- Sum of the refunded tickets' prices; 0 for free tickets (D-048).
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Refunds of an order; also serves the order_id foreign key.
CREATE INDEX refunds_order_idx ON refunds (order_id, created_at, id);

-- Which tickets a refund voided. A ticket is refunded at most once (UNIQUE ticket_id): the last line of defence
-- against a ticket appearing in two refunds under concurrency.
CREATE TABLE refund_tickets (
  refund_id uuid NOT NULL REFERENCES refunds (id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL UNIQUE REFERENCES tickets (id) ON DELETE NO ACTION,
  PRIMARY KEY (refund_id, ticket_id)
);
