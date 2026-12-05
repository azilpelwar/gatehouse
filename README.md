# Gatehouse

Gatehouse is a ticketing API for organizations that run events. Organizers manage events, teams, ticket inventory, and attendees. Buyers reserve, pay for, and cancel orders, or join a waitlist when a ticket type sells out. Staff can check in tickets, import complimentary attendees, upload event covers, issue refunds with the appropriate role, and subscribe to signed webhooks.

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

The [load test plan](docs/PLAN.md#release-gates-all-must-pass-before-ship-d-052) specifies the isolated seed, measured routes, and per-route latency thresholds. `make load` currently invokes the generic k6 template in `load/smoke.js`. The seeded Gatehouse benchmark is pending.

## Configuration

| Variable | Compose default | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | `app` | Local database password |
| `JWT_SECRET`, `CURSOR_SECRET` | Generated and stored in PostgreSQL | JWT signing and cursor authentication. Set independent secrets of at least 32 characters to override. |
| `DB_POOL_MAX` | `20` | PostgreSQL connections per API process |
| `LOG_LEVEL` | `info` | API log verbosity |
| `RATE_LIMIT_PER_MINUTE` | `1000000` | Per-IP request backstop |
| `ORDER_HOLD_SECONDS` | `600` | Pending order lifetime in seconds |
| `WEBHOOK_RETRY_BASE_SECONDS` | `2` | Initial webhook retry backoff in seconds |
| `WEBHOOK_ALLOWED_HOSTS` | Empty | Comma-separated exact hosts permitted to resolve to private addresses for local integrations |

## Known limitations

- Payments use mock card outcomes.
- The request rate limiter is per process. The high default gives limited protection against traffic bursts. Login failure accounting is shared through PostgreSQL.
- Webhook delivery can repeat after a worker interruption. Subscribers can deduplicate using the payload's event ID.
- Cover uploads check PNG and JPEG structure and store the original bytes. Pixel data remains undecoded.

## How this was built

The agent harness turns the spec into small implementation slices with human review checkpoints and repeatable tests. [HARNESS.md](HARNESS.md) describes the configuration and workflows. [chat-logs/](chat-logs/) is the designated location for sanitized session exports.

See the [API reference](docs/API.md), [architecture](docs/ARCHITECTURE.md), [decision log](docs/DECISIONS.md), [change requests](docs/CHANGE-REQUESTS.md), and [changelog](CHANGELOG.md).
