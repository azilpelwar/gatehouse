import { defineConfig } from 'vitest/config';

// Tests run against a real Postgres (compose `db`, published on 127.0.0.1:55432 by `make db`), database `app_test`.
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://app:app@localhost:55432/app_test';

export default defineConfig({
  test: {
    globalSetup: ['./test/helpers/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 30_000,
    env: {
      DATABASE_URL: testDatabaseUrl,
      LOG_LEVEL: 'silent',
    },
  },
});
