-- Data invariants checked after the red-team run (and after a load test). Every query prints one line per
-- violating row, prefixed VIOLATION; a clean database prints only the OK lines.
\echo OK verify.sql start

-- 1. No oversell: sold + held never exceeds quantity, counters never negative (SPEC:185, 191).
SELECT 'VIOLATION oversell ' || id || ' sold=' || sold_count || ' held=' || held_count || ' qty=' || quantity
FROM ticket_types WHERE sold_count + held_count > quantity OR sold_count < 0 OR held_count < 0;

-- 2. sold_count equals the number of non-void tickets of the type (paid, comps, checked-in).
SELECT 'VIOLATION sold_count ' || tt.id || ' counter=' || tt.sold_count || ' tickets=' || COALESCE(t.n, 0)
FROM ticket_types tt
LEFT JOIN (SELECT ticket_type_id, count(*) AS n FROM tickets WHERE status <> 'void' GROUP BY ticket_type_id) t ON t.ticket_type_id = tt.id
WHERE tt.sold_count <> COALESCE(t.n, 0);

-- 3. held_count equals the units in pending orders.
SELECT 'VIOLATION held_count ' || tt.id || ' counter=' || tt.held_count || ' pending_units=' || COALESCE(p.n, 0)
FROM ticket_types tt
LEFT JOIN (SELECT oi.ticket_type_id, sum(oi.quantity) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id
           WHERE o.status = 'pending' GROUP BY oi.ticket_type_id) p ON p.ticket_type_id = tt.id
WHERE tt.held_count <> COALESCE(p.n, 0);

-- 4. One ticket per unit for every order that was paid (SPEC:226, 228); none for orders never paid.
SELECT 'VIOLATION tickets_per_unit order=' || o.id || ' status=' || o.status || ' units=' || u.n || ' tickets=' || COALESCE(t.n, 0)
FROM orders o
JOIN (SELECT order_id, sum(quantity) AS n FROM order_items GROUP BY order_id) u ON u.order_id = o.id
LEFT JOIN (SELECT order_id, count(*) AS n FROM tickets GROUP BY order_id) t ON t.order_id = o.id
WHERE (o.paid_at IS NOT NULL AND COALESCE(t.n, 0) <> u.n) OR (o.paid_at IS NULL AND COALESCE(t.n, 0) <> 0);

-- 5. Exactly one payment ledger entry per paid order with amount = total; none for unpaid (SPEC:228, 266).
SELECT 'VIOLATION payment_entries order=' || o.id || ' status=' || o.status || ' total=' || o.total_cents || ' entries=' || COALESCE(l.n, 0) || ' sum=' || COALESCE(l.s, 0)
FROM orders o
LEFT JOIN (SELECT order_id, count(*) AS n, sum(amount_cents) AS s FROM ledger_entries WHERE type = 'payment' GROUP BY order_id) l ON l.order_id = o.id
WHERE (o.paid_at IS NOT NULL AND o.total_cents > 0 AND (COALESCE(l.n, 0) <> 1 OR l.s <> o.total_cents))
   OR (o.paid_at IS NOT NULL AND o.total_cents = 0 AND COALESCE(l.n, 0) <> 0)
   OR (o.paid_at IS NULL AND COALESCE(l.n, 0) <> 0);

-- 6. Refund ledger entries equal the refunds, and refunded amounts equal the voided tickets' prices (SPEC:259, 266).
SELECT 'VIOLATION refund_entries refund=' || r.id || ' amount=' || r.amount_cents || ' ticket_sum=' || COALESCE(t.s, 0)
FROM refunds r
LEFT JOIN (SELECT rt.refund_id, sum(tk.price_cents) AS s FROM refund_tickets rt JOIN tickets tk ON tk.id = rt.ticket_id GROUP BY rt.refund_id) t ON t.refund_id = r.id
WHERE r.amount_cents <> COALESCE(t.s, 0);
SELECT 'VIOLATION refund_ledger org=' || x.org_id || ' refunds=' || x.r || ' ledger=' || x.l
FROM (SELECT o.id AS org_id, (SELECT COALESCE(sum(amount_cents), 0) FROM refunds WHERE org_id = o.id) AS r,
                     (SELECT COALESCE(sum(amount_cents), 0) FROM ledger_entries WHERE org_id = o.id AND type = 'refund') AS l
      FROM orgs o) x WHERE x.r <> x.l;
