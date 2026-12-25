import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/global-setup.ts'],
  format: ['esm'],
  // Declarations come from tsc (tsconfig.build.json): tsup's dts bundler rejects the vitest augmentation.
  dts: false,
  clean: true,
  sourcemap: true,
  external: ['vitest', 'embedded-postgres', 'pg'],
});
