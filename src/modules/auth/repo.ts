import type { Db } from '../../db/pool.js';

export type UserRow = { id: string; email: string; name: string; password_hash: string; created_at: Date };

export type User = { id: string; email: string; name: string; created_at: string };

export function toUser(row: Pick<UserRow, 'id' | 'email' | 'name' | 'created_at'>): User {
  return { id: row.id, email: row.email, name: row.name, created_at: row.created_at.toISOString() };
}

/** Throws pg 23505 on `users_email_lower_key` when the email is taken in any casing. */
export async function insertUser(db: Db, email: string, name: string, passwordHash: string): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
     RETURNING id, email, name, password_hash, created_at`,
    [email, name, passwordHash],
  );
  return rows[0]!;
}

export async function findUserByEmail(db: Db, email: string): Promise<UserRow | undefined> {
  const { rows } = await db.query<UserRow>(
    'SELECT id, email, name, password_hash, created_at FROM users WHERE lower(email) = lower($1)',
    [email],
  );
  return rows[0];
}

export async function findUserById(db: Db, id: string): Promise<UserRow | undefined> {
  const { rows } = await db.query<UserRow>(
    'SELECT id, email, name, password_hash, created_at FROM users WHERE id = $1',
    [id],
  );
  return rows[0];
}

/** Session valid for 24 h of database time (D-005, D-051). Its id is the JWT `jti`. */
export async function insertSession(db: Db, userId: string, ttlSeconds: number): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO sessions (user_id, expires_at)
     VALUES ($1, clock_timestamp() + make_interval(secs => $2))
     RETURNING id`,
    [userId, ttlSeconds],
  );
  return rows[0]!.id;
}

export async function isSessionActive(db: Db, sessionId: string, userId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM sessions
      WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
    [sessionId, userId],
  );
  return rowCount === 1;
}

export async function revokeSession(db: Db, sessionId: string, userId: string): Promise<void> {
  await db.query(
    'UPDATE sessions SET revoked_at = clock_timestamp() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
    [sessionId, userId],
  );
}

/**
 * Tries to take this email's login lock until the transaction ends (D-015). Never waits: a caller that doesn't get
 * it backs off with no connection held, so one email's flood can't fill the pool.
 */
export async function tryLockLoginEmail(db: Db, emailLower: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended('login:' || $1, 0)) AS ok",
    [emailLower],
  );
  return rows[0]!.ok;
}

/** The newest failed attempts in the window (at most `limit`), with seconds until each leaves it. No lock needed. */
export async function recentFailures(
  db: Db,
  emailLower: string,
  windowSeconds: number,
  limit: number,
): Promise<{ retry_after: number }[]> {
  const { rows } = await db.query<{ retry_after: number }>(
    `SELECT ceil(extract(epoch FROM created_at + make_interval(secs => $2) - clock_timestamp()))::int AS retry_after
       FROM login_failures
      WHERE email_lower = $1 AND state = 'failed' AND created_at > clock_timestamp() - make_interval(secs => $2)
      ORDER BY created_at DESC
      LIMIT $3`,
    [emailLower, windowSeconds, limit],
  );
  return rows;
}

/**
 * Lockout state for one email, read under its advisory lock: the newest *failed* attempts inside the window (at most
 * `limit`, with seconds until each leaves it) and the number of live *pending* attempts, whose password check is
 * still running. Pending rows older than `pendingTtlSeconds` belong to a request that died and are ignored (D-015).
 * Also prunes this email's failures that have left the window.
 */
export async function loginState(
  db: Db,
  emailLower: string,
  windowSeconds: number,
  pendingTtlSeconds: number,
  limit: number,
): Promise<{ failures: { retry_after: number }[]; pending: number }> {
  await db.query(
    `DELETE FROM login_failures
      WHERE email_lower = $1 AND state = 'failed' AND created_at <= clock_timestamp() - make_interval(secs => $2)`,
    [emailLower, windowSeconds],
  );
  // ONE statement, so failed and pending are counted in the same snapshot. Two queries would miss an attempt that
  // flips pending → failed (markFailed runs outside the lock) between them, and admit an 11th attempt.
  const { rows } = await db.query<{ state: 'failed' | 'pending'; retry_after: number }>(
    `SELECT state,
            ceil(extract(epoch FROM created_at + make_interval(secs => $2) - clock_timestamp()))::int AS retry_after
       FROM login_failures
      WHERE email_lower = $1
        AND (   (state = 'failed'  AND created_at > clock_timestamp() - make_interval(secs => $2))
             OR (state = 'pending' AND created_at > clock_timestamp() - make_interval(secs => $3)))
      ORDER BY created_at DESC`,
    [emailLower, windowSeconds, pendingTtlSeconds],
  );
  return {
    failures: rows.filter((r) => r.state === 'failed').slice(0, limit),
    pending: rows.filter((r) => r.state === 'pending').length,
  };
}

/** Marks an attempt in flight; returns its id. Not a failure until markFailed. */
export async function insertPending(db: Db, emailLower: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO login_failures (email_lower, state) VALUES ($1, 'pending') RETURNING id",
    [emailLower],
  );
  return rows[0]!.id;
}

/**
 * The password check failed: the attempt becomes a failure, timed at the moment it failed. Idempotent by attempt id,
 * so the caller can retry after a lost commit acknowledgement (D-015): one atomic statement that
 * - turns the pending row into a failure timed now,
 * - leaves an already-failed row exactly as it is (a retry must not add a failure or move its time),
 * - re-creates the row under the same id if it was pruned meanwhile (only possible after an hour).
 * Ids come from the identity sequence, so re-using a pruned id can't collide with another attempt.
 */
export async function markFailed(db: Db, id: string, emailLower: string): Promise<void> {
  await db.query(
    `INSERT INTO login_failures (id, email_lower, state) OVERRIDING SYSTEM VALUE
     VALUES ($1, $2, 'failed')
     ON CONFLICT (id) DO UPDATE
        SET state = 'failed',
            created_at = CASE WHEN login_failures.state = 'pending' THEN clock_timestamp()
                              ELSE login_failures.created_at END`,
    [id, emailLower],
  );
}

export async function deletePending(db: Db, id: string): Promise<void> {
  await db.query("DELETE FROM login_failures WHERE id = $1 AND state = 'pending'", [id]);
}

/** Global cleanup: attempts (failed or abandoned pending) older than `olderThanSeconds`, and expired sessions. */
export async function pruneAuthRows(db: Db, olderThanSeconds: number): Promise<void> {
  await db.query('DELETE FROM login_failures WHERE created_at < clock_timestamp() - make_interval(secs => $1)', [
    olderThanSeconds,
  ]);
  await db.query('DELETE FROM sessions WHERE expires_at < clock_timestamp()');
}
