-- Auth slice: users, sessions (JWT jti, revocable on logout, D-005), failed-login log (D-015).

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Emails are unique case-insensitively and stored as registered (D-013).
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

-- One row per failed login, keyed by lowercased email (unknown emails too, so lockout reveals nothing).
-- Rows older than the window are pruned by the login transaction for that email.
CREATE TABLE login_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email_lower text NOT NULL CHECK (length(email_lower) <= 254),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX login_failures_email_created_idx ON login_failures (email_lower, created_at);
