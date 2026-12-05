import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    // Tests import the shared package from source so they never run against a stale build.
    alias: { '@pariksha/shared': path.resolve(__dirname, 'packages/shared/src/index.ts') },
  },
  test: {
    include: ['packages/**/test/**/*.test.ts', 'services/**/test/**/*.test.ts', 'scenarios/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Integration tests share one Postgres database and one Redis, so run files one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
