import { defineConfig } from 'vitest/config';

// Peak-day load against a deployed region: `pnpm test:load:staging` (see load/staging.load.ts).
// Nothing runs locally, so no PostgreSQL global setup.
export default defineConfig({
  test: {
    include: ['load/staging.load.ts'],
    testTimeout: 1_800_000,
    hookTimeout: 3_600_000,
    fileParallelism: false,
  },
});
