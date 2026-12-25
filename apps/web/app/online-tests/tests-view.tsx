'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import {
  dateTime,
  num,
  type Assessment,
  type OnlineTest,
  type Question,
  type ShowScore,
} from '../../lib/assessment';
import { groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

const blank = {
  groupId: '',
  subjectId: '',
  title: '',
  instructions: '',
  opensAt: '',
  closesAt: '',
  durationMinutes: '30',
  shuffle: true,
  negativeMarking: '0',
  showScore: 'after_submit' as ShowScore,
  componentId: '',
};

/** Online tests for staff: draft from the question bank, publish, follow attempts (ADR 0009 §7). */
export function TestsView() {
  use(browser('Online tests belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('online_tests.manage');
  const { structure } = useStructure(tenant, allowed);
  const list = useResource<{ tests: OnlineTest[] }>(tenant, allowed ? '/v1/online-tests' : null);
  const [form, setForm] = useState(blank);
  const [picked, setPicked] = useState<string[]>([]);
  const ready = allowed && !!form.groupId && !!form.subjectId;
  const bank = useResource<{ questions: Question[] }>(
    tenant,
    ready ? `/v1/questions?subjectId=${form.subjectId}&groupId=${form.groupId}` : null,
  );
  const papers = useResource<{ assessments: Assessment[] }>(
    tenant,
    ready && can('assessments.view') ? `/v1/assessments?groupId=${form.groupId}` : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const subjects = (structure?.subjects ?? []).map((s) => ({ value: s.id, label: s.name }));
  const components = (papers.data?.assessments ?? []).flatMap((a) =>
    a.components
      .filter((c) => c.subjectId === form.subjectId)
      .map((c) => ({ value: c.id, label: `${a.name} · ${c.name} (${num(c.maxMarks)})` })),
  );
  const questions = ready ? (bank.data?.questions ?? []) : [];
  const total = questions.filter((q) => picked.includes(q.id)).reduce((s, q) => s + q.marks, 0);
  const create = () =>
    run(
      () =>
        regionApi(tenant, '/v1/online-tests', {
          method: 'POST',
          body: {
            groupId: form.groupId,
            subjectId: form.subjectId,
            title: form.title,
            instructions: form.instructions || null,
            opensAt: new Date(form.opensAt).toISOString(),
            closesAt: new Date(form.closesAt).toISOString(),
            durationMinutes: Number(form.durationMinutes),
            shuffle: form.shuffle,
            negativeMarking: Number(form.negativeMarking),
            showScore: form.showScore,
            componentId: form.componentId || null,
            questions: picked.map((questionId) => ({ questionId })),
          },
        }),
      t('tests.created'),
      () => {
        setForm({ ...blank, groupId: form.groupId, subjectId: form.subjectId });
        setPicked([]);
        return list.reload();
      },
    );
  const choose = (patch: Partial<typeof blank>) => {
    setForm({ ...form, ...patch, componentId: '' });
    setPicked([]);
  };

  return (
    <PageShell title={t('tests.title')}>
      <p style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <Link href="/home">{t('app.name')}</Link>
        {allowed && <Link href="/online-tests/questions">{t('bank.title')}</Link>}
      </p>
      <h1 style={{ fontSize: 26 }}>{t('tests.title')}</h1>
      <p>{t('tests.intro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {allowed && structure && (
        <Card title={t('tests.new')}>
          <SelectField
            label={t('assessment.group')}
            value={form.groupId}
            onChange={(e) => choose({ groupId: e.target.value })}
            options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
          />
          <SelectField
            label={t('assessment.subject')}
            value={form.subjectId}
            onChange={(e) => choose({ subjectId: e.target.value })}
            options={[{ value: '', label: t('common.choose') }, ...subjects]}
          />
          <TextField
            label={t('tests.name')}
            value={form.title}
            maxLength={120}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
          <label style={{ display: 'block', marginBottom: 12 }}>
            <span style={{ display: 'block', fontWeight: 600 }}>{t('tests.instructions')}</span>
            <textarea
              value={form.instructions}
              maxLength={2000}
              rows={2}
              onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              style={{ font: 'inherit', width: '100%' }}
            />
          </label>
          <TextField
            label={t('tests.opensAt')}
            type="datetime-local"
            value={form.opensAt}
            onChange={(e) => setForm({ ...form, opensAt: e.target.value })}
          />
          <TextField
            label={t('tests.closesAt')}
            type="datetime-local"
            value={form.closesAt}
            onChange={(e) => setForm({ ...form, closesAt: e.target.value })}
          />
          <TextField
            label={t('tests.duration')}
            hint={t('tests.durationHint')}
            type="number"
            min={1}
            max={600}
            value={form.durationMinutes}
            onChange={(e) => setForm({ ...form, durationMinutes: e.target.value })}
          />
          <TextField
            label={t('tests.negative')}
            hint={t('tests.negativeHint')}
            type="number"
            min={0}
            max={1}
            step={0.25}
            value={form.negativeMarking}
            onChange={(e) => setForm({ ...form, negativeMarking: e.target.value })}
          />
          <SelectField
            label={t('tests.showScore')}
            value={form.showScore}
            onChange={(e) => setForm({ ...form, showScore: e.target.value as ShowScore })}
            options={(['after_submit', 'after_close', 'never'] as const).map((v) => ({
              value: v,
              label: t(`tests.show.${v}`),
            }))}
          />
          <label style={{ display: 'block', marginBottom: 12 }}>
            <input
              type="checkbox"
              checked={form.shuffle}
              onChange={(e) => setForm({ ...form, shuffle: e.target.checked })}
            />{' '}
            {t('tests.shuffle')}
          </label>
          {components.length > 0 && (
            <SelectField
              label={t('tests.component')}
              hint={t('tests.componentHint')}
              value={form.componentId}
              onChange={(e) => setForm({ ...form, componentId: e.target.value })}
              options={[{ value: '', label: t('tests.noComponent') }, ...components]}
            />
          )}
          {ready && (
            <fieldset style={{ marginBottom: 12 }}>
              <legend>{t('tests.questions', { n: picked.length, marks: num(total) })}</legend>
              {bank.error && <Alert tone="error">{bank.error}</Alert>}
              {bank.data && !questions.length && (
                <p>
                  {t('tests.noQuestions')}{' '}
                  <Link href="/online-tests/questions">{t('bank.title')}</Link>
                </p>
              )}
              {questions.map((q) => (
                <label key={q.id} style={{ display: 'block', marginBottom: 6 }}>
                  <input
                    type="checkbox"
                    checked={picked.includes(q.id)}
                    onChange={(e) =>
                      setPicked(
                        e.target.checked ? [...picked, q.id] : picked.filter((x) => x !== q.id),
                      )
                    }
                  />{' '}
                  {q.text} <small>({t('bank.marksIs', { n: num(q.marks) })})</small>
                </label>
              ))}
            </fieldset>
          )}
          <Button
            disabled={busy || !ready || !form.title.trim() || !form.opensAt || !form.closesAt}
            onClick={() => void create()}
          >
            {t('tests.create')}
          </Button>
        </Card>
      )}

      {list.data && (
        <Card title={t('tests.list')}>
          {!list.data.tests.length ? (
            <p>{t('tests.none')}</p>
          ) : (
            <table className="eds-table">
              <caption className="eds-sr-only">{t('tests.list')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('tests.name')}</th>
                  <th scope="col">{t('assessment.group')}</th>
                  <th scope="col">{t('tests.window')}</th>
                  <th scope="col">{t('tests.statusLabel')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.tests.map((x) => (
                  <tr key={x.id}>
                    <th scope="row" style={{ textAlign: 'left' }}>
                      {x.title}
                      <br />
                      <small>{x.subjectName}</small>
                    </th>
                    <td>{x.groupName}</td>
                    <td>
                      {dateTime(x.opensAt)} – {dateTime(x.closesAt)}
                      <br />
                      <small>{t('tests.minutes', { n: x.durationMinutes })}</small>
                    </td>
                    <td>
                      {t(`tests.status.${x.status}`)}
                      {x.status === 'published' && (
                        <>
                          <br />
                          <small>{t('tests.attemptsCount', { n: x.attempts ?? 0 })}</small>
                        </>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {x.status === 'draft' && (
                          <Button
                            disabled={busy}
                            onClick={() =>
                              void run(
                                () =>
                                  regionApi(tenant, `/v1/online-tests/${x.id}/publish`, {
                                    method: 'POST',
                                  }),
                                t('tests.published'),
                                list.reload,
                              )
                            }
                          >
                            {t('tests.publish')}
                            <span className="eds-sr-only"> {x.title}</span>
                          </Button>
                        )}
                        {x.status === 'published' && (
                          <Link href={`/online-tests/attempts?id=${x.id}`}>
                            {t('tests.attempts')}
                            <span className="eds-sr-only"> {x.title}</span>
                          </Link>
                        )}
                        {!x.attempts && (
                          <Button
                            variant="danger"
                            disabled={busy}
                            onClick={() =>
                              void run(
                                () =>
                                  regionApi(tenant, `/v1/online-tests/${x.id}`, {
                                    method: 'DELETE',
                                  }),
                                t('tests.deleted'),
                                list.reload,
                              )
                            }
                          >
                            {t('common.remove')}
                            <span className="eds-sr-only"> {x.title}</span>
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}
    </PageShell>
  );
}
