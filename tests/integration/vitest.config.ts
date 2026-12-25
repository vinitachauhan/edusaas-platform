import { fileURLToPath } from 'node:url';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC keeps decorator metadata, which NestJS dependency injection needs.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: [fileURLToPath(import.meta.resolve('@edusaas/testing/global-setup'))],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    // Each file starts its own three databases and three servers.
    fileParallelism: false,
  },
});
