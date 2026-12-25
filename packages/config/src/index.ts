import { z } from 'zod';

export { z };

/** Region codes for the regional data planes (see IMPLEMENTATION_PLAN §1). */
export const REGIONS = ['in', 'us'] as const;
export type Region = (typeof REGIONS)[number];

/** Variables every service reads. Apps extend this with their own. */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: z.enum(['local', 'dev', 'staging', 'production']).default('local'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvValidationError';
  }
}

/**
 * Parse and validate environment variables against a zod schema.
 * Fails fast at startup, listing every problem at once. Values are never echoed,
 * so secrets cannot leak into logs.
 */
export function loadEnv<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined> = process.env,
): z.infer<S> {
  // An empty value (`KEY=` in .env) means "not set", so defaults and optional checks apply.
  const present = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const result = schema.safeParse(present);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return result.data;
}

/**
 * Load the nearest .env file (searching upward from cwd) into process.env.
 * Values already in the environment win, so real deployments (ECS task env,
 * secrets manager) are never overridden by a stray file. Local development only.
 *
 * ENV_FILE names an extra file, next to .env, loaded first so its values win:
 * for example ENV_FILE=.env.us runs a second regional API locally.
 * Returns the files loaded.
 */
export async function loadDotEnv(startDir: string = process.cwd()): Promise<string[]> {
  const { existsSync } = await import('node:fs');
  const path = await import('node:path');
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, '.env');
    if (existsSync(candidate)) {
      const loaded: string[] = [];
      const extra = process.env.ENV_FILE;
      if (extra) {
        const file = path.resolve(dir, extra);
        if (!existsSync(file)) throw new Error(`ENV_FILE ${extra} not found next to ${candidate}`);
        process.loadEnvFile(file);
        loaded.push(file);
      }
      process.loadEnvFile(candidate);
      loaded.push(candidate);
      return loaded;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
}
