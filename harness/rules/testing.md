---
description: Testing rules — what every endpoint needs, how tests are structured
globs: test/**,src/**
alwaysApply: false
---

# Testing

Tests are how the agent checks its own work. No tests = the human has to check by hand = slow.

## Setup
- Vitest. Tests build the app with `buildApp()` and call `app.inject()` — no network port.
- Real Postgres (compose `db` service), separate database `app_test`. Migrations run once in global setup.
- Reset data between test files with `TRUNCATE ... RESTART IDENTITY CASCADE` — not between every test
  if it slows the suite; tests must create their own data and not depend on order.
- Helpers in `test/helpers/`: `createUser()` → returns `{ user, token }`, `authHeader(token)`.

## Every endpoint gets at least
1. Happy path — status code AND exact response shape (field names, types).
2. Validation — missing field, wrong type, out-of-range value → 400 with the error shape.
3. Auth — no token / bad token → 401.
4. Ownership — another user's resource → 404.
5. Not found — random valid UUID → 404; malformed id → 400.
Plus, where relevant: duplicates (409), business rule violation (422), pagination bounds, concurrency (see correctness rule).

## Style
- One `describe` per endpoint: `describe('POST /accounts', ...)`.
- Test names state behaviour: `it('returns 404 when account belongs to another user')`.
- Assert on the contract, not on internals. Don't mock the DB.
- A failing test is information: fix the code, not the test — unless the test contradicts SPEC.md.

## The human's tests
- `test/human/` holds tests the human wrote. Never edit or delete them (settings deny it). If one fails, the code is
  wrong or the spec reading is: fix the code, or stop and ask.
- `make check` fails on `.only` / `.skip` anywhere in tests.

## Speed
- Whole suite should run in < 30s. If slower, find the slow setup, don't skip tests.
