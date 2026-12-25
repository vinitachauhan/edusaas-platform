// Shared flat config. Each workspace runs `eslint .` and ESLint finds this file
// by walking up from the workspace directory.
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.next/**',
      // Static exports of the web app and admin console (next build, output: 'export').
      'apps/*/out/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/next-env.d.ts',
      // tsup writes this for a moment while bundling its config; a parallel build can leave it mid-scan.
      '**/*.bundled_*.mjs',
      '**/playwright-report/**',
      '**/test-results/**',
      '.local-pg/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      'no-console': 'off',
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}', 'apps/admin/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    // NestJS dependency injection reads constructor parameter types at runtime,
    // so those imports must stay value imports.
    files: [
      'apps/api/**/*.ts',
      'apps/worker/**/*.ts',
      'apps/auth-edge/**/*.ts',
      'apps/control-plane/**/*.ts',
    ],
    rules: { '@typescript-eslint/consistent-type-imports': 'off' },
  },
  {
    // Module boundaries: apps may depend on packages, never on each other.
    files: ['apps/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/apps/*', '../../apps/*'],
              message: 'Apps must not import from other apps; share code through packages/.',
            },
          ],
        },
      ],
    },
  },
);
