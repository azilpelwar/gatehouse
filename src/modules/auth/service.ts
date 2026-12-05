import { pool, withTransaction } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import type { KeyedMutex } from '../../lib/keyed-mutex.js';
import type { WorkQueue } from '../../lib/work-queue.js';
import { TOKEN_TTL_SECONDS } from '../../plugins/auth.js';
import { dummyHash, hashPassword, verifyPassword } from './password.js';
import * as repo from './repo.js';
import type { LoginBody, RegisterBody } from './schema.js';

/** SPEC:147: "more than 10 failed logins … within 60 seconds" → the 11th attempt onward is locked (D-015). */
export const MAX_LOGIN_FAILURES = 10;
export const LOGIN_FAILED_MESSAGE = 'Invalid email or password';
/**
 * A pending attempt older than this belongs to a request that died; it is ignored (D-015). It must exceed the
 * longest a live attempt can stay pending: password queue (~1.5 s, D-057) + bookkeeping budget (10 s) + one last
 * write (≤ 5 s connect + 5 s statement) ≈ 21.5 s.
 */
export const PENDING_TTL_SECONDS = 30;
/** After admission, the failure/success write may be retried until this much time has passed (D-015). */
const BOOKKEEPING_BUDGET_MS = 10_000;
export { BUSY_MESSAGE } from '../../lib/work-queue.js';

export type Session = { user: repo.User; sessionId: string };

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23505' && e.constraint === constraint;
}

export async function register(body: RegisterBody, work: WorkQueue): Promise<Session> {
  // Slow; done before taking a connection, through the bounded queue (D-057).
  const passwordHash = await work.run(() => hashPassword(body.password));
  try {
    return await withTransaction(async (client) => {
      const user = await repo.insertUser(client, body.email, body.name, passwordHash);
      const sessionId = await repo.insertSession(client, user.id, TOKEN_TTL_SECONDS);
      return { user: repo.toUser(user), sessionId };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'users_email_lower_key')) {
      throw errors.conflict('email_taken', 'An account with this email already exists');
    }
    throw err;
  }
}

export type LoginResult =
  | { kind: 'ok'; session: Session }
  | { kind: 'failed' }
  | { kind: 'locked'; retryAfterSeconds: number }
  | { kind: 'busy' };

export type LoginDeps = {
  windowSeconds: number;
  /** How long an attempt may wait for in-flight attempts of the same email before answering busy. */
  admissionTimeoutMs: number;
  work: WorkQueue;
  emailMutex: KeyedMutex;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries a bookkeeping write with backoff while it can still start before `until`. */
async function retryUntil<T>(until: number, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const delay = 50 * 2 ** attempt;
      if (Date.now() + delay > until) throw err;
      await sleep(delay);
    }
  }
}

type Admission =
  | { kind: 'locked'; retryAfterSeconds: number }
  | { kind: 'wait' }
  | { kind: 'admitted'; pendingId: string; user: repo.UserRow | undefined };

/** One admission decision for one email. Runs inside the per-email mutex, so it uses at most one connection. */
async function admitOnce(emailLower: string, windowSeconds: number): Promise<Admission> {
  const locked = (failures: { retry_after: number }[]): Admission => ({
    kind: 'locked',
    // The lock lifts when the oldest of the last 10 failures leaves the window.
    retryAfterSeconds: Math.max(1, failures[MAX_LOGIN_FAILURES - 1]!.retry_after),
  });
  // Fast path without the lock: failed rows only leave the window with time, so seeing ≥ 10 is already final.
  const known = await repo.recentFailures(pool, emailLower, windowSeconds, MAX_LOGIN_FAILURES);
  if (known.length >= MAX_LOGIN_FAILURES) return locked(known);

  return withTransaction(async (client): Promise<Admission> => {
    // Another process is deciding for this email: back off with no connection held instead of blocking on it.
    if (!(await repo.tryLockLoginEmail(client, emailLower))) return { kind: 'wait' };
    const { failures, pending } = await repo.loginState(
      client,
      emailLower,
      windowSeconds,
      PENDING_TTL_SECONDS,
      MAX_LOGIN_FAILURES,
    );
    if (failures.length >= MAX_LOGIN_FAILURES) return locked(failures);
    if (failures.length + pending >= MAX_LOGIN_FAILURES) return { kind: 'wait' };
    const pendingId = await repo.insertPending(client, emailLower);
    return { kind: 'admitted', pendingId, user: await repo.findUserByEmail(client, emailLower) };
  });
}

