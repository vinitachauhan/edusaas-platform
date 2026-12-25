'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { PersonPicker, type PersonHit } from '../../components/person-picker';
import { toMinor } from '../../lib/fees';
import { money } from '../../lib/money';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface Loan {
  id: string;
  title: string | null;
  accessionNo: string | null;
  borrower: string | null;
  staffId: string | null;
  dueOn: string;
  overdue: boolean;
  returnedAt: string | null;
  outcome: 'returned' | 'lost' | null;
  fineMinor: number;
  fineStatus: string;
}

interface Title {
  id: string;
  title: string;
  authors: string | null;
  isbn: string | null;
  subject: string | null;
  copies: number;
  available: number;
}

interface Settings {
  loanDays: number;
  maxLoans: number;
  finePerDayMinor: number;
  fineCapMinor: number | null;
}

const fineLabel = (s: string) => t(`lb.fs.${s}` as 'lb.fs.pending');

/** The book library (ADR 0014 section 5): issue and return, fines, catalogue; a family's own loans. */
export function BooksView() {
  use(browser('The library belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('library');
  const manage = on && can('library.manage');
  const view = on && can('library.view');
  const staffToo = manage && can('staff.view');
  const { structure } = useStructure(tenant, manage);
  const [filter, setFilter] = useState('open');
  const loans = useResource<{ today: string; loans: Loan[] }>(
    tenant,
    manage ? `/v1/library/loans?status=${filter}` : null,
  );
  const mine = useResource<{ today: string; loans: Loan[] }>(
    tenant,
    view && !manage ? '/v1/library/mine' : null,
  );
  const settings = useResource<Settings>(tenant, manage ? '/v1/library/settings' : null);
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const titles = useResource<{ titles: Title[] }>(
    tenant,
    view ? `/v1/library/titles${search ? `?q=${encodeURIComponent(search)}` : ''}` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [issue, setIssue] = useState<{ accessionNo: string; who: PersonHit | null }>({
    accessionNo: '',
    who: null,
  });
  const [waive, setWaive] = useState<Record<string, string>>({});
  const [nt, setNt] = useState({
    branchId: '',
    title: '',
    authors: '',
    isbn: '',
    subject: '',
    accessions: '',
    replacement: '',
  });
  const [done, setDone] = useState<string | null>(null);
  const [sfDraft, setSf] = useState<null | {
    loanDays: string;
    maxLoans: string;
    fine: string;
    cap: string;
  }>(null);

  if (!tenant) return null;
  const currency = info?.tenant.currency ?? 'INR';
  const branches = branchOptions(structure);
  const st = settings.data;
  const sf =
    sfDraft ??
    (st
      ? {
          loanDays: String(st.loanDays),
          maxLoans: String(st.maxLoans),
          fine: st.finePerDayMinor ? String(st.finePerDayMinor / 100) : '',
          cap: st.fineCapMinor === null ? '' : String(st.fineCapMinor / 100),
        }
      : null);

  const doIssue = (e: FormEvent) => {
    e.preventDefault();
    if (!issue.who) return;
    void run(
      () =>
        regionApi<{ loan: Loan }>(tenant, '/v1/library/loans', {
          method: 'POST',
          body: {
            accessionNo: issue.accessionNo,
            studentId: issue.who!.kind === 'student' ? issue.who!.id : null,
            staffId: issue.who!.kind === 'staff' ? issue.who!.id : null,
          },
        }),
      undefined,
      async (r) => {
        setIssue({ accessionNo: '', who: null });
        await Promise.all([loans.reload(), titles.reload()]);
        return r;
      },
    ).then(
      (r) =>
        r && setDone(t('lb.issued', { title: r.loan.title ?? '', due: dateText(r.loan.dueOn) })),
    );
  };

  const giveBack = (l: Loan, lost = false) =>
    void run(
      () =>
        regionApi<{ loan: Loan; daysLate: number }>(tenant, `/v1/library/loans/${l.id}/return`, {
          method: 'POST',
          body: { lost, waiveReason: waive[l.id] || null },
        }),
      undefined,
      async () => {
        await Promise.all([loans.reload(), titles.reload()]);
      },
    ).then(
      (r) =>
        r &&
        setDone(
          r.loan.fineMinor > 0
            ? t('lb.returnedFine', {
                fine: money(r.loan.fineMinor, currency),
                status: fineLabel(r.loan.fineStatus),
              })
            : lost
              ? t('lb.markedLost')
              : t('lb.returned'),
        ),
    );

  const fine = (l: Loan, action: 'waive' | 'settled') =>
    void run(
      () =>
        regionApi(tenant, `/v1/library/loans/${l.id}/fine`, {
          method: 'POST',
          body: action === 'waive' ? { action, reason: waive[l.id] ?? '' } : { action },
        }),
      t('common.saved'),
      () => loans.reload(),
    );

  const addTitle = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/library/titles', {
          method: 'POST',
          body: {
            branchId: nt.branchId || branches[0]?.value,
            title: nt.title,
            authors: nt.authors || null,
            isbn: nt.isbn || null,
            subject: nt.subject || null,
            replacementMinor: nt.replacement ? toMinor(nt.replacement) : null,
            copies: nt.accessions
              .split(/[\s,]+/)
              .filter(Boolean)
              .map((accessionNo) => ({ accessionNo })),
          },
        }),
      t('lb.titleAdded'),
      async () => {
        setNt({
          ...nt,
          title: '',
          authors: '',
          isbn: '',
          subject: '',
          accessions: '',
          replacement: '',
        });
        await titles.reload();
      },
    );
  };

  const saveSettings = (e: FormEvent) => {
    e.preventDefault();
    if (!sf) return;
    void run(
      () =>
        regionApi(tenant, '/v1/library/settings', {
          method: 'PUT',
          body: {
            loanDays: Number(sf.loanDays),
            maxLoans: Number(sf.maxLoans),
            finePerDayMinor: sf.fine ? (toMinor(sf.fine) ?? 0) : 0,
            fineCapMinor: sf.cap ? toMinor(sf.cap) : null,
          },
        }),
      t('common.saved'),
      async () => {
        setSf(null);
        await settings.reload();
      },
    );
  };

  const loanTable = (rows: Loan[], label: string, actions: boolean) => (
    <TableRegion label={label}>
      <thead>
        <tr>
          <th scope="col">{t('lb.book')}</th>
          {actions && <th scope="col">{t('lb.borrower')}</th>}
          <th scope="col">{t('lb.due')}</th>
          <th scope="col">{t('lb.fine')}</th>
          {actions && <th scope="col">{t('common.actions')}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((l) => (
          <tr key={l.id}>
            <td>
              {l.title}
              {l.accessionNo && ` · ${l.accessionNo}`}
            </td>
            {actions && <td>{l.borrower}</td>}
            <td>
              {dateText(l.dueOn)}
              {l.overdue && ` · ${t('lb.overdue')}`}
              {l.returnedAt && ` · ${l.outcome === 'lost' ? t('lb.lost') : t('lb.back')}`}
            </td>
            <td>
              {l.fineMinor > 0
                ? `${money(l.fineMinor, currency)} · ${fineLabel(l.fineStatus)}`
                : '–'}
            </td>
            {actions && (
              <td>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  {(!l.returnedAt || l.fineStatus === 'pending') && (
                    <TextField
                      label={t('lb.waiveReason')}
                      value={waive[l.id] ?? ''}
                      onChange={(e) => setWaive({ ...waive, [l.id]: e.target.value })}
                      style={{ minWidth: 0, width: 160 }}
                    />
                  )}
                  {!l.returnedAt && (
                    <>
                      <Button disabled={busy} onClick={() => giveBack(l)}>
                        {t('lb.returnBook', { title: l.title ?? '' })}
                      </Button>
                      <Button variant="danger" disabled={busy} onClick={() => giveBack(l, true)}>
                        {t('lb.markLost', { title: l.title ?? '' })}
                      </Button>
                    </>
                  )}
                  {l.returnedAt && l.fineStatus === 'pending' && (
                    <>
                      <Button
                        variant="secondary"
                        disabled={busy || !waive[l.id]}
                        onClick={() => fine(l, 'waive')}
                      >
                        {t('lb.waive')}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => fine(l, 'settled')}
                      >
                        {t('lb.settled')}
                      </Button>
                    </>
                  )}
                </div>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </TableRegion>
  );

  return (
    <PageShell title={t('lb.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('lb.title')}</h1>
      {(tenantError || loans.error || mine.error) && (
        <Alert tone="error">{tenantError ?? loans.error ?? mine.error}</Alert>
      )}
      {info && !view && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {done && <Alert tone="success">{done}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {mine.data && (
        <Card title={t('lb.myLoans')}>
          {mine.data.loans.length === 0 ? (
            <p>{t('lb.noLoans')}</p>
          ) : (
            loanTable(mine.data.loans, t('lb.myLoans'), false)
          )}
        </Card>
      )}

      {manage && (
        <Card title={t('lb.issue')}>
          <form onSubmit={doIssue}>
            <TextField
              label={t('lb.accession')}
              hint={t('lb.accessionHint')}
              required
              value={issue.accessionNo}
              onChange={(e) => setIssue({ ...issue, accessionNo: e.target.value })}
            />
            {issue.who ? (
              <p>
                {issue.who.name}{' '}
                <Button variant="secondary" onClick={() => setIssue({ ...issue, who: null })}>
                  {t('picker.change')}
                </Button>
              </p>
            ) : (
              <PersonPicker
                tenant={tenant}
                kinds={staffToo ? ['student', 'staff'] : ['student']}
                label={t('lb.findBorrower')}
                onPick={(p) => setIssue({ ...issue, who: p })}
              />
            )}
            <Button type="submit" disabled={busy || !issue.who}>
              {t('lb.issueButton')}
            </Button>
          </form>
        </Card>
      )}

      {manage && loans.data && (
        <Card title={t('lb.loans')}>
          <SelectField
            label={t('lb.show')}
            options={['open', 'overdue', 'fines', 'all'].map((s) => ({
              value: s,
              label: t(`lb.filter.${s}` as 'lb.filter.open'),
            }))}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {loans.data.loans.length === 0 ? (
            <p>{t('lb.noLoans')}</p>
          ) : (
            loanTable(loans.data.loans, t('lb.loans'), true)
          )}
        </Card>
      )}

      {view && (
        <Card title={t('lb.catalogue')}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(q.trim());
            }}
            style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
          >
            <TextField
              label={t('lb.searchCatalogue')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ minWidth: 0, flex: '1 1 200px' }}
            />
            <Button type="submit" variant="secondary" style={{ marginBottom: 16 }}>
              {t('common.search')}
            </Button>
          </form>
          {titles.data && titles.data.titles.length === 0 && <p>{t('lb.noTitles')}</p>}
          {titles.data && titles.data.titles.length > 0 && (
            <TableRegion label={t('lb.catalogue')}>
              <thead>
                <tr>
                  <th scope="col">{t('lb.titleCol')}</th>
                  <th scope="col">{t('lb.authors')}</th>
                  <th scope="col">{t('lb.available')}</th>
                </tr>
              </thead>
              <tbody>
                {titles.data.titles.map((x) => (
                  <tr key={x.id}>
                    <td>
                      {x.title}
                      {x.subject && ` · ${x.subject}`}
                    </td>
                    <td>{x.authors ?? '–'}</td>
                    <td>{t('lb.availableOf', { available: x.available, copies: x.copies })}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && (
        <Card title={t('lb.addTitle')}>
          <form onSubmit={addTitle}>
            {branches.length > 1 && (
              <SelectField
                label={t('tr.branch')}
                options={branches}
                value={nt.branchId || branches[0]?.value}
                onChange={(e) => setNt({ ...nt, branchId: e.target.value })}
              />
            )}
            <TextField
              label={t('lb.titleCol')}
              required
              value={nt.title}
              onChange={(e) => setNt({ ...nt, title: e.target.value })}
            />
            <TextField
              label={t('lb.authors')}
              hint={t('common.optional')}
              value={nt.authors}
              onChange={(e) => setNt({ ...nt, authors: e.target.value })}
            />
            <TextField
              label={t('lb.isbn')}
              hint={t('common.optional')}
              value={nt.isbn}
              onChange={(e) => setNt({ ...nt, isbn: e.target.value })}
            />
            <TextField
              label={t('lb.subject')}
              hint={t('common.optional')}
              value={nt.subject}
              onChange={(e) => setNt({ ...nt, subject: e.target.value })}
            />
            <TextField
              label={t('lb.replacement')}
              hint={t('lb.replacementHint')}
              inputMode="decimal"
              value={nt.replacement}
              onChange={(e) => setNt({ ...nt, replacement: e.target.value })}
            />
            <TextField
              label={t('lb.accessions')}
              hint={t('lb.accessionsHint')}
              value={nt.accessions}
              onChange={(e) => setNt({ ...nt, accessions: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('lb.addTitle')}
            </Button>
          </form>
        </Card>
      )}

      {manage && sf && (
        <Card title={t('lb.settings')}>
          <form onSubmit={saveSettings}>
            <TextField
              label={t('lb.loanDays')}
              type="number"
              min={1}
              max={365}
              required
              value={sf.loanDays}
              onChange={(e) => setSf({ ...sf, loanDays: e.target.value })}
            />
            <TextField
              label={t('lb.maxLoans')}
              type="number"
              min={1}
              max={50}
              required
              value={sf.maxLoans}
              onChange={(e) => setSf({ ...sf, maxLoans: e.target.value })}
            />
            <TextField
              label={t('lb.finePerDay')}
              inputMode="decimal"
              hint={t('lb.fineHint')}
              value={sf.fine}
              onChange={(e) => setSf({ ...sf, fine: e.target.value })}
            />
            <TextField
              label={t('lb.fineCap')}
              inputMode="decimal"
              hint={t('common.optional')}
              value={sf.cap}
              onChange={(e) => setSf({ ...sf, cap: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
