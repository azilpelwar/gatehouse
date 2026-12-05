---
description: "Build one slice from docs/PLAN.md, tests first, then stop for the human to commit"
argument-hint: "<slice-name>"
---

# /slice

Arguments: $ARGUMENTS

Build ONE slice from docs/PLAN.md, tests first.

1. Re-read the slice in docs/PLAN.md and its endpoints in docs/API.md.
2. Migration: add the next numbered file in `migrations/` with tables, constraints, indexes (correctness rule).
3. Write the tests from the slice's test list in `test/<module>.test.ts`. Run them — they should fail.
4. Implement `src/modules/<module>/` — schema.ts (zod), repo.ts (SQL), service.ts (rules + transactions), routes.ts.
   Register routes in `buildApp()`.
5. Run `make check` until green. Do not weaken tests to pass.
6. Run the `reviewer` subagent on this slice's diff, then self-review against `harness/rules/security.md` and `harness/rules/correctness.md`: ownership in every query? transactions? input limits?
   Fix anything missing and add a test for it.
7. Update docs/API.md if anything differs from the plan. Mark the slice done in docs/PLAN.md.
8. Do not commit. Start the reply with the review flag: 🔴 if the slice touches auth, money/stock/seats/holds,
   concurrency or expiry (name the queries, locks, limits and status codes to check against SPEC.md), otherwise 🟡
   (name the 2–3 things to spot-check). Then reply: endpoints done, test count, anything deferred, then the "Ready to commit" block
   with suggested message `feat(<module>): <summary>`.
