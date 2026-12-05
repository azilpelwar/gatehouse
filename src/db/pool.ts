import pg from 'pg';
import { config } from '../config.js';

// One pool for the whole process.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  statement_timeout: 5_000,
  idle_in_transaction_session_timeout: 10_000,
  connectionTimeoutMillis: 5_000,
});

// An idle client erroring (e.g. DB restart) must not crash the process.
pool.on('error', () => {});

export type Db = pg.Pool | pg.PoolClient;

const RETRYABLE = new Set(['40P01', '40001']); // deadlock, serialization failure
const MAX_RETRIES = 3;

let retryCount = 0;
/** Number of transaction retries since start. A retry means a lock-order bug (D-049); tests assert it stays 0. */
export function transactionRetryCount(): number {
  return retryCount;
}

/**
 * Return this from a `withTransaction` callback to COMMIT what the transaction did so far and then throw `error`.
 * For requests rejected after inline expiry (D-053): the expiry and the waitlist promotions it caused are kept even
 * though the request fails. Only return it when the transaction has written nothing else.
 */
export class CommitThenThrow {
  constructor(readonly error: unknown) {}
}

/**
 * Runs fn inside BEGIN/COMMIT on one client. Use only the given client inside fn.
 * Retries on deadlock/serialization failure as a safety net (D-049). Always releases the client.
 */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T | CommitThenThrow>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let broken = false;
    let result: T | CommitThenThrow;
    try {
      await client.query('BEGIN');
      result = await fn(client);
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'string' && RETRYABLE.has(code) && attempt < MAX_RETRIES) {
        retryCount++;
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 20 * (attempt + 1)));
        continue;
      }
      throw err;
    } finally {
      client.release(broken);
    }
    if (result instanceof CommitThenThrow) throw result.error;
    return result;
  }
}

/** The database clock (D-051). After waiting on a lock, compare against this, not JS time or now(). */
export async function dbNow(db: Db): Promise<Date> {
  const { rows } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}
