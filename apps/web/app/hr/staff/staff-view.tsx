'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import { type Appraisal, type Balance, type Payslip, type PayslipRow } from '../../../lib/hr';
import { money } from '../../../lib/money';
import { dateText, downloadFile, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { PayslipCard, TableRegion } from '../parts';

interface Overview {
  staff: {
    id: string;
    name: string;
    employeeNo: string | null;
    designation: string | null;
    joinedOn: string | null;
  };
  shift: { id: string; name: string } | null;
  shifts: { id: string; name: string; startsAt: string; endsAt: string }[];
  balances: Balance[];
  appraisals: Appraisal[];
  can: { manage: boolean };
}

interface Pay {
  country: string;
  currency: string;
  profile: {
    payeeName: string;
    accountLast4: string | null;
    payMode: 'bypass' | 'platform';
    statutory: Record<string, unknown>;
  } | null;
  structures: {
    id: string;
    effectiveFrom: string;
    currency: string;
    lines: {
      code: string;
      name: string;
      kind: string;
      amountMinor: number;
      prorate?: boolean;
      taxable?: boolean;
    }[];
  }[];
  payslips: PayslipRow[];
  can: { manage: boolean };
}

const yes = (v: string | undefined) => !v || /^(y|yes|true|1)$/i.test(v.trim());

/** Parses "CODE, name, earning, 1000.00, yes, yes" lines into structure lines. */
function parseLines(text: string) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => {
      const [code, name, kind, amount, prorate, taxable] = l.split(',').map((x) => x.trim());
      const minor = Math.round(Number(amount) * 100);
      if (
        !code ||
        !name ||
        (kind !== 'earning' && kind !== 'deduction') ||
        !Number.isFinite(minor) ||
        minor <= 0
      )
        throw new Error(t('payroll.linesInvalid', { n: i + 1 }));
      return {
        code: code.toUpperCase(),
        name,
        kind,
        amountMinor: minor,
        prorate: yes(prorate),
        taxable: kind === 'earning' ? yes(taxable) : false,
      };
    });
}

