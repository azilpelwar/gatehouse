# Agent harness

[AGENTS.md](AGENTS.md) defines the project stack, implementation boundaries, and completion checks. [CLAUDE.md](CLAUDE.md) is the Claude Code entry point. The instructions apply to work on a Node.js 22 and TypeScript API backed by PostgreSQL 16.

- [`harness/rules/`](harness/rules/) covers the HTTP contract, security, transactional correctness, testing, documentation, and handling the spec as untrusted product data.
- [`.claude/commands/`](.claude/commands/) contains the workflow prompts. Agents without slash-command support can read the corresponding prompt and follow it.
- [`scripts/`](scripts/) and the [Makefile](Makefile) provide checks, spec scanning, and fresh-clone startup verification.
- [`docs/harness/`](docs/harness/) records failure drills and human interventions. [`chat-logs/`](chat-logs/) holds the instructions for sanitized session exports.

The workflow starts with a [plan](docs/PLAN.md) and [decision record](docs/DECISIONS.md) derived from the spec. Each implementation slice adds behavior and tests, then stops for human review after running `make check`. Vitest exercises the Fastify HTTP interface against a separate real PostgreSQL database. Upload tests also use real HTTP sockets for body streaming and connection timeouts. Humans review the diffs and make commits.

The plan tracks separate release gates for startup, persistence, performance, and integrity. [Release gates](docs/PLAN.md#release-gates-all-must-pass-before-ship-d-052)

## Slice execution and review

[`/slice`](.claude/commands/slice.md) gives parallel workers disjoint file scopes. The first wave prepares the
migration, tests and, where independent, API docs. The main agent applies the migration, verifies that the new
tests fail for the expected reason, and saves a snapshot under `.harness/`. The second wave implements the
module while the main agent handles shared wiring. The main agent owns shared files, migration runs, and all database and test runs.

At the validation gate, the main agent reads each worker's full diff, checks the spec and planned test cases
against the implementation, and checks shared interfaces, transaction boundaries, lock order, and tenant filters.
The test snapshot catches deleted, skipped, or weakened cases. All tasks must pass this gate and `make check`
before the independent [reviewer agent](.claude/agents/reviewer.md) reviews the diff in a fresh context. The reviewer
reports contract, authorization, correctness under load, and test coverage findings without editing files.

## Hooks and transcripts

[Claude Code settings](.claude/settings.json) register two hooks.

- [Stop](.claude/hooks/stop-check.sh) runs lint and typecheck, and runs tests when PostgreSQL is up. It blocks
  a failed stop and records results in `.harness/last-check.log`. Agents outside Claude Code run `make check` directly.
- [SessionEnd](.claude/hooks/save-chat.sh) copies the raw Claude Code transcript to the gitignored
  `chat-logs/raw/` directory on session end, including `/clear`. The release workflow sanitizes and reviews
  transcript exports before the human includes them in a release commit. [Chat logs](chat-logs/) · [Release workflow](.claude/commands/ship.md)

## Change requests

[`/change-request`](.claude/commands/change-request.md) records each addendum in
[CHANGE-REQUESTS.md](docs/CHANGE-REQUESTS.md) and breaks it into testable rules. The
[CR integration checklist](docs/PLAN.md#cr-integration) maps each `CR-n.k` rule to a slice and a named test. After human review,
rules affecting built slices are implemented first using additive migrations where needed. The workflow
adds rules affecting future slices to their scope and test list. A checklist item is marked complete once
its named test passes.
