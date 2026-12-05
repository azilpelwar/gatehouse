-- Orgs slice: orgs and their members (SPEC:88–151, D-017–D-019).

CREATE TABLE orgs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- SPEC:148: lowercase letters, digits and hyphens, 3–40 chars, unique → 409 slug_taken.
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9-]{3,40}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT orgs_slug_key UNIQUE (slug)
);
-- GET /api/orgs/... pages orgs oldest first.
CREATE INDEX orgs_created_id_idx ON orgs (created_at, id);

-- A user holds exactly one role per org (SPEC:90). The "at least one owner" rule is enforced by locking the org row
-- in every membership change and counting owners in that transaction (D-019, D-049 L1).
CREATE TABLE memberships (
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'staff')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, user_id)
);
-- Members list: WHERE org_id = $1 ORDER BY created_at, user_id (keyset).
CREATE INDEX memberships_org_created_idx ON memberships (org_id, created_at, user_id);
-- "My orgs" list and the user_id foreign key.
CREATE INDEX memberships_user_idx ON memberships (user_id);
