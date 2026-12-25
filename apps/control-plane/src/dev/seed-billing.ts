import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Kysely } from 'kysely';
import { loadDotEnv } from '@edusaas/config';
import type { GlobalDatabase } from '@edusaas/db';
import { AppModule } from '../app.module';
import { BillingClockService } from '../billing/clock.service';
import { FxService } from '../billing/fx.service';
import { readControlEnv } from '../env';
import { CONTROL_DB } from '../infra/tokens';

/**
 * Local billing demo data (Phase 3): `pnpm --filter @edusaas/control-plane seed-billing`,
 * after `pnpm db:seed`.
 *
 * - Puts EXAMPLE USD prices on slabs that have none. The draft leaves prices "TBD":
 *   real prices are entered by the Super Admin under Plans.
 * - Imports today's exchange rates; offline, it switches India to a manual rate of
 *   83.25 and says so.
 * - Runs the reconcile job, which starts a 21-day trial for every tenant without a
 *   subscription (such as the seeded Greenfield and Apex) and pushes entitlements to
 *   the regions that are running.
 *
 * Refuses to run in staging or production.
 */
const EXAMPLE_MONTHLY_USD_MINOR: Record<string, number[]> = {
  // Per student per month, by slab: 0–100, 101–500, 501–2000, 2001–5000, 5001+.
  solo: [100, 90, 80, 70, 60],
  starter: [150, 135, 120, 105, 90],
  growth: [200, 180, 160, 140, 120],
  enterprise: [300, 270, 240, 210, 180],
};

async function main() {
  await loadDotEnv();
  process.env.BILLING_TICK_SECONDS = '0';
  const env = readControlEnv();
  if (env.APP_ENV === 'staging' || env.APP_ENV === 'production') {
    console.error('seed-billing is for local and dev environments only.');
    process.exitCode = 1;
    return;
  }
  const log = new Logger('SeedBilling');
  const ctx = await NestFactory.createApplicationContext(AppModule.register(env), {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const db = ctx.get<Kysely<GlobalDatabase>>(CONTROL_DB);

    let priced = 0;
    for (const [plan, units] of Object.entries(EXAMPLE_MONTHLY_USD_MINOR)) {
      const slabs = await db
        .selectFrom('platform.plan_price')
        .select(['id', 'cycle', 'slab_min'])
        .where('plan_key', '=', plan)
        .where('unit_usd_minor', 'is', null)
        .orderBy('slab_min')
        .execute();
      // Position among all of the plan's slabs, priced or not.
      const all = await db
        .selectFrom('platform.plan_price')
        .select('slab_min')
        .distinct()
        .where('plan_key', '=', plan)
        .execute();
      const mins = all.map((r) => r.slab_min).sort((a, b) => a - b);
      for (const s of slabs) {
        const monthly = units[Math.min(mins.indexOf(s.slab_min), units.length - 1)]!;
        // Annual: ten months for twelve.
        const unit = s.cycle === 'annual' ? monthly * 10 : monthly;
        await db
          .updateTable('platform.plan_price')
          .set({ unit_usd_minor: String(unit) })
          .where('id', '=', s.id)
          .execute();
        priced++;
      }
    }
    log.log(
      priced
        ? `Set EXAMPLE prices on ${priced} slab(s).`
        : 'Every slab already has a price; left as is.',
    );

    const fx = ctx.get(FxService);
    try {
      const r = await fx.importDaily();
      log.log(`Imported rates for ${r.date}: ${r.imported.join(', ') || 'none needed'}.`);
    } catch (e) {
      log.warn(
        `Rate import failed (${(e as Error).message}). Using a manual INR rate of 83.25 instead.`,
      );
      await db
        .updateTable('platform.country_profile')
        .set({ fx_source: 'manual' })
        .where('country', '=', 'IN')
        .execute();
      await fx.setManual('INR', new Date().toISOString().slice(0, 10), '83.25', null);
    }

    await ctx.get(BillingClockService).reconcile(new Date());
    log.log('Done. Sign in as owner@greenfield.test or owner@apex.test and open /billing.');
  } finally {
    await ctx.close();
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
