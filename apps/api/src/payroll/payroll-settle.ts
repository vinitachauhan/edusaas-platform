import type { TenantTrx } from '../tenancy/tenant-db.service';

/**
 * Marks a run paid once every payslip with something to pay has a paid payout
 * (ADR 0013 §4). Called after a payout's outcome is known: at once for payouts
 * outside the platform, from the payout webhook for platform payouts.
 */
export async function settlePayrollRun(trx: TenantTrx, runId: string): Promise<boolean> {
  const run = await trx
    .selectFrom('app.payroll_run')
    .select(['id', 'status'])
    .where('id', '=', runId)
    .forUpdate()
    .executeTakeFirst();
  if (!run || run.status !== 'paying') return false;
  const open = await trx
    .selectFrom('app.payslip as s')
    .select('s.id')
    .where('s.run_id', '=', runId)
    .where('s.status', '=', 'final')
    .where('s.net_minor', '>', '0')
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('app.payout as p')
            .select('p.id')
            .whereRef('p.payslip_id', '=', 's.id')
            .where('p.status', '=', 'paid'),
        ),
      ),
    )
    .limit(1)
    .executeTakeFirst();
  if (open) return false;
  await trx
    .updateTable('app.payroll_run')
    .set({ status: 'paid', paid_at: new Date(), updated_at: new Date() })
    .where('id', '=', runId)
    .execute();
  return true;
}

/** The run a salary payout belongs to, if any. */
export async function runOfPayslip(trx: TenantTrx, payslipId: string) {
  const s = await trx
    .selectFrom('app.payslip')
    .select('run_id')
    .where('id', '=', payslipId)
    .executeTakeFirst();
  return s?.run_id ?? null;
}