/** One staff member's HR and pay record (ADR 0013 §2, §3, §6). */
export function StaffHrView() {
  use(browser('Staff records belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const hr = !!info && !!id && can('hr.staff_attendance.view') && hasModule('hr');
  const payroll =
    !!info && !!id && (can('payroll.manage') || can('payroll.run')) && hasModule('payroll');
  const o = useResource<Overview>(tenant, hr ? `/v1/hr/staff/${id}` : null);
  const p = useResource<Pay>(tenant, payroll ? `/v1/payroll/staff/${id}` : null);
  const { notice, error, busy, run } = useAction();
  const [adjust, setAdjust] = useState({ typeId: '', days: '', note: '' });
  const [draft, setDraft] = useState<Record<string, Partial<Appraisal>>>({});
  const [newPeriod, setNewPeriod] = useState('');
  const [profile, setProfile] = useState<Record<string, unknown> | null>(null);
  const [account, setAccount] = useState('');
  const [structure, setStructure] = useState({ from: '', lines: '' });
  const [slip, setSlip] = useState<Payslip | null>(null);
  if (!tenant) return null;
  const d = o.data;
  const pay = p.data;

  const assign = (shiftId: string) =>
    void run(
      () =>
        regionApi(tenant, `/v1/hr/staff/${id}/shift`, {
          method: 'PUT',
          body: { shiftId: shiftId || null },
        }),
      t('hr.saved'),
      () => o.reload(),
    );

  const doAdjust = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/hr/leave/balances/${id}/adjust`, {
          method: 'POST',
          body: {
            leaveTypeId: adjust.typeId || d!.balances.find((b) => b.paid)!.typeId,
            days: Number(adjust.days),
            note: adjust.note,
          },
        }),
      t('hr.saved'),
      async () => {
        setAdjust({ typeId: adjust.typeId, days: '', note: '' });
        await o.reload();
      },
    );
  };

  const createAppraisal = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/hr/staff/${id}/appraisals`, {
          method: 'POST',
          body: { period: newPeriod },
        }),
      t('hr.saved'),
      async () => {
        setNewPeriod('');
        await o.reload();
      },
    );
  };

  const saveAppraisal = (a: Appraisal, share: boolean) => {
    const v = { ...a, ...draft[a.id] };
    void run(
      async () => {
        await regionApi(tenant, `/v1/hr/appraisals/${a.id}`, {
          method: 'PUT',
          body: {
            period: v.period,
            rating: v.rating ?? null,
            strengths: v.strengths ?? '',
            improvements: v.improvements ?? '',
            goals: v.goals ?? '',
          },
        });
        if (share) await regionApi(tenant, `/v1/hr/appraisals/${a.id}/share`, { method: 'POST' });
      },
      t('hr.saved'),
      () => o.reload(),
    );
  };

  const prof =
    profile ??
    (pay
      ? {
          payeeName: pay.profile?.payeeName ?? d?.staff.name ?? '',
          payMode: pay.profile?.payMode ?? 'bypass',
          ...(pay.profile?.statutory ?? {}),
        }
      : null);
  const setProf = (patch: Record<string, unknown>) => setProfile({ ...prof, ...patch });

  const saveProfile = (e: FormEvent) => {
    e.preventDefault();
    if (!prof || !pay) return;
    const { payeeName, payMode, ...statutory } = prof;
    void run(
      () =>
        regionApi(tenant, `/v1/payroll/staff/${id}/profile`, {
          method: 'PUT',
          body: { payeeName, payMode, statutory, ...(account ? { account } : {}) },
        }),
      t('hr.saved'),
      async () => {
        setAccount('');
        setProfile(null);
        await p.reload();
      },
    );
  };

  const addStructure = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/payroll/staff/${id}/structures`, {
          method: 'POST',
          body: { effectiveFrom: structure.from, lines: parseLines(structure.lines) },
        }),
      t('hr.saved'),
      async () => {
        setStructure({ from: '', lines: '' });
        await p.reload();
      },
    );
  };

  const open = (sid: string) =>
    void run(() => regionApi<Payslip>(tenant, `/v1/payroll/payslips/${sid}`), undefined, setSlip);
  const pdf = (s: { id: string; period: string }) =>
    void run(() =>
      downloadFile(tenant, `/v1/payroll/payslips/${s.id}/pdf`, `payslip-${s.period}.pdf`),
    );

  const check = (key: string, label: string, byDefault = true) => (
    <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
      <input
        type="checkbox"
        checked={prof?.[key] === undefined ? byDefault : prof[key] === true}
        onChange={(e) => setProf({ [key]: e.target.checked })}
      />
      {label}
    </label>
  );

  return (
    <PageShell title={d?.staff.name ?? t('hr.staffTitle')}>
      <p>
        <Link href="/hr/attendance">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{d?.staff.name ?? t('hr.staffTitle')}</h1>
      {d?.staff.designation && <p>{d.staff.designation}</p>}
      {(tenantError || o.error || p.error) && (
        <Alert tone="error">{tenantError ?? o.error ?? p.error}</Alert>
      )}
      {info && !hr && !payroll && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {d && d.can.manage && (
        <Card title={t('hr.assignShift')}>
          <SelectField
            label={t('hr.assignShift')}
            value={d.shift?.id ?? ''}
            disabled={busy}
            onChange={(e) => assign(e.target.value)}
            options={[
              { value: '', label: t('hr.noneShift') },
              ...d.shifts.map((s) => ({
                value: s.id,
                label: `${s.name} (${s.startsAt}–${s.endsAt})`,
              })),
            ]}
          />
        </Card>
      )}

      {d && (
        <Card title={t('hr.balances')}>
          <TableRegion label={t('hr.balances')}>
            <thead>
              <tr>
                <th scope="col">{t('hr.type')}</th>
                <th scope="col">{t('hr.granted')}</th>
                <th scope="col">{t('hr.carried')}</th>
                <th scope="col">{t('hr.adjusted')}</th>
                <th scope="col">{t('hr.used')}</th>
                <th scope="col">{t('hr.available')}</th>
              </tr>
            </thead>
            <tbody>
              {d.balances.map((b) => (
                <tr key={b.typeId}>
                  <td>{b.name}</td>
                  <td>{b.granted ?? '–'}</td>
                  <td>{b.carried ?? '–'}</td>
                  <td>{b.adjusted ?? '–'}</td>
                  <td>{b.used ?? '–'}</td>
                  <td>{b.paid ? b.available : t('hr.unpaid')}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
          {d.can.manage && d.balances.some((b) => b.paid) && (
            <form onSubmit={doAdjust} style={{ marginTop: 16 }}>
              <h3 style={{ fontSize: 18 }}>{t('hr.adjust')}</h3>
              <SelectField
                label={t('hr.type')}
                value={adjust.typeId || d.balances.find((b) => b.paid)!.typeId}
                onChange={(e) => setAdjust({ ...adjust, typeId: e.target.value })}
                options={d.balances
                  .filter((b) => b.paid)
                  .map((b) => ({ value: b.typeId, label: b.name }))}
              />
              <TextField
                label={t('hr.adjustDays')}
                type="number"
                step={0.5}
                required
                value={adjust.days}
                onChange={(e) => setAdjust({ ...adjust, days: e.target.value })}
              />
              <TextField
                label={t('hr.adjustNote')}
                required
                maxLength={300}
                value={adjust.note}
                onChange={(e) => setAdjust({ ...adjust, note: e.target.value })}
              />
              <Button type="submit" disabled={busy || !adjust.days || !adjust.note}>
                {t('hr.save')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {d && d.can.manage && (
        <Card title={t('hr.appraisals')}>
          {d.appraisals.map((a) => {
            const v = { ...a, ...draft[a.id] };
            const set = (patch: Partial<Appraisal>) =>
              setDraft({ ...draft, [a.id]: { ...draft[a.id], ...patch } });
            return (
              <article
                key={a.id}
                style={{
                  borderBottom: '1px solid var(--eds-color-border)',
                  paddingBottom: 12,
                  marginBottom: 12,
                }}
              >
                <h3 style={{ fontSize: 18 }}>
                  {a.period} · {t(`hr.ap.${a.status}` as 'hr.ap.draft')}
                </h3>
                {a.status === 'draft' ? (
                  <>
                    <SelectField
                      label={t('hr.rating')}
                      value={v.rating ? String(v.rating) : ''}
                      onChange={(e) =>
                        set({ rating: e.target.value ? Number(e.target.value) : null })
                      }
                      options={[
                        { value: '', label: '–' },
                        ...[1, 2, 3, 4, 5].map((r) => ({
                          value: String(r),
                          label: t('hr.ratingOf', { rating: r }),
                        })),
                      ]}
                    />
                    <TextAreaField
                      label={t('hr.strengths')}
                      maxLength={4000}
                      value={v.strengths ?? ''}
                      onChange={(e) => set({ strengths: e.target.value })}
                    />
                    <TextAreaField
                      label={t('hr.improvements')}
                      maxLength={4000}
                      value={v.improvements ?? ''}
                      onChange={(e) => set({ improvements: e.target.value })}
                    />
                    <TextAreaField
                      label={t('hr.goals')}
                      maxLength={4000}
                      value={v.goals ?? ''}
                      onChange={(e) => set({ goals: e.target.value })}
                    />
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => saveAppraisal(a, false)}
                      >
                        {t('hr.save')}
                      </Button>
                      <Button disabled={busy || !v.rating} onClick={() => saveAppraisal(a, true)}>
                        {t('hr.share')}
                      </Button>
                    </div>
                  </>
                ) : (
                  <p>
                    {a.rating !== null && t('hr.ratingOf', { rating: a.rating })}
                    {a.staffComment && (
                      <>
                        <br />
                        {t('hr.staffComment')}: {a.staffComment}
                      </>
                    )}
                  </p>
                )}
              </article>
            );
          })}
          <form onSubmit={createAppraisal}>
            <TextField
              label={t('hr.period')}
              required
              maxLength={40}
              value={newPeriod}
              onChange={(e) => setNewPeriod(e.target.value)}
            />
            <Button type="submit" disabled={busy || !newPeriod}>
              {t('hr.newAppraisal')}
            </Button>
          </form>
        </Card>
      )}

      {pay && prof && pay.can.manage && (
        <Card title={t('payroll.profile')}>
          {pay.profile?.accountLast4 && (
            <p>{t('payroll.accountOnFile', { last4: pay.profile.accountLast4 })}</p>
          )}
          <form onSubmit={saveProfile}>
            <TextField
              label={t('payroll.payeeName')}
              required
              maxLength={120}
              value={String(prof.payeeName ?? '')}
              onChange={(e) => setProf({ payeeName: e.target.value })}
            />
            <TextField
              label={t('payroll.account')}
              autoComplete="off"
              maxLength={64}
              value={account}
              onChange={(e) => setAccount(e.target.value)}
            />
            <SelectField
              label={t('payroll.payMode')}
              value={String(prof.payMode)}
              onChange={(e) => setProf({ payMode: e.target.value })}
              options={(['bypass', 'platform'] as const).map((m) => ({
                value: m,
                label: t(`payroll.mode.${m}`),
              }))}
            />
            {pay.country === 'IN' ? (
              <>
                {check('pfEnabled', t('payroll.pf'))}
                {check('pfOnFullBasic', t('payroll.pfFullBasic'), false)}
                {check('esiEnabled', t('payroll.esi'))}
                {check('panProvided', t('payroll.pan'))}
                <SelectField
                  label={t('payroll.ptState')}
                  value={String(prof.ptState ?? 'NONE')}
                  onChange={(e) => setProf({ ptState: e.target.value })}
                  options={['NONE', 'MH', 'KA', 'WB', 'TS', 'GJ'].map((s) => ({
                    value: s,
                    label: s,
                  }))}
                />
                <SelectField
                  label={t('payroll.taxRegime')}
                  value={String(prof.taxRegime ?? 'new')}
                  onChange={(e) => setProf({ taxRegime: e.target.value })}
                  options={(['new', 'old'] as const).map((r) => ({
                    value: r,
                    label: t(`payroll.regime.${r}`),
                  }))}
                />
              </>
            ) : (
              <>
                <SelectField
                  label={t('payroll.filingStatus')}
                  value={String(prof.filingStatus ?? 'single')}
                  onChange={(e) => setProf({ filingStatus: e.target.value })}
                  options={(['single', 'married_joint', 'head_of_household'] as const).map((f) => ({
                    value: f,
                    label: t(`payroll.fs.${f}`),
                  }))}
                />
                {check('multipleJobs', t('payroll.multipleJobs'), false)}
                <TextField
                  label={t('payroll.workState')}
                  maxLength={2}
                  value={String(prof.workState ?? 'TX')}
                  onChange={(e) => setProf({ workState: e.target.value.toUpperCase() })}
                />
              </>
            )}
            <Button type="submit" disabled={busy}>
              {t('payroll.saveProfile')}
            </Button>
          </form>
        </Card>
      )}

      {pay && (
        <Card title={t('payroll.structure')}>
          {!pay.structures.length && <p>{t('payroll.noStructure')}</p>}
          {pay.structures.map((s) => (
            <section key={s.id} style={{ marginBottom: 12 }}>
              <h3 style={{ fontSize: 17 }}>
                {t('payroll.from', { date: dateText(s.effectiveFrom) })}
              </h3>
              <ul>
                {s.lines.map((l) => (
                  <li key={l.code}>
                    {l.name} ({l.code}): {money(l.amountMinor, s.currency)}
                    {l.kind === 'deduction' && ` · ${t('payroll.deductions').toLowerCase()}`}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {pay.can.manage && (
            <form onSubmit={addStructure}>
              <h3 style={{ fontSize: 18 }}>{t('payroll.newStructure')}</h3>
              <TextField
                label={t('payroll.effectiveFrom')}
                type="date"
                required
                value={structure.from}
                onChange={(e) => setStructure({ ...structure, from: e.target.value })}
              />
              <TextAreaField
                label={t('payroll.lines')}
                required
                rows={5}
                value={structure.lines}
                placeholder={
                  'BASIC, Basic, earning, 30000, yes, yes\nHRA, House rent allowance, earning, 15000, yes, yes'
                }
                onChange={(e) => setStructure({ ...structure, lines: e.target.value })}
              />
              <Button type="submit" disabled={busy || !structure.from || !structure.lines}>
                {t('payroll.addStructure')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {pay && !!pay.payslips.length && (
        <Card title={t('payroll.payslipsTitle')}>
          <TableRegion label={t('payroll.payslipsTitle')}>
            <thead>
              <tr>
                <th scope="col">{t('payroll.month')}</th>
                <th scope="col">{t('payroll.status')}</th>
                <th scope="col">{t('payroll.net')}</th>
                <th scope="col">
                  <span className="eds-sr-only">{t('payroll.view')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pay.payslips.map((s) => (
                <tr key={s.id}>
                  <td>{s.period}</td>
                  <td>
                    {s.status === 'final' ? t('payroll.rs.approved') : t('payroll.rs.computed')}
                  </td>
                  <td>{money(s.netMinor, s.currency)}</td>
                  <td>
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => open(s.id)}
                      aria-label={`${t('payroll.view')} ${s.period}`}
                    >
                      {t('payroll.view')}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </Card>
      )}
      {slip && <PayslipCard slip={slip} onClose={() => setSlip(null)} onPdf={() => pdf(slip)} />}
    </PageShell>
  );
}
