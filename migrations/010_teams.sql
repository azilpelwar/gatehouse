-- CR-1 Teams (docs/CHANGE-REQUESTS.md, D-062–D-066). Additive only: two new tables and two nullable columns.
-- Existing events get team_id NULL (belongs to no team: visible to everyone as before); existing webhooks get
-- lead_user_id NULL (org-wide: receive everything as before).

CREATE TABLE teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- NULL = root team (level 1). Depth (≤ 5) and acyclicity are checked by the app under the org row lock (D-063).
  parent_team_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Target of the same-org foreign keys below.
  CONSTRAINT teams_org_id_key UNIQUE (org_id, id),
  -- A parent must be a team of the same org. NO ACTION: deleting a team that still has children fails (team_not_empty).
  CONSTRAINT teams_parent_fkey FOREIGN KEY (org_id, parent_team_id) REFERENCES teams (org_id, id),
  CONSTRAINT teams_not_own_parent CHECK (parent_team_id IS NULL OR parent_team_id <> id)
);
-- Team list: WHERE org_id = $1 ORDER BY created_at, id (keyset). Also serves the org_id foreign key.
CREATE INDEX teams_org_created_idx ON teams (org_id, created_at, id);
-- Children of a team (subtree walks, team_not_empty check, parent foreign key).
CREATE INDEX teams_parent_idx ON teams (parent_team_id) WHERE parent_team_id IS NOT NULL;

-- One role per (team, user). The user must be an org member: the foreign key to memberships enforces it, and
-- removing them from the org removes every team membership with it (CASCADE). Deleting a team removes its memberships.
CREATE TABLE team_memberships (
  team_id uuid NOT NULL,
  user_id uuid NOT NULL,
  org_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('lead', 'member')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (team_id, user_id),
  CONSTRAINT team_memberships_team_fkey FOREIGN KEY (org_id, team_id) REFERENCES teams (org_id, id) ON DELETE CASCADE,
  CONSTRAINT team_memberships_member_fkey FOREIGN KEY (org_id, user_id)
    REFERENCES memberships (org_id, user_id) ON DELETE CASCADE
);
-- Team member list: WHERE team_id = $1 ORDER BY created_at, user_id (keyset).
CREATE INDEX team_memberships_team_created_idx ON team_memberships (team_id, created_at, user_id);
-- "Which teams is this user in" (access checks on every event route) and the memberships foreign key.
CREATE INDEX team_memberships_member_idx ON team_memberships (org_id, user_id);

-- Events: optional team, of the same org. NULL = no team. NO ACTION: a team with events can't be deleted.
ALTER TABLE events ADD COLUMN team_id uuid;
ALTER TABLE events
  ADD CONSTRAINT events_team_fkey FOREIGN KEY (org_id, team_id) REFERENCES teams (org_id, id);
CREATE INDEX events_team_idx ON events (team_id) WHERE team_id IS NOT NULL;

-- Webhooks: NULL = created by an org owner, receives every event of the org. Set = created by that team lead: it
-- receives only events the lead leads when the event fires, and only that lead sees or deletes it (D-065).
ALTER TABLE webhooks ADD COLUMN lead_user_id uuid REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX webhooks_lead_live_idx ON webhooks (lead_user_id, created_at, id)
  WHERE lead_user_id IS NOT NULL AND deleted_at IS NULL;
