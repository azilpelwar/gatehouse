---
description: "Build one slice from docs/PLAN.md, tests first, with parallel subagents for independent files, then stop for the human to commit"
argument-hint: "<slice-name>"
---

# /slice

Arguments: $ARGUMENTS

Build ONE slice from docs/PLAN.md, tests first. Independent parts run in parallel subagents; you (the main agent)
own the plan, the shared files, every DB/test run, the join and the review.

1. Re-read the slice in docs/PLAN.md and its endpoints in docs/API.md, including every `[CR-n.k]` line merged into
   it and the `## CR integration` checklist items for this slice: they are part of the slice's scope and tests.
2. **Task split (no code yet).** List the slice's tasks, each with the exact files it owns (creates or edits).
   Typical tasks: (a) migration `migrations/NNN_<module>.sql` (next free number), (b) tests `test/<module>.test.ts`
   from the slice's test list, (c) `src/modules/<module>/` schema.ts + repo.ts + service.ts + routes.ts,
   (d) the docs/API.md section. Split (c) further only if it has sub-resources with disjoint files.
   **You keep the shared files**: `src/app.ts` (route registration), `src/lib/errors.ts`, `src/plugins/*`,
   `docs/PLAN.md`, `docs/DECISIONS.md`. Two tasks may run in parallel only if their file lists do not overlap.
   Write the module's public interface (exported function names and types, error codes used) into the task prompts
   so parallel tasks agree on it.
3. **Wave 1 — red.** In ONE message, launch subagents (Task tool) for the migration (a) and the tests (b), plus the
   docs task (d) if the API needs no change from the plan. Each prompt: the slice name, its PLAN.md/API.md
   sections, the files it owns, "edit only these files", and the rules: `AGENTS.md`, `harness/rules/correctness.md`,
   `harness/rules/security.md`, `harness/rules/testing.md`. Then YOU apply the migration and run the tests —
   they must fail for the right reason (missing routes, not syntax). Snapshot them for the gate:
   `mkdir -p .harness && cp test/<module>.test.ts .harness/<module>.wave1.test.ts` (.harness/ is gitignored).
4. **Wave 2 — green.** Launch the implementation subagent(s) (c) in ONE message, giving them the test file path.
   Meanwhile, register routes in `buildApp()` and add any error codes yourself.
5. **Join and validation gate (mandatory — the result must be at least as good as a single-agent run).**
   Subagent summaries are claims, not evidence. For EVERY subagent task:
   - Read its full diff (`git diff` + new files), never just its summary.
   - Check it against the slice's SPEC.md lines and every item in the PLAN.md test list: each listed test exists
     and asserts the exact status, error code and response fields; each endpoint matches docs/API.md.
   - Cross-module consistency: error codes from `src/lib/errors.ts` (no new ad-hoc strings), shared helpers used
     instead of re-implemented (pagination, auth/role guards, local-time, emit), naming and types match other
     modules, the interface the other tasks call actually exists with that signature.
   - Money / inventory / holds / check-in / ownership paths: every write in a transaction, the right
     `SELECT … FOR UPDATE` (sorted lock order), tenant/ownership filter in every query, input limits enforced.
   - Tests: they failed in Wave 1 for the right reason and pass now; `diff .harness/<module>.wave1.test.ts test/<module>.test.ts` —
     no test deleted, skipped (`.skip`/`.todo`), loosened (weaker assertion, status range instead of exact code)
     or moved into the implementer's files. If a test was wrong, fix it yourself and say why.
   Fix any gap yourself or re-run that task with a corrected prompt. Then `make check` until green.
   **Do not continue to step 6 until every task passes this gate.**
6. Run the `reviewer` subagent on this slice's diff, then self-review against `harness/rules/security.md` and
   `harness/rules/correctness.md`: ownership in every query? transactions? input limits? Fix anything missing and
   add a test for it.
7. Update docs/API.md if anything differs from the plan. Mark the slice done in docs/PLAN.md. Tick each CR checklist
   item for this slice whose test now passes; list any left unticked and why in the reply.
8. Do not commit. Start the reply with the review flag: 🔴 if the slice touches auth, money/stock/seats/holds,
   concurrency or expiry (name the queries, locks, limits and status codes to check against SPEC.md), otherwise 🟡
   (name the 2–3 things to spot-check). Then a **Validation** table: one row per subagent task — files, what you checked (spec
   lines, tests, consistency, locking), what you fixed or re-ran. Then: endpoints done, test count, anything deferred, then the "Ready to commit" block with suggested message `feat(<module>): <summary>`.
   Remind the human to `/clear` after committing.

**Subagent rules (put them in every prompt):** never run tests, `make`, migrations, `docker` or anything that
touches the database — only the main agent does; edit only the files you were given; do not commit; report the
files changed and any assumption about the interface. An agent without subagents (e.g. Codex) does the same tasks
in sequence, in the same order.
