---
description: Security rules (OWASP API Top 10) — apply to all route, auth and DB code
globs: src/**
alwaysApply: false
---

# Security — assume the API will be attacked

## Broken object-level authorization (the #1 attack)
- Every query for a user-owned resource includes the owner: `WHERE id = $1 AND user_id = $2`.
- Take the user id from the verified JWT only — never from body, query or path.
- Other users' resources return 404 (do not reveal existence).
- Write a test for each resource: user B cannot read/update/delete user A's item.

## Mass assignment
- zod schemas list allowed fields explicitly; strip unknown keys. Never spread `req.body` into SQL or objects.
- Clients can never set: `id`, `userId`, `role`, `balance`, `createdAt`, status fields the server controls.

## Injection
- Parameterized queries only. Dynamic `ORDER BY` / column names come from a whitelist map, never from input.

## Auth
- Passwords: scrypt with per-user random salt, `timingSafeEqual` to compare. Min length 8.
- JWT: HS256, secret from env (a committed default is fine for local dev only; document it as dev-only and require a real secret in production), `exp` ≤ 1h.
  Reject `alg: none`. Verify on every protected route via an `authenticate` preHandler.
- Login errors are identical for "no such user" and "wrong password" (401, same message).
- Never return password hashes or tokens in list/detail responses.

## Input limits
- `bodyLimit` 100kb. String max lengths on every field. Numbers: min/max, integers where expected.
- Reject negative/zero amounts where they make no sense. Validate UUID format on path params (400, not 500).

## Abuse
- `@fastify/rate-limit`: global limit + stricter on `/auth/*` (e.g. 10/min per IP).
- `@fastify/helmet` on. CORS restricted to what the spec needs.

## Leakage
- Error handler never returns stack traces, SQL, or internal messages on 500.
- Logs never contain passwords, tokens, or full card/account numbers. Use pino `redact`.
- No real secrets in the repo. `npm audit --omit=dev` has no high/critical findings.
