-- Server-side secrets (JWT signing, cursor HMAC) generated on first boot when the matching env var is unset (D-006).
-- Survives `docker compose restart`; reset by `docker compose down -v`.
CREATE TABLE app_secrets (
  name text PRIMARY KEY CHECK (name IN ('jwt_secret', 'cursor_secret')),
  value text NOT NULL CHECK (length(value) >= 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