SELECT 'VIOLATION refunded_ticket_not_void ticket=' || tk.id || ' status=' || tk.status
FROM refund_tickets rt JOIN tickets tk ON tk.id = rt.ticket_id WHERE tk.status <> 'void';

-- 7. Order status agrees with its tickets (SPEC:256).
SELECT 'VIOLATION order_status order=' || o.id || ' status=' || o.status || ' void=' || v.nv || ' total=' || v.n
FROM orders o JOIN (SELECT order_id, count(*) AS n, count(*) FILTER (WHERE status = 'void') AS nv FROM tickets GROUP BY order_id) v ON v.order_id = o.id
WHERE (o.status = 'refunded' AND v.nv <> v.n) OR (o.status = 'partially_refunded' AND (v.nv = 0 OR v.nv = v.n)) OR (o.status = 'paid' AND v.nv <> 0);

-- 8. Pending orders always have an expiry; no order both paid and expired/cancelled (SPEC:232).
SELECT 'VIOLATION pending_without_expiry order=' || id FROM orders WHERE status = 'pending' AND expires_at IS NULL;
SELECT 'VIOLATION paid_but_' || status || ' order=' || id FROM orders WHERE paid_at IS NOT NULL AND status IN ('expired', 'cancelled', 'pending');

-- 9. Ticket codes unique and long enough (SPEC:238); checked_in ⇔ checked_in_at (SPEC:289).
SELECT 'VIOLATION duplicate_code ' || code FROM tickets GROUP BY code HAVING count(*) > 1;
SELECT 'VIOLATION short_code ticket=' || id FROM tickets WHERE length(code) < 22;
SELECT 'VIOLATION checkin_mismatch ticket=' || id FROM tickets WHERE (status = 'checked_in') <> (checked_in_at IS NOT NULL);

-- 10. Idempotency: one order per (user, key) (SPEC:221); one webhook delivery row per (webhook, event) (SPEC:335).
SELECT 'VIOLATION idempotency_duplicate user=' || user_id || ' key=' || key FROM idempotency_keys GROUP BY user_id, scope, key HAVING count(*) > 1;
SELECT 'VIOLATION delivery_duplicate webhook=' || webhook_id || ' event=' || event_id FROM webhook_deliveries GROUP BY webhook_id, event_id HAVING count(*) > 1;
SELECT 'VIOLATION attempts_over_5 delivery=' || delivery_id || ' n=' || count(*) FROM webhook_attempts GROUP BY delivery_id HAVING count(*) > 5;

-- 11. Every org has at least one owner (SPEC:150).
SELECT 'VIOLATION no_owner org=' || o.id FROM orgs o WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = o.id AND m.role = 'owner');

-- 12. No full card numbers anywhere (SPEC:227).
SELECT 'VIOLATION card_number_stored order=' || id FROM orders WHERE card_last4 IS NOT NULL AND length(card_last4) <> 4;

-- 13. Teams: depth ≤ 5 and no cycles (Addendum A:65–66).
WITH RECURSIVE walk AS (
  SELECT id, parent_team_id, 1 AS depth, ARRAY[id] AS path FROM teams WHERE parent_team_id IS NULL
  UNION ALL
  SELECT t.id, t.parent_team_id, w.depth + 1, w.path || t.id FROM teams t JOIN walk w ON t.parent_team_id = w.id WHERE NOT t.id = ANY (w.path) AND w.depth < 10
)
SELECT 'VIOLATION team_depth team=' || id || ' depth=' || depth FROM walk WHERE depth > 5;
SELECT 'VIOLATION team_unreachable team=' || t.id FROM teams t WHERE NOT EXISTS (
  WITH RECURSIVE walk AS (
    SELECT id, parent_team_id, 1 AS depth, ARRAY[id] AS path FROM teams WHERE parent_team_id IS NULL
    UNION ALL
    SELECT c.id, c.parent_team_id, w.depth + 1, w.path || c.id FROM teams c JOIN walk w ON c.parent_team_id = w.id WHERE NOT c.id = ANY (w.path) AND w.depth < 10
  ) SELECT 1 FROM walk WHERE walk.id = t.id);

\echo OK verify.sql done
