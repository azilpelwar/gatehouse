# Harness Makefile — targets assume the app was created with /scaffold.
.PHONY: up down logs db test lint typecheck check e2e redteam load fresh-clone sanitize

BASE_URL ?= http://host.docker.internal:3000

up:            ## start app + db (what a fresh clone runs)
	docker compose up --build

down:          ## stop and remove volumes
	docker compose down -v

logs:
	docker compose logs -f app

db:            ## start only Postgres (for local tests)
	docker compose up -d db

test: db
	npm test

lint:
	npm run lint

typecheck:
	npm run typecheck

check: db      ## lint + typecheck + tests — the definition of done
	./scripts/check.sh

e2e: db       ## UI only: Playwright end-to-end + axe (starts API and web dev servers itself)
	@[ -f web/package.json ] || { echo "No web/ — this project has no UI."; exit 0; }
	npm --prefix web run e2e

redteam:       ## black-box attacks on the running app (written by /redteam; make up first)
	@[ -x redteam/run.sh ] || { echo "No redteam/run.sh yet: run /redteam in Claude Code first."; exit 1; }
	./redteam/run.sh

load:          ## k6 load test against a running app (make up first)
	docker run --rm -i -e BASE_URL=$(BASE_URL) grafana/k6 run - < load/smoke.js

fresh-clone:   ## prove a fresh clone starts with only `docker compose up`
	./scripts/fresh-clone-check.sh

sanitize:      ## redact secrets/private paths from chat-logs/ before pushing
	./scripts/sanitize-logs.sh chat-logs
