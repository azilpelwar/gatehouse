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
 * Runs fn inside BEGIN/COMMIT on one client. Use only the given client inside fn.
 * Retries on deadlock/serialization failure as a safety net (D-049). Always releases the client.
 */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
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
  }
}

/** The database clock (D-051). After waiting on a lock, compare against this, not JS time or now(). */
export async function dbNow(db: Db): Promise<Date> {
  const { rows } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}
