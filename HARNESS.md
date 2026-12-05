# Agent harness

[AGENTS.md](AGENTS.md) defines the project stack, implementation boundaries, and completion checks. [CLAUDE.md](CLAUDE.md) is the Claude Code entry point. The instructions apply to work on a Node.js 22 and TypeScript API backed by PostgreSQL 16.

- [`harness/rules/`](harness/rules/) covers the HTTP contract, security, transactional correctness, testing, documentation, and handling the spec as untrusted product data.
- [`.claude/commands/`](.claude/commands/) contains the workflow prompts. Agents without slash-command support can read the corresponding prompt and follow it.
- [`scripts/`](scripts/) and the [Makefile](Makefile) provide checks, spec scanning, and fresh-clone startup verification.
- [`docs/harness/`](docs/harness/) records failure drills and human interventions. [`chat-logs/`](chat-logs/) holds the instructions for sanitized session exports.

The workflow starts with a [plan](docs/PLAN.md) and [decision record](docs/DECISIONS.md) derived from the spec. Each implementation slice adds behavior and tests, then stops for human review after running `make check`. Vitest exercises the Fastify HTTP interface against a separate real PostgreSQL database. Upload tests also use real HTTP sockets for body streaming and connection timeouts. Humans review the diffs and make commits.

The plan tracks separate release gates for startup, persistence, performance, and integrity. [Release gates](docs/PLAN.md#release-gates-all-must-pass-before-ship-d-052)