/**
 * SPEC:147 lockout, exact under concurrency (D-015):
 * 1. Admission, one attempt per email at a time in this process (KeyedMutex) and across processes (non-blocking
 *    advisory lock): ≥ 10 failures in the window → 429. If failures + live pending attempts < 10, record this
 *    attempt as pending and go on. Otherwise the outcome depends on attempts still running: wait briefly with no
 *    connection held and ask again; after `admissionTimeoutMs` answer busy (429, not the lockout message).
 * 2. Check the password with no connection held (bounded queue, D-057).
 * 3. Wrong → the pending row becomes a failure, timed now. Right → the pending row is deleted, a session created.
 *    Both writes are retried within a budget. If one still fails the client gets the same generic 500 either way,
 *    so an unrecorded wrong guess teaches an attacker nothing (only 401 and 200 carry information).
 */
export async function login(body: LoginBody, deps: LoginDeps): Promise<LoginResult> {
  const emailLower = body.email.toLowerCase();
  const fallbackHash = await dummyHash();

  const deadline = Date.now() + deps.admissionTimeoutMs;
  let admitted: Extract<Admission, { kind: 'admitted' }>;
  for (;;) {
    const a = await deps.emailMutex.run(emailLower, () => admitOnce(emailLower, deps.windowSeconds));
    if (a.kind === 'locked') return a;
    if (a.kind === 'admitted') {
      admitted = a;
      break;
    }
    if (Date.now() > deadline) return { kind: 'busy' };
    await sleep(10 + Math.random() * 20);
  }

  const { pendingId, user } = admitted;
  const writeUntil = Date.now() + BOOKKEEPING_BUDGET_MS;
  const forget = () => retryUntil(writeUntil, () => repo.deletePending(pool, pendingId)).catch(() => {});
  let ok: boolean;
  try {
    // Unknown email: verify against a dummy hash so timing doesn't reveal whether the account exists (D-007).
    ok = await deps.work.run(() => verifyPassword(body.password, user?.password_hash ?? fallbackHash));
  } catch (err) {
    // Not checked (busy, or an error): this attempt neither failed nor succeeded.
    await forget();
    throw err;
  }
  if (!user || !ok) {
    await retryUntil(writeUntil, () => repo.markFailed(pool, pendingId, emailLower));
    return { kind: 'failed' };
  }
  try {
    const sessionId = await retryUntil(writeUntil, () =>
      withTransaction(async (client) => {
        await repo.deletePending(client, pendingId);
        return repo.insertSession(client, user.id, TOKEN_TTL_SECONDS);
      }),
    );
    return { kind: 'ok', session: { user: repo.toUser(user), sessionId } };
  } catch (err) {
    await forget();
    throw err;
  }
}

/** Attempts are kept at least an hour (well past any lockout window or pending TTL); expired sessions are deleted. */
export async function pruneAuthTables(windowSeconds: number): Promise<void> {
  await repo.pruneAuthRows(pool, Math.max(3600, windowSeconds));
}

export async function logout(sessionId: string, userId: string): Promise<void> {
  await repo.revokeSession(pool, sessionId, userId);
}

export async function me(userId: string): Promise<repo.User> {
  const user = await repo.findUserById(pool, userId);
  if (!user) throw errors.unauthenticated();
  return repo.toUser(user);
}
