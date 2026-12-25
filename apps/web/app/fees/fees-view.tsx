'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { amount, toMinor } from '../../lib/fees';
import { groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Head {
  id: string;
  name: string;
  archived: boolean;
}

interface StructureRow {
  id: string;
  name: string;
  groupName: string;
  status: string;
  appliedAt: string | null;
  totalMinor: number;
}

interface InstalmentForm {
  name: string;
  dueOn: string;
  amounts: Record<string, string>;
}

const emptyInstalment = (): InstalmentForm => ({ name: '', dueOn: '', amounts: {} });

/** Fee heads and structures of the year, and a new structure (ADR 0010 §1). */
export function FeesView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.view');
  const manage = can('fees.structure.manage');
  const heads = useResource<{ heads: Head[]; canManage: boolean }>(
    tenant,
    allowed ? '/v1/fees/heads' : null,
  );
  const list = useResource<{ academicYear: { name: string }; structures: StructureRow[] }>(
    tenant,
    allowed ? '/v1/fees/structures' : null,
  );
  const { structure } = useStructure(tenant, allowed && manage);
  const [headName, setHeadName] = useState('');
  const [form, setForm] = useState({
    groupId: '',
    name: '',
    fineKind: '',
    fineAmount: '',
    graceDays: '0',
    fineCap: '',
  });
  const [instalments, setInstalments] = useState<InstalmentForm[]>([emptyInstalment()]);
  const { notice, error, busy, run, setError } = useAction();
  if (!tenant) return null;
  const currency = info?.tenant.currency ?? 'INR';
  const liveHeads = (heads.data?.heads ?? []).filter((h) => !h.archived);

  const addHead = () =>
    run(
      () => regionApi(tenant, '/v1/fees/heads', { method: 'POST', body: { name: headName } }),
      t('fees.headAdded'),
      async () => {
        setHeadName('');
        await heads.reload();
      },
    );

  const submit = () => {
    const body = {
      groupId: form.groupId,
      name: form.name,
      fine: form.fineKind
        ? {
            kind: form.fineKind,
            amountMinor: toMinor(form.fineAmount),
            graceDays: Number(form.graceDays) || 0,
            capMinor: form.fineCap ? toMinor(form.fineCap) : null,
          }
        : null,
      instalments: instalments.map((i) => ({
        name: i.name,
        dueOn: i.dueOn,
        lines: Object.entries(i.amounts)
          .map(([headId, v]) => ({ headId, amountMinor: toMinor(v) }))
          .filter((l) => l.amountMinor !== null),
      })),
    };
    if (body.instalments.some((i) => !i.lines.length)) {
      setError(t('fees.instalmentNeedsAmount'));
      return;
    }
    void run(
      () => regionApi<{ id: string }>(tenant, '/v1/fees/structures', { method: 'POST', body }),
      t('fees.structureCreated'),
      (r) => window.location.assign(`/fees/structure?id=${r.id}`),
    );
  };

  const setInstalment = (k: number, patch: Partial<InstalmentForm>) =>
    setInstalments(instalments.map((x, i) => (i === k ? { ...x, ...patch } : x)));

  return (
    <PageShell title={t('fees.title')}>
      <nav
        aria-label={t('fees.sections')}
        style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12 }}
      >
        <Link href="/home">{t('app.name')}</Link>
        <Link href="/fees/concessions">{t('fees.concessions')}</Link>
        {can('fees.reports.view') && <Link href="/fees/reports">{t('fees.reports')}</Link>}
        {manage && <Link href="/fees/settings">{t('fees.settings')}</Link>}
        {can('ledger.view') && <Link href="/finance">{t('finance.title')}</Link>}
      </nav>
      <h1 style={{ fontSize: 26 }}>{t('fees.title')}</h1>
      <p>{t('fees.intro')}</p>
      {(tenantError || list.error || heads.error) && (
        <Alert tone="error">{tenantError ?? list.error ?? heads.error}</Alert>
      )}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {list.data && (
        <Card title={t('fees.structuresFor', { year: list.data.academicYear.name })}>
          {!list.data.structures.length && <p>{t('fees.noStructures')}</p>}
          {!!list.data.structures.length && (
            <div
              role="region"
              aria-label={t('fees.structures')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{t('fees.structures')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('fees.structureName')}</th>
                    <th scope="col">{t('fees.class')}</th>
                    <th scope="col">{t('fees.yearTotal')}</th>
                    <th scope="col">{t('fees.statusLabel')}</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.structures.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <Link href={`/fees/structure?id=${s.id}`}>{s.name}</Link>
                      </td>
                      <td>{s.groupName}</td>
                      <td>{amount(s.totalMinor, currency)}</td>
                      <td>{s.appliedAt ? t('fees.applied') : t('fees.draft')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {manage && heads.data && (
        <Card title={t('fees.heads')}>
          <p style={{ marginTop: 0 }}>
            {liveHeads.map((h) => h.name).join(', ') || t('fees.noHeads')}
          </p>
          <TextField
            label={t('fees.newHead')}
            value={headName}
            maxLength={80}
            onChange={(e) => setHeadName(e.target.value)}
          />
          <Button
            variant="secondary"
            disabled={busy || !headName.trim()}
            onClick={() => void addHead()}
          >
            {t('fees.addHead')}
          </Button>
        </Card>
      )}

      {manage && structure && heads.data && (
        <Card title={t('fees.newStructure')}>
          {!liveHeads.length && <Alert tone="warning">{t('fees.needHeads')}</Alert>}
          <SelectField
            label={t('fees.class')}
            value={form.groupId}
            onChange={(e) => setForm({ ...form, groupId: e.target.value })}
            options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
          />
          <TextField
            label={t('fees.structureName')}
            value={form.name}
            maxLength={120}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          {instalments.map((ins, k) => (
            <fieldset
              key={k}
              style={{ border: '1px solid var(--eds-color-border)', padding: 12, marginBottom: 16 }}
            >
              <legend style={{ fontWeight: 600 }}>{t('fees.instalmentN', { n: k + 1 })}</legend>
              <TextField
                label={t('fees.instalmentName')}
                value={ins.name}
                maxLength={80}
                onChange={(e) => setInstalment(k, { name: e.target.value })}
              />
              <TextField
                label={t('fees.dueOn')}
                type="date"
                value={ins.dueOn}
                onChange={(e) => setInstalment(k, { dueOn: e.target.value })}
              />
              {liveHeads.map((h) => (
                <TextField
                  key={h.id}
                  label={t('fees.amountFor', { head: h.name })}
                  inputMode="decimal"
                  value={ins.amounts[h.id] ?? ''}
                  onChange={(e) =>
                    setInstalment(k, { amounts: { ...ins.amounts, [h.id]: e.target.value } })
                  }
                />
              ))}
              {instalments.length > 1 && (
                <Button
                  variant="secondary"
                  onClick={() => setInstalments(instalments.filter((_, i) => i !== k))}
                >
                  {t('fees.removeInstalment', { n: k + 1 })}
                </Button>
              )}
            </fieldset>
          ))}
          <p>
            <Button
              variant="secondary"
              onClick={() => setInstalments([...instalments, emptyInstalment()])}
            >
              {t('fees.addInstalment')}
            </Button>
          </p>
          <SelectField
            label={t('fees.fineKind')}
            value={form.fineKind}
            onChange={(e) => setForm({ ...form, fineKind: e.target.value })}
            options={[
              { value: '', label: t('fees.fineNone') },
              { value: 'flat', label: t('fees.fineFlat') },
              { value: 'per_day', label: t('fees.finePerDay') },
            ]}
          />
          {form.fineKind && (
            <>
              <TextField
                label={t('fees.fineAmount')}
                inputMode="decimal"
                value={form.fineAmount}
                onChange={(e) => setForm({ ...form, fineAmount: e.target.value })}
              />
              <TextField
                label={t('fees.graceDays')}
                type="number"
                min={0}
                max={365}
                value={form.graceDays}
                onChange={(e) => setForm({ ...form, graceDays: e.target.value })}
              />
              <TextField
                label={t('fees.fineCap')}
                inputMode="decimal"
                value={form.fineCap}
                onChange={(e) => setForm({ ...form, fineCap: e.target.value })}
              />
            </>
          )}
          <Button
            disabled={
              busy ||
              !form.groupId ||
              !form.name.trim() ||
              instalments.some((i) => !i.name.trim() || !i.dueOn) ||
              (!!form.fineKind && toMinor(form.fineAmount) === null)
            }
            onClick={submit}
          >
            {t('fees.createStructure')}
          </Button>
        </Card>
      )}
    </PageShell>
  );
}
