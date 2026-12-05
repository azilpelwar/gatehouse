---
description: Documentation rules — README, API reference, architecture, decisions, changelog
globs: README.md,docs/**,CHANGELOG.md
alwaysApply: false
---

# Documentation

Write for a reviewer who has 5 minutes and has never seen the code.

## Files and what goes in them
- `README.md`: one-paragraph summary · Quick start (`docker compose up`, URL, a curl example) ·
  how to run tests/load test · links to the docs below · known limitations.
- `docs/API.md`: every endpoint — method + path, auth required?, request body (fields, types, constraints),
  responses (status + example JSON), error codes. Keep in sync with code in the same change.
- `docs/ARCHITECTURE.md`: Mermaid diagram (client → Fastify → service → repo → Postgres), request lifecycle
  (validation → auth → handler → error handler), data model (Mermaid erDiagram), how concurrency/security are handled.
- `docs/SCREENS.md` (UI projects only): screens, routes, API calls, states. Kept in sync with `web/`.
  README Quick start then also gives the UI URL and shows screenshots from `docs/screenshots/`.
- `docs/REDTEAM.md`: the latest `/redteam` report (probe, expected with SPEC line, before, after, accepted risks, load numbers).
- `docs/DECISIONS.md`: numbered entries — `## D-003 Money stored as integer cents` · Context · Decision · Trade-off.
  Every spec ambiguity you resolved goes here.
- `CHANGELOG.md`: Keep a Changelog format. Every change request (CR-n) gets its own entry: what changed,
  migration added, endpoints affected, backward compatibility.

## Style
- Concrete over vague: "balance updates use `UPDATE ... WHERE balance >= $1`" beats "we handle concurrency".
- Tables for endpoint lists and env vars. Real example JSON, not placeholders.
- State limits honestly (e.g. "rate limits are per-instance, not distributed").
