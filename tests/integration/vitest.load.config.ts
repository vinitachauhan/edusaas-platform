import { fileURLToPath } from 'node:url';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// Peak-day load tests (ADR 0015 section 5): `pnpm test:load`. Not part of `pnpm test`.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['load/peak.load.ts'],
    globalSetup: [fileURLToPath(import.meta.resolve('@edusaas/testing/global-setup'))],
    testTimeout: 600_000,
    hookTimeout: 900_000,
    fileParallelism: false,
  },
});
