---
description: "Find and test edge cases that API clients and integration tests are likely to hit"
argument-hint: "[module]"
---

# /edge-cases [module]

Arguments: $ARGUMENTS

Find behaviour clients and integration tests are likely to exercise that our tests don't cover yet. Scope: the given module, or all if none.

For each endpoint, list cases not yet covered by tests, then write the tests and fix failures:
- Boundaries: 0, 1, max, max+1; empty strings; whitespace-only; unicode; very long strings.
- Pagination: limit=0, limit=1000, negative offset, offset past end, stable ordering.
- State: delete then get (404), update deleted, double create (409), operations on closed/inactive records.
- Money/quantities: decimals, negative, zero, overflow, rounding.
- Concurrency: parallel writes to the same record (correctness rule).
- Dates: invalid formats, timezones, start > end.
- Contract: response has every field the spec lists, no extra internal fields (password_hash, user_id if hidden).

Reply with a table: case → was it broken? → fixed? Then `make check`. Do not commit. Review flag: 🟡 SPOT-CHECK (any case where you chose the expected behaviour yourself, with the SPEC line). End with the "Ready to commit" block, suggested message `test: edge cases for <module>`.
