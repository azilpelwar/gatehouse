# Gatehouse

Gatehouse is a ticketing API for organizations that run events. Organizers manage events, teams, ticket inventory, and attendees. Buyers reserve, pay for, and cancel orders, or join a waitlist when a ticket type sells out. Staff can check in tickets, import complimentary attendees, upload event covers, issue refunds with the appropriate role, and subscribe to signed webhooks.

## Architecture

Fastify routes validate requests with Zod and call services that enforce permissions and business rules.
Repositories use parameterized SQL against PostgreSQL. Transactions and ordered row locks protect inventory,
payments, and refunds. The API process runs an order-expiry sweeper and a worker that sends signed webhooks
from a transactional outbox. [Architecture and data model](docs/ARCHITECTURE.md)

## Quick start

Run from the repository root with Docker and Docker Compose installed.

```sh
docker compose up
```

Once the API is ready, these examples use curl and jq. They register a fresh local account, log in, and use the returned token to read the account.

```sh
BASE=http://localhost:8080
curl -fsS "$BASE/api/health"  # 200 {"status":"ok"}

EMAIL="gatehouse-demo-$(date +%s)-$RANDOM@example.test"
PASSWORD='LocalDemoPassword!'
curl -fsS -o /dev/null -w 'Register HTTP %{http_code}\n' \
  -X POST "$BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg email "$EMAIL" --arg password "$PASSWORD" \
    '{email: $email, password: $password, name: "Demo Organizer"}')"
# Expect 201.

TOKEN=$(curl -fsS -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg email "$EMAIL" --arg password "$PASSWORD" \
    '{email: $email, password: $password}')" | jq -er .token)
# Login returns 200 and a token.

curl -fsS -w '\nHTTP %{http_code}\n' "$BASE/api/me" -H "Authorization: Bearer $TOKEN"
# Expect 200 with user.id, user.email, user.name, and user.created_at.
```

Compose starts PostgreSQL 16 and the API on port 8080. The API applies migrations before listening. The named database volume preserves data and generated signing keys across restarts.

## Development checks

Use Node.js 22, npm, Make, and Docker Compose.

```sh
npm ci
make check  # starts PostgreSQL, then runs lint, typecheck, and Vitest
```

Use `make test` for Vitest alone. The development Compose override publishes PostgreSQL on `127.0.0.1:55432` for the separate `app_test` database. See [Architecture](docs/ARCHITECTURE.md) for the service layout, lock order, and background workers.

### Load results

`make load` runs the SPEC:347 benchmark ([`load/bench.sh`](load/bench.sh)). It starts a separate Compose project
(`gatehouse-bench`) with its own fresh volume, so the dev stack is untouched. It seeds 1 org, 100 published events,
10,000 tickets and 5,000 ledger entries through the API. Then it runs each of the seven routes for 30 s at 50
concurrent clients, with the default `limit`, and checks the inventory and ledger invariants in
[`load/verify.sql`](load/verify.sql). The run requires p95 below 500 ms on each route, the expected
status and response shape on every request, and zero database invariant violations. It calculates latency
percentiles from successful responses.

Run of December 5, 2026 (Docker Desktop on an 8-core Apple Silicon Mac, k6 2.4.0 on the Compose network):

| Route | Successful requests | Other statuses | Median | p95 | p99 |
|---|---:|---:|---:|---:|---:|
| `GET /api/events` | 65,126 | 0 | 20 ms | 31 ms | 62 ms |
| `GET /api/events/{eventId}` | 206,764 | 0 | 6 ms | 12 ms | 29 ms |
| `GET /api/orders/{orderId}` | 135,998 | 0 | 9 ms | 16 ms | 35 ms |
| `GET /api/orgs/{orgId}/orders` | 56,197 | 0 | 25 ms | 36 ms | 51 ms |
| `GET /api/orgs/{orgId}/events/{eventId}/attendees` | 63,983 | 0 | 20 ms | 37 ms | 62 ms |
| `GET /api/orgs/{orgId}/ledger` | 56,456 | 0 | 25 ms | 39 ms | 58 ms |
| `POST /api/events/{eventId}/orders` | 25,230 | 0 | 58 ms | 93 ms | 124 ms |

All seven routes met the latency target. There were zero unexpected statuses, 609,754 passing shape checks,
and zero invariant violations. [Verification report](docs/REDTEAM.md#load-spec347)

Raw output:
[`load/results/latest.json`](load/results/latest.json) and
[`load/results/latest-verify.txt`](load/results/latest-verify.txt).

## Configuration

| Variable | Compose default | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | `app` | Local database password |
| `JWT_SECRET`, `CURSOR_SECRET` | Generated and stored in PostgreSQL | JWT signing and cursor authentication. Set independent secrets of at least 32 characters to override. |
| `DB_POOL_MAX` | `20` | PostgreSQL connections per API process |
| `LOG_LEVEL` | `info` | API log verbosity |
| `RATE_LIMIT_PER_MINUTE` | `1000000` | Global request backstop per IP per minute, enforced separately by each API process. Excess requests return `429 rate_limited`. |
| `ORDER_HOLD_SECONDS` | `600` | Pending order lifetime in seconds |
| `WEBHOOK_RETRY_BASE_SECONDS` | `2` | Initial webhook retry backoff in seconds |
| `WEBHOOK_ALLOWED_HOSTS` | Empty | Comma-separated exact hosts permitted to resolve to private addresses for local integrations |

## Known limitations

- Payments use mock card outcomes.
- Docker clients can share one apparent IP. The default of 1,000,000 requests per minute avoids throttling that
  shared address during load tests and offers limited flood protection. Login separately enforces a PostgreSQL-backed
  limit of 10 failed attempts per email in 60 seconds. [Rate-limit decision](docs/DECISIONS.md#d-012-rate-limiting)
- The outbox records exactly one logical delivery per triggering action per subscribed webhook, including
  across restarts. Every HTTP retry carries the same payload `id` and body. If the worker
  stops after the subscriber accepts a POST but before it records the response, the subscriber may receive
  another POST for that same logical delivery. Subscribers can deduplicate by the payload `id`.
  [SPEC webhook requirements](SPEC.md#webhooks) · [API delivery contract](docs/API.md#delivery)
- Cover uploads check PNG and JPEG structure and store the original bytes. Pixel data remains undecoded.

## How this was built

The agent harness turns the spec into small implementation slices with human review checkpoints and repeatable tests. [HARNESS.md](HARNESS.md) describes the configuration and workflows. [chat-logs/](chat-logs/) is the designated location for sanitized session exports.

See the [API reference](docs/API.md), [architecture](docs/ARCHITECTURE.md), [decision log](docs/DECISIONS.md), [change requests](docs/CHANGE-REQUESTS.md), [changelog](CHANGELOG.md), and [red-team verification report](docs/REDTEAM.md).
