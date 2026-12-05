-- The transaction that last changed a member's role (D-019). A member PATCH/DELETE records a database snapshot when
-- it arrives; comparing this id against that snapshot tells whether the caller's demotion committed before the
-- request arrived (403 forbidden) or while it was in flight (two owners demoting each other: 409 last_owner, SPEC:150).
-- NULL for memberships whose role was never changed since this migration: treated as changed before any request.
ALTER TABLE memberships ADD COLUMN role_changed_xact xid8;
