-- Payments slice: append-only financial records (SPEC:225–228, 263–266, D-048, D-049).
CREATE TABLE ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Copied from the locked order. Orders and ledger entries omit the orgs foreign key
  -- so inserts after the L4 order lock do not acquire an L1 org lock (D-060, D-068).
  org_id uuid NOT NULL,
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE NO ACTION,
  type text NOT NULL CHECK (type IN ('payment', 'refund')),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0 AND (type = 'refund' OR amount_cents > 0)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Org summary and keyset pagination, and the order_id foreign key.
CREATE INDEX ledger_entries_org_created_idx ON ledger_entries (org_id, created_at, id);
CREATE INDEX ledger_entries_order_idx ON ledger_entries (order_id);
-- Every paid order can have at most one payment and can later have multiple partial refunds.
CREATE UNIQUE INDEX ledger_entries_one_payment_idx ON ledger_entries (order_id) WHERE type = 'payment';

CREATE FUNCTION reject_ledger_entry_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Ledger entries are append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER ledger_entries_append_only
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_entry_change();
