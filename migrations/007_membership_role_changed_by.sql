-- Who last changed a member's role (D-019). Lets a queued PATCH/DELETE tell "the target demoted me while I waited"
-- (two owners demoting each other: 409 last_owner, SPEC:150) from any other demotion (403 forbidden).
-- NULL for memberships whose role was never changed, or whose changer was deleted.
ALTER TABLE memberships ADD COLUMN role_changed_by uuid REFERENCES users (id) ON DELETE SET NULL;
CREATE INDEX memberships_role_changed_by_idx ON memberships (role_changed_by);
