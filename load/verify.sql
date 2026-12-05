-- Inventory and ledger invariants (SPEC:191, SPEC:266). Each query returns the rows that VIOLATE an invariant, so
-- a healthy database prints nothing but the final summary. load/bench.sh fails the run if any check has rows.
-- Run: psql -v ON_ERROR_STOP=1 -f load/verify.sql

\pset footer off
\echo '== 1. sold_count = live tickets (valid or checked_in) of the type'
SELECT tt.id, tt.sold_count, count(t.id) FILTER (WHERE t.status <> 'void') AS recount
  FROM ticket_types tt LEFT JOIN tickets t ON t.ticket_type_id = tt.id
 GROUP BY tt.id HAVING tt.sold_count <> count(t.id) FILTER (WHERE t.status <> 'void');

\echo '== 2. held_count = units in pending orders of the type'
SELECT tt.id, tt.held_count, coalesce(sum(oi.quantity) FILTER (WHERE o.status = 'pending'), 0) AS recount
  FROM ticket_types tt
  LEFT JOIN order_items oi ON oi.ticket_type_id = tt.id
  LEFT JOIN orders o ON o.id = oi.order_id
 GROUP BY tt.id HAVING tt.held_count <> coalesce(sum(oi.quantity) FILTER (WHERE o.status = 'pending'), 0);

\echo '== 3. no oversell: sold + held <= quantity'
SELECT id, quantity, sold_count, held_count FROM ticket_types WHERE sold_count + held_count > quantity;

\echo '== 4. every order that was ever paid has exactly one payment entry, of its total'
SELECT o.id, o.total_cents, count(l.id) AS payments, sum(l.amount_cents) AS paid
  FROM orders o LEFT JOIN ledger_entries l ON l.order_id = o.id AND l.type = 'payment'
 WHERE o.paid_at IS NOT NULL AND o.total_cents > 0
 GROUP BY o.id HAVING count(l.id) <> 1 OR sum(l.amount_cents) <> o.total_cents;

\echo '== 5. no payment entry for an order that was never paid'
SELECT l.id, l.order_id FROM ledger_entries l JOIN orders o ON o.id = l.order_id
 WHERE l.type = 'payment' AND o.paid_at IS NULL;

\echo '== 6. per org: gross = totals of orders ever paid; refunded = prices of tickets voided by a refund'
WITH gross AS (
  SELECT org_id, sum(total_cents) AS cents FROM orders WHERE paid_at IS NOT NULL GROUP BY org_id
), ledger AS (
  SELECT org_id,
         sum(amount_cents) FILTER (WHERE type = 'payment') AS gross_cents,
         sum(amount_cents) FILTER (WHERE type = 'refund') AS refunded_cents
    FROM ledger_entries GROUP BY org_id
), voided AS (
  SELECT r.org_id, sum(t.price_cents) AS cents
    FROM refunds r JOIN refund_tickets rt ON rt.refund_id = r.id JOIN tickets t ON t.id = rt.ticket_id
   GROUP BY r.org_id
)
SELECT g.org_id, g.cents AS orders_paid, l.gross_cents, v.cents AS voided, l.refunded_cents
  FROM gross g LEFT JOIN ledger l USING (org_id) LEFT JOIN voided v USING (org_id)
 WHERE coalesce(l.gross_cents, 0) <> g.cents OR coalesce(l.refunded_cents, 0) <> coalesce(v.cents, 0);

\echo '== 7. each refund entry equals its refund, and every refunded ticket is void'
SELECT r.id, r.amount_cents, sum(t.price_cents) AS tickets, bool_and(t.status = 'void') AS all_void
  FROM refunds r JOIN refund_tickets rt ON rt.refund_id = r.id JOIN tickets t ON t.id = rt.ticket_id
 GROUP BY r.id HAVING r.amount_cents <> sum(t.price_cents) OR NOT bool_and(t.status = 'void');

\echo '== 8. orders with tickets are paid / partially_refunded / refunded; pending orders have none'
SELECT o.id, o.status, count(t.id) AS tickets FROM orders o JOIN tickets t ON t.order_id = o.id
 WHERE o.status NOT IN ('paid', 'partially_refunded', 'refunded') GROUP BY o.id;

\echo '== summary (not a check)'
SELECT (SELECT count(*) FROM events WHERE status = 'published') AS published_events,
       (SELECT count(*) FROM tickets) AS tickets,
       (SELECT count(*) FROM tickets WHERE status = 'void') AS void_tickets,
       (SELECT count(*) FROM ledger_entries) AS ledger_entries,
       (SELECT count(*) FROM orders WHERE status = 'pending') AS pending_orders,
       (SELECT coalesce(sum(held_count), 0) FROM ticket_types) AS held_units;
