import { runMigrations } from '../../src/db/migrate.js';

// Runs once before all test files: apply every migration to the test database.
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://app:app@localhost:55432/app_test';
  try {
    await runMigrations(url);
  } catch (err) {
    throw new Error(`Could not migrate the test database (${(err as Error).message}). Is Postgres up? Run: make db`, {
      cause: err,
    });
  }
}
