import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { pool, transactionRetryCount, withTransaction } from '../src/db/pool.js';
import { loadSecrets } from '../src/db/secrets.js';
import { AppError } from '../src/lib/errors.js';
import { parseId, sortedIds } from '../src/lib/ids.js';

const DB = { DATABASE_URL: 'postgres://u:p@h:5432/d' };

afterAll(async () => {
  await pool.end();
});

describe('config', () => {
  it('requires DATABASE_URL: no hardcoded credential fallback', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL: is required/);
    expect(() => loadConfig({ DATABASE_URL: '' })).toThrow(/DATABASE_URL: is required/);
  });

  it('has safe defaults matching the spec', () => {
    const c = loadConfig(DB);
    expect(c.port).toBe(8080);
    expect(c.orderHoldSeconds).toBe(600);
    expect(c.webhookRetryBaseSeconds).toBe(2);
    expect(c.webhookAllowedHosts).toEqual([]);
    expect(c.jwtSecret).toBeUndefined();
    expect(c.rateLimitPerMinute).toBe(1_000_000);
  });

  it('treats empty secrets as unset and rejects short ones', () => {
    expect(loadConfig({ ...DB, JWT_SECRET: '' }).jwtSecret).toBeUndefined();
    expect(() => loadConfig({ ...DB, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('parses WEBHOOK_ALLOWED_HOSTS as a lowercase list', () => {
    expect(loadConfig({ ...DB, WEBHOOK_ALLOWED_HOSTS: ' Receiver.Test, ,b.example ' }).webhookAllowedHosts).toEqual([
      'receiver.test',
      'b.example',
    ]);
  });
});

describe('migrations', () => {
  it('are idempotent and safe to run concurrently (advisory lock)', async () => {
    const url = process.env.DATABASE_URL!;
    const results = await Promise.all([runMigrations(url), runMigrations(url), runMigrations(url)]);
    expect(results.flat()).toEqual([]);
  });
});

describe('secrets bootstrap (D-006)', () => {
  it('generates one value per secret on first boot, even when boots race', async () => {
    await pool.query('DELETE FROM app_secrets');
    const c = loadConfig(DB);
    const all = await Promise.all(Array.from({ length: 10 }, () => loadSecrets(pool, c)));
    const first = all[0]!;
    expect(first.jwtSecret.length).toBeGreaterThanOrEqual(32);
    expect(first.jwtSecret).not.toBe(first.cursorSecret);
    for (const s of all) expect(s).toEqual(first);
    expect(await loadSecrets(pool, c)).toEqual(first);
  });

  it('prefers the env var when set', async () => {
    const s = await loadSecrets(pool, loadConfig({ ...DB, JWT_SECRET: 'e'.repeat(40) }));
    expect(s.jwtSecret).toBe('e'.repeat(40));
  });
});

describe('withTransaction', () => {
  it('commits on success and rolls back on error, releasing the client', async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS _tx_test (n int)');
    await pool.query('TRUNCATE _tx_test');
    await withTransaction((c) => c.query('INSERT INTO _tx_test VALUES (1)'));
    await expect(
      withTransaction(async (c) => {
        await c.query('INSERT INTO _tx_test VALUES (2)');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const { rows } = await pool.query('SELECT n FROM _tx_test ORDER BY n');
    expect(rows).toEqual([{ n: 1 }]);
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount).toBe(pool.idleCount);
    await pool.query('DROP TABLE _tx_test');
  });

  it('retries a deadlock (40P01) and counts the retry', async () => {
    const before = transactionRetryCount();
    let calls = 0;
    const result = await withTransaction(async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(transactionRetryCount()).toBe(before + 1);
  });

  it('gives up after 3 retries', async () => {
    let calls = 0;
    await expect(
      withTransaction(async () => {
        calls++;
        throw Object.assign(new Error('serialization failure'), { code: '40001' });
      }),
    ).rejects.toThrow('serialization failure');
    expect(calls).toBe(4);
  });
});

describe('ids', () => {
  it('parseId turns a non-UUID into 404 not_found (D-008)', () => {
    for (const bad of ['abc', '', '1', "' OR 1=1 --", undefined]) {
      expect(() => parseId(bad)).toThrow(AppError);
      try {
        parseId(bad);
      } catch (err) {
        expect((err as AppError).statusCode).toBe(404);
      }
    }
    expect(parseId('A0000000-0000-4000-8000-000000000001')).toBe('a0000000-0000-4000-8000-000000000001');
  });

  it('sortedIds dedupes and sorts for a consistent lock order', () => {
    expect(sortedIds(['b', 'a', 'b'])).toEqual(['a', 'b']);
  });
});
