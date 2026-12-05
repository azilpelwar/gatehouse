---
description: "Pre-release checklist: checks, fresh-clone proof, secret scan, docs, optional chat-log export"
---

# /ship

Pre-release checklist. Stop and report at the first failure.

0. Change requests: every `- [ ]` under `## CR integration` in docs/PLAN.md is ticked and its named test exists
   and passes (`grep -n -- '- \[ \] CR-' docs/PLAN.md` returns nothing). Any open item is a FAIL: list them.
1. `make check` — green.
2. `make fresh-clone` — clones the repo into a temp dir, runs only `docker compose up`, waits for `/health`, tears down.
   This proves "starts with only docker compose up". If it fails, fix and repeat.
3. Secrets: `git grep -nIiE "(sk-|ghp_|AKIA|BEGIN .*PRIVATE KEY)"` returns nothing.
3b. Red team: `docs/REDTEAM.md` is newer than the last code change and `make redteam` passes. If not, run `/redteam` first.
4. Docs: README quick start works when followed literally. `/docs` was run after the last code change.
5. Chat logs: raw transcripts are saved to `chat-logs/raw/` before every `/clear` (SessionEnd hook,
   `.claude/hooks/save-chat.sh`) and stay gitignored until now. Run `./scripts/export-claude-logs.sh --raw` to
   catch the current session too, then `make sanitize` and review its report. Then delete the
   `chat-logs/raw/` line (and its comment) from `.gitignore` so the human's final commit includes them.
Start the reply with the review flag at 🔴 REVIEW CAREFULLY: the pass/fail of each item above, docs/REDTEAM.md
   accepted risks, and the README quick start (try it yourself).
6. Do not commit or push. If `git status` is not clean, list the uncommitted files, give a suggested
   commit message, and ask the human to commit and push; `make fresh-clone` only tests committed code,
   so re-run step 2 after they commit. When clean, print the remote URL and the final commit hash.
