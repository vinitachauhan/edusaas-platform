import { sql } from 'kysely';
import { createTestDatabase, type TestDatabase } from '@edusaas/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_KINDS, migrate } from '../src/index';

const EXPECTED_SCHEMAS = { global: ['platform'], region: ['app', 'identity'] } as const;

describe.each(DATABASE_KINDS)('%s migrations', (kind) => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({ label: kind });
  });
  afterAll(async () => db?.destroy());

  const schemas = async () =>
    (
      await sql<{ nspname: string }>`select nspname from pg_namespace
        where nspname in ('app', 'identity', 'platform') order by 1`.execute(db.owner)
    ).rows.map((r) => r.nspname);

  it('migrates up, down to zero, and up again', async () => {
    const up = await migrate(db.owner, kind, 'latest');
    expect(up.error).toBeUndefined();
    expect(up.results?.every((r) => r.status === 'Success')).toBe(true);
    expect(await schemas()).toEqual(EXPECTED_SCHEMAS[kind]);

    const down = await migrate(db.owner, kind, 'reset');
    expect(down.error).toBeUndefined();
    expect(await schemas()).toEqual([]);

    const again = await migrate(db.owner, kind, 'latest');
    expect(again.error).toBeUndefined();
    expect(await schemas()).toEqual(EXPECTED_SCHEMAS[kind]);
  });
});
