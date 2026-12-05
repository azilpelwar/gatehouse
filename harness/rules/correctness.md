---
description: Correctness under concurrency and load — transactions, locks, idempotency, pooling
globs: src/modules/**,src/db/**,migrations/**
alwaysApply: false
---

# Correctness under load

Load tests send many requests at once. Code that works one-at-a-time can corrupt data in parallel.

## Race conditions (read-modify-write)
Bad: `SELECT balance` → compute in JS → `UPDATE balance = <new>` — two requests overwrite each other.
Good, pick one:
- Atomic: `UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1 RETURNING *` (0 rows → 422).
- Locked: inside `withTransaction`: `SELECT ... FOR UPDATE`, check, then `UPDATE`.
- When locking multiple rows (e.g. transfers), lock in a consistent order (sort ids) to avoid deadlocks.

## Transactions
- Any operation that writes more than one row/table uses `withTransaction(async (client) => ...)`.
- Use the transaction's `client`, never the pool, inside the callback.
- Release clients always (`finally`). A leaked client = pool exhaustion under load.

## Constraints in the DB, not only in code
- `UNIQUE` for things that must be unique (email, idempotency key). Handle 23505 → 409.
- `CHECK (amount > 0)`, `CHECK (balance >= 0)` where the domain requires it.
- `NOT NULL` by default. Foreign keys with explicit `ON DELETE` behaviour.
- Index every foreign key and every column used in WHERE/ORDER BY of list endpoints.

## Idempotency
- If the spec mentions retries or `Idempotency-Key`: store key + user + response in a table with a UNIQUE
  constraint; replay the stored response on repeat. Insert the key inside the same transaction as the write.

## Pool and server
- One `pg.Pool`, `max` from env (default 20). Statement timeout (e.g. 5s) to stop runaway queries.
- Graceful shutdown: on SIGTERM close Fastify, then the pool.
- No in-memory state for anything shared (counters, sessions, caches) — it breaks with concurrency and restarts.

## Tests
- For every write that changes a shared value, add a concurrency test: fire 20–50 parallel requests with
  `Promise.all` and assert the final state is exact (no lost updates, no negative balance).
