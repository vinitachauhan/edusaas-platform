import { createTestDatabase } from '@edusaas/testing';
import { createDb, migrate, type DatabaseKind } from '../src/index';

/** A migrated test database plus connections for each runtime role. */
export async function migratedDatabase(kind: DatabaseKind) {
  const db = await createTestDatabase({
    label: kind,
    prepare: async (owner) => {
      const r = await migrate(owner, kind, 'latest');
      if (r.error) throw r.error;
    },
  });
  const app = createDb({ connectionString: db.url('edusaas_app') });
  const auth = createDb({ connectionString: db.url('edusaas_auth') });
  return {
    ...db,
    app,
    auth,
    async destroy() {
      await app.destroy();
      await auth.destroy();
      await db.destroy();
    },
  };
}
