---
description: HTTP API contract rules — routes, status codes, response and error shapes
globs: src/modules/**,src/plugins/**,docs/API.md
alwaysApply: false
---

# API contract

Clients and integration tests call the HTTP API. A wrong status code or field name breaks them even if the logic is right.

## Match the spec literally
- Use the spec's exact paths, field names and casing. If the spec says `createdAt`, never return `created_at`.
- Map DB snake_case to API shape in the repo/service layer, once.
- If the spec gives an example response, the response must have exactly that shape.

## Status codes (unless the spec says otherwise)
| Situation | Code |
|---|---|
| Read OK | 200 |
| Created | 201 (+ return the created resource) |
| Deleted / no body | 204 |
| Validation failed / malformed JSON | 400 |
| Missing/invalid/expired token | 401 |
| Authenticated but not allowed (role) | 403 |
| Not found OR owned by someone else | 404 |
| Duplicate (unique violation, e.g. email taken) | 409 |
| Business rule violated (e.g. insufficient funds) | 422 (or what spec says) |
| Rate limited | 429 |
| Unexpected | 500 — generic message, details only in logs |

## Error shape (one shape everywhere)
```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Human readable", "details": [] } }
```
If the spec defines a different error shape, use the spec's and update this rule's example in docs/DECISIONS.md.
The global error handler maps: zod errors → 400, pg `23505` → 409, pg `23503` → 404/422, AppError → its code.

## Lists
- Paginate every list: `?limit=` (default 20, max 100) and `?offset=` or cursor — whichever the spec uses.
- Deterministic order (`ORDER BY created_at DESC, id DESC`).

## Types
- Money: integer minor units (cents) or `NUMERIC` serialized as string — never JS float. Follow the spec's format.
- IDs: UUID (`gen_random_uuid()`) unless the spec shows integers.
- Timestamps: ISO 8601 UTC strings.
