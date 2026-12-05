# CLAUDE.md

AGENTS.md is the shared instruction file for every agent (Claude Code, Codex, Cursor). It's imported here,
along with all harness rules so they're always in context.

@AGENTS.md

## Rules (always loaded)

@harness/rules/00-core.md
@harness/rules/api-contract.md
@harness/rules/security.md
@harness/rules/correctness.md
@harness/rules/testing.md
@harness/rules/docs.md
@harness/rules/spec-safety.md
@harness/rules/ui.md
@harness/rules/design-system.md

## Claude Code specifics

- Workflows are slash commands in `.claude/commands/` (`/spec-to-plan`, `/scaffold`, `/slice <name>`, ...). Prefer them.
- If `docs/SCREENS.md` exists the project has a web UI in `web/`: build screens with `/ui-slice <screen>`.
- Run `/redteam` once after the core slices and again before `/ship` (see `docs/harness/FAILURE-DRILL.md`).
- Use the `reviewer` subagent (`.claude/agents/reviewer.md`) for an independent review after each slice.
- Never commit or push (`.claude/settings.json` denies it). End each finished step with the "Ready to commit" block.
- A Stop hook runs lint/typecheck/tests when you finish a turn. If it blocks you, fix the failures it reports.
