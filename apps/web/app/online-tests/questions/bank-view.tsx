'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { num, type Question } from '../../../lib/assessment';
import { groupOptions, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const blank = {
  groupId: '',
  subjectId: '',
  text: '',
  options: ['', '', '', ''],
  correct: [] as number[],
  marks: '1',
  difficulty: '',
};

/** Multiple-choice question bank for online tests (ADR 0009 §7). */
export function BankView() {
  use(browser('Questions belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('online_tests.manage');
  const { structure } = useStructure(tenant, allowed);
  const [subjectId, setSubjectId] = useState('');
  const list = useResource<{ questions: Question[] }>(
    tenant,
    allowed ? `/v1/questions${subjectId ? `?subjectId=${subjectId}` : ''}` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [form, setForm] = useState(blank);
  if (!tenant) return null;

  const subjects = (structure?.subjects ?? []).map((s) => ({ value: s.id, label: s.name }));
  const toggle = (i: number) =>
    setForm({
      ...form,
      correct: form.correct.includes(i)
        ? form.correct.filter((c) => c !== i)
        : [...form.correct, i],
    });
  const save = () => {
    // Blank option rows are dropped; correct answers are renumbered to match.
    const kept = form.options.map((o, i) => ({ o: o.trim(), i })).filter((x) => x.o);
    return run(
      () =>
        regionApi(tenant, '/v1/questions', {
          method: 'POST',
          body: {
            groupId: form.groupId,
            subjectId: form.subjectId,
            text: form.text,
            options: kept.map((x) => x.o),
            correct: kept
              .map((x, n) => (form.correct.includes(x.i) ? n : -1))
              .filter((n) => n >= 0),
            marks: Number(form.marks),
            difficulty: form.difficulty || null,
          },
        }),
      t('bank.saved'),
      () => {
        setForm({ ...blank, groupId: form.groupId, subjectId: form.subjectId });
        return list.reload();
      },
    );
  };

  return (
    <PageShell title={t('bank.title')}>
      <p>
        <Link href="/online-tests">{t('tests.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('bank.title')}</h1>
      <p>{t('bank.intro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {allowed && structure && (
        <Card title={t('bank.new')}>
          <SelectField
            label={t('assessment.group')}
            value={form.groupId}
            onChange={(e) => setForm({ ...form, groupId: e.target.value })}
            options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
          />
          <SelectField
            label={t('assessment.subject')}
            value={form.subjectId}
            onChange={(e) => setForm({ ...form, subjectId: e.target.value })}
            options={[{ value: '', label: t('common.choose') }, ...subjects]}
          />
          <label style={{ display: 'block', marginBottom: 12 }}>
            <span style={{ display: 'block', fontWeight: 600 }}>{t('bank.text')}</span>
            <textarea
              value={form.text}
              maxLength={2000}
              rows={3}
              onChange={(e) => setForm({ ...form, text: e.target.value })}
              style={{ font: 'inherit', width: '100%' }}
            />
          </label>
          <fieldset style={{ marginBottom: 12 }}>
            <legend>{t('bank.options')}</legend>
            <p>{t('bank.optionsHint')}</p>
            {form.options.map((o, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'end' }}>
                <TextField
                  label={t('bank.option', { letter: LETTERS[i]! })}
                  value={o}
                  maxLength={500}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      options: form.options.map((x, j) => (j === i ? e.target.value : x)),
                    })
                  }
                />
                <label style={{ marginBottom: 16 }}>
                  <input
                    type="checkbox"
                    checked={form.correct.includes(i)}
                    onChange={() => toggle(i)}
                  />{' '}
                  {t('bank.correct')}
                  <span className="eds-sr-only"> {LETTERS[i]}</span>
                </label>
              </div>
            ))}
            {form.options.length < 8 && (
              <Button
                variant="secondary"
                onClick={() => setForm({ ...form, options: [...form.options, ''] })}
              >
                {t('bank.addOption')}
              </Button>
            )}
          </fieldset>
          <TextField
            label={t('bank.marks')}
            type="number"
            min={0.25}
            step={0.25}
            value={form.marks}
            onChange={(e) => setForm({ ...form, marks: e.target.value })}
          />
          <SelectField
            label={t('bank.difficulty')}
            value={form.difficulty}
            onChange={(e) => setForm({ ...form, difficulty: e.target.value })}
            options={[
              { value: '', label: t('bank.difficultyNone') },
              { value: 'easy', label: t('bank.easy') },
              { value: 'medium', label: t('bank.medium') },
              { value: 'hard', label: t('bank.hard') },
            ]}
          />
          <Button
            disabled={
              busy || !form.groupId || !form.subjectId || !form.text.trim() || !form.correct.length
            }
            onClick={() => void save()}
          >
            {t('bank.add')}
          </Button>
        </Card>
      )}

      {allowed && (
        <Card title={t('bank.list')}>
          <SelectField
            label={t('bank.filterSubject')}
            value={subjectId}
            onChange={(e) => setSubjectId(e.target.value)}
            options={[{ value: '', label: t('bank.allSubjects') }, ...subjects]}
          />
          {list.data && !list.data.questions.length && <p>{t('bank.none')}</p>}
          <ol>
            {list.data?.questions.map((q) => (
              <li key={q.id} style={{ marginBottom: 16 }}>
                <p style={{ marginBottom: 4 }}>
                  {q.text}{' '}
                  <small>
                    ({q.subjectName} · {q.groupName} · {t('bank.marksIs', { n: num(q.marks) })})
                  </small>
                </p>
                <ul>
                  {q.options.map((o) => (
                    <li key={o.id}>
                      {o.text}
                      {q.correct.includes(o.id) && <strong> — {t('bank.correct')}</strong>}
                    </li>
                  ))}
                </ul>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => regionApi(tenant, `/v1/questions/${q.id}`, { method: 'DELETE' }),
                      t('bank.removed'),
                      list.reload,
                    )
                  }
                >
                  {t('common.remove')}
                  <span className="eds-sr-only"> {q.text}</span>
                </Button>
              </li>
            ))}
          </ol>
        </Card>
      )}
    </PageShell>
  );
}
