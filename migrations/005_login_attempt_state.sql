-- D-015 revised: a login attempt is recorded as 'pending' while its password check runs and only becomes 'failed'
-- when the check fails (created_at is then reset to the failure time). Only 'failed' rows count toward the lockout.
-- Pending rows of a crashed process are ignored after a short TTL and removed by the global prune.
ALTER TABLE login_failures
  ADD COLUMN state text NOT NULL DEFAULT 'failed' CHECK (state IN ('pending', 'failed'));
