# test/human — the human's own tests

Tests in this folder are written by the human, not the agent. They pin down the rules that are easy to get wrong
(limits, expiry, idempotency, ownership), so the agent is not the only one grading its work.

- The agent must not edit or delete anything here (`.claude/settings.json` denies it, and the core rule says so).
- They run with the normal suite (`npm test`, `make check`). If one fails, the agent fixes the code or asks you.
- Use the same helpers as the other tests: `import { createUser, authHeader } from '../helpers/...'`.
