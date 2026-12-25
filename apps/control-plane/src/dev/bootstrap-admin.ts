import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { loadDotEnv, z } from '@edusaas/config';
import { createDb, type GlobalDatabase } from '@edusaas/db';
import { generateToken, hashToken } from '@edusaas/identity';
import { AccessService } from '../staff/access.service';
import { PlatformAudit } from '../audit/platform-audit.service';

/**
 * Creates the first Super Admin and prints their invitation link (ADR 0004).
 * Refuses when a Super Admin already exists: after that, staff are invited from the console.
 *
 *   pnpm --filter @edusaas/control-plane bootstrap-admin -- --email you@company.com --name "Your Name"
 */
async function main() {
  await loadDotEnv();
  const { values } = parseArgs({
    options: { email: { type: 'string' }, name: { type: 'string' } },
  });
  const args = z
    .object({
      email: z.string().trim().toLowerCase().email(),
      name: z.string().trim().min(1).max(200),
    })
    .parse(values);
  const env = z
    .object({
      CONTROL_DATABASE_URL: z.string().url(),
      ADMIN_APP_URL: z.string().url().default('http://localhost:3001'),
      STAFF_INVITE_TTL_DAYS: z.coerce.number().int().default(7),
    })
    .parse(process.env);
  const db = createDb<GlobalDatabase>({
    connectionString: env.CONTROL_DATABASE_URL,
    applicationName: 'edusaas-bootstrap-admin',
  });
  try {
    const access = new AccessService(db);
    await access.syncTemplates();
    const superRole = await access.superAdminRoleId();
    const existing = await db
      .selectFrom('platform.staff_role as sr')
      .innerJoin('platform.staff as s', 's.id', 'sr.staff_id')
      .select('s.email')
      .where('sr.role_id', '=', superRole)
      .where('s.status', '<>', 'disabled')
      .executeTakeFirst();
    if (existing) {
      console.error('A Super Admin already exists. Invite further staff from the Admin console.');
      process.exitCode = 1;
      return;
    }
    const token = generateToken();
    await db.transaction().execute(async (trx) => {
      const s = await trx
        .insertInto('platform.staff')
        .values({ email: args.email, display_name: args.name })
        .onConflict((oc) =>
          oc
            .column('email')
            .doUpdateSet({ display_name: args.name, status: 'invited', updated_at: new Date() }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('platform.staff_role')
        .values({ staff_id: s.id, role_id: superRole })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await trx
        .updateTable('platform.staff_invite')
        .set({ revoked_at: new Date() })
        .where('staff_id', '=', s.id)
        .where('accepted_at', 'is', null)
        .execute();
      await trx
        .insertInto('platform.staff_invite')
        .values({
          staff_id: s.id,
          token_hash: hashToken(token),
          expires_at: new Date(Date.now() + env.STAFF_INVITE_TTL_DAYS * 86_400_000),
        })
        .execute();
      await new PlatformAudit(db).record(
        null,
        {
          action: 'staff.bootstrapped',
          target: { type: 'staff', id: s.id },
          metadata: { role: 'super_admin' },
        },
        trx,
      );
    });
    console.log(
      `Super Admin invitation for ${args.email}:\n  ${new URL('/invite', env.ADMIN_APP_URL).toString()}#token=${token}`,
    );
  } finally {
    await db.destroy();
  }
}

void main();
