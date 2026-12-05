---
description: "Bring README, API reference, architecture and changelog to release quality"
---

# /docs

Bring documentation to release quality, following `harness/rules/docs.md`.

1. Diff docs/API.md against the actual routes and schemas in `src/modules/`. Fix every mismatch
   (paths, fields, status codes, examples). Generate example JSON by actually calling the endpoints if needed.
2. README.md: summary, Quick start (`docker compose up` → URL → curl register/login/one call),
   tests, load test, docs links, known limitations, "How this was built" (agent harness + chat-logs/ folder).
3. docs/ARCHITECTURE.md: Mermaid component diagram, request lifecycle, erDiagram matching the migrations,
   Concurrency section, Security section, Performance section.
4. docs/DECISIONS.md complete; CHANGELOG.md has initial release + every CR.
   If `web/` exists: docs/SCREENS.md matches the built routes, README Quick start includes the UI URL
   (http://localhost:8080), and README shows one screenshot per main screen, copied from `.harness/screenshots/`
   into `docs/screenshots/`.
5. Check every Mermaid block parses (balanced syntax, no special chars in labels without quotes).
6. Do not commit. Review flag: 🟢 GLANCE AND APPROVE (unless docs/API.md changed: then 🟡, name the endpoints). Reply with a list of what changed, then the "Ready to commit" block, suggested message `docs: ...`.
