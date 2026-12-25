import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: [fileURLToPath(import.meta.resolve('@edusaas/testing/global-setup'))],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
