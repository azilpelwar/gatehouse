---
description: "Attacker-style review with tests: ID tampering, mass assignment, injection, auth"
---

# /security-review

Act as an attacker reviewing this API (assume real users will probe it). Start by running the `reviewer` subagent for an independent first pass. Use `harness/rules/security.md` as the checklist.

1. List every route with: auth required? ownership enforced in SQL? input schema strict? rate limited?
   Put the table in your reply.
2. For each route, try (by writing tests, not just reading code):
   - ID tampering: user B accesses user A's resource via path/query/body → must be 404.
   - Mass assignment: send `userId`, `role`, `balance`, `id` in the body → must be ignored or 400.
   - Bad input: huge strings, negative numbers, wrong types, invalid UUIDs, malformed JSON, empty body → 400, never 500.
   - Auth: missing token, garbage token, token signed with another secret, expired token → 401.
   - Injection: `' OR 1=1 --` in every string field and query param → treated as data.
3. Check: no stack traces in 500 responses, pino redaction works, no secrets in repo
   (`git grep -nIiE "secret|password|api[_-]?key"` and review), `npm audit --omit=dev`.
   If `web/` exists, also check the UI against the Security section of `harness/rules/ui.md`: no
   `dangerouslySetInnerHTML`, user content rendered as text (add an e2e test that saves `<script>alert(1)</script>`
   as a name and sees it shown as text), no secrets in `web/dist` (`grep -rIiE "secret|password" web/dist`),
   401 logs the user out, `npm --prefix web audit --omit=dev`.
4. Fix every finding, keep the tests in `test/security.test.ts`. `make check` green.
5. Add a "Security" section to docs/ARCHITECTURE.md listing the protections. Do not commit. Review flag: 🔴 REVIEW CAREFULLY (the route table, every finding and its fix, anything left unfixed or accepted). End with the "Ready to commit" block, suggested message `fix(security): ...`. `/redteam` then attacks the running app from outside.
