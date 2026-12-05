import { randomBytes } from 'node:crypto';
import type { Config } from '../config.js';
import type { Db } from './pool.js';

export type Secrets = { jwtSecret: string; cursorSecret: string };

/**
 * Env var if set, else a random 32-byte value generated once and stored in app_secrets (D-006).
 * ON CONFLICT DO NOTHING + re-read makes concurrent first boots agree on one value.
 */
async function getOrCreate(db: Db, name: 'jwt_secret' | 'cursor_secret', fromEnv: string | undefined) {
  if (fromEnv) return fromEnv;
  await db.query('INSERT INTO app_secrets (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', [
    name,
    randomBytes(32).toString('base64url'),
  ]);
  const { rows } = await db.query<{ value: string }>('SELECT value FROM app_secrets WHERE name = $1', [name]);
  return rows[0]!.value;
}

export async function loadSecrets(db: Db, config: Config): Promise<Secrets> {
  return {
    jwtSecret: await getOrCreate(db, 'jwt_secret', config.jwtSecret),
    cursorSecret: await getOrCreate(db, 'cursor_secret', config.cursorSecret),
  };
}
