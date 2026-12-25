import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Kysely } from 'kysely';
import {
  Migrator,
  type Migration,
  type MigrationProvider,
  type MigrationResultSet,
} from 'kysely/migration';

export const MIGRATION_SCHEMA = 'meta';

/** `global` = control-plane database; `region` = a regional data-plane database. */
export const DATABASE_KINDS = ['global', 'region'] as const;
export type DatabaseKind = (typeof DATABASE_KINDS)[number];

/**
 * Loads migration files by file URL. Kysely's FileMigrationProvider imports raw
 * paths, and on Windows a raw path like C:\... is not a valid ESM specifier.
 */
export class UrlMigrationProvider implements MigrationProvider {
  constructor(private readonly folder: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const files = (await fs.readdir(this.folder))
      .filter((f) => /\.(ts|js|mjs|cjs)$/.test(f) && !f.endsWith('.d.ts'))
      .sort();
    const migrations: Record<string, Migration> = {};
    for (const file of files) {
      const mod = (await import(pathToFileURL(path.join(this.folder, file)).href)) as Migration & {
        default?: Migration;
      };
      const m = mod.default ?? mod;
      if (typeof m.up !== 'function' || typeof m.down !== 'function') {
        throw new Error(`Migration ${file} must export both up() and down()`);
      }
      migrations[file.replace(/\.(ts|js|mjs|cjs)$/, '')] = m;
    }
    return migrations;
  }
}

export function migrationsFolder(kind: DatabaseKind): string {
  // Works from src/ (tsx, vitest) and from dist/ (built).
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'migrations', kind);
}

export function createMigrator<DB>(
  db: Kysely<DB>,
  kind: DatabaseKind,
  folder = migrationsFolder(kind),
): Migrator {
  return new Migrator({
    db,
    provider: new UrlMigrationProvider(folder),
    migrationTableSchema: MIGRATION_SCHEMA,
  });
}

export type MigrateCommand = 'latest' | 'up' | 'down' | 'reset';

export async function migrate<DB>(
  db: Kysely<DB>,
  kind: DatabaseKind,
  command: MigrateCommand,
  folder?: string,
): Promise<MigrationResultSet> {
  const migrator = createMigrator(db, kind, folder);
  switch (command) {
    case 'latest':
      return migrator.migrateToLatest();
    case 'up':
      return migrator.migrateUp();
    case 'down':
      return migrator.migrateDown();
    case 'reset': {
      // Roll back one migration at a time until none are applied.
      const results: NonNullable<MigrationResultSet['results']> = [];
      for (;;) {
        const r = await migrator.migrateDown();
        if (r.error) return { error: r.error, results: [...results, ...(r.results ?? [])] };
        if (!r.results?.length) return { results };
        results.push(...r.results);
      }
    }
  }
}
