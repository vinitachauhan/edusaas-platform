import { defineConfig } from 'tsup';

export default defineConfig({
  // cli.ts starts with a hashbang, which esbuild keeps, so dist/cli.js runs as a command.
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['esm', 'cjs'],
  // tsup's declaration build sets baseUrl, which TypeScript 6 deprecates.
  dts: { entry: 'src/index.ts', compilerOptions: { ignoreDeprecations: '6.0' } },
  clean: true,
  sourcemap: true,
});
