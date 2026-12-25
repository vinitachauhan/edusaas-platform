'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useCallback, useEffect, useRef, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { ApiError } from '@edusaas/web-client';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { dateTime, num, type QuestionOption } from '../../../lib/assessment';
import { describeError } from '../../../lib/errors';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Paper {
  test: {
    id: string;
    title: string;
    instructions: string | null;
    subjectName: string;
    groupName: string;
    closesAt: string;
    negativeMarking: number;
  };
  attempt: {
    startedAt: string;
    deadlineAt: string;
    submittedAt: string | null;
    state: 'in_progress' | 'submitted';
    score: number | null;
    maxScore: number | null;
    scoreHiddenUntilClose: boolean;
    summary: { correct: number; wrong: number; blank: number } | null;
  };
  questions: {
    id: string;
    number: number;
    text: string;
    options: QuestionOption[];
    multiple: boolean;
    marks: number;
    answer: string[];
    correct?: string[];
  }[];
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600) > 0 ? `${Math.floor(s / 3600)}:` : ''}${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};

/** Taking one online test: autosaved answers, a countdown and submission (ADR 0009 §7). */
export function TakeView() {
  use(browser('Online tests belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('online_tests.take') && !!id;
  const [paper, setPaper] = useState<Paper | null>(null);
  const [notStarted, setNotStarted] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const submitting = useRef(false);

  const show = useCallback((p: Paper) => {
    setPaper(p);
    setNotStarted(false);
    setAnswers(Object.fromEntries(p.questions.map((q) => [q.id, q.answer])));
  }, []);

  const load = useCallback(() => {
    if (!tenant || !allowed) return;
    regionApi<Paper>(tenant, `/v1/online-tests/${id}/attempt`)
      .then(show)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setNotStarted(true);
        else setError(describeError(e));
      });
  }, [tenant, allowed, id, show]);

  useEffect(() => {
    load();
  }, [load]);

  const inProgress = paper?.attempt.state === 'in_progress';

  const submit = useCallback(async () => {
    if (!tenant || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      show(
        await regionApi<Paper>(tenant, `/v1/online-tests/${id}/submit`, {
          method: 'POST',
          body: { answers },
        }),
      );
      setSaved(t('tests.submitted'));
      setError(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }, [tenant, id, answers, show]);

  // The countdown; when time is up the answers saved so far are submitted.
  useEffect(() => {
    if (!inProgress || !paper) return;
    const deadline = new Date(paper.attempt.deadlineAt).getTime();
    const timer = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= deadline) {
        clearInterval(timer);
        void submit();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [inProgress, paper, submit]);

  if (!tenant) return null;

  const start = async () => {
    setBusy(true);
    try {
      show(await regionApi<Paper>(tenant, `/v1/online-tests/${id}/start`, { method: 'POST' }));
      setNow(Date.now());
      setError(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const answer = async (qid: string, opts: string[]) => {
    setAnswers((a) => ({ ...a, [qid]: opts }));
    try {
      await regionApi(tenant, `/v1/online-tests/${id}/answers`, {
        method: 'PUT',
        body: { answers: { [qid]: opts } },
      });
      setSaved(t('tests.answerSaved'));
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'test_closed') load();
      setError(describeError(e));
    }
  };

  const left = paper ? new Date(paper.attempt.deadlineAt).getTime() - now : 0;
  const answered = Object.values(answers).filter((a) => a.length).length;

  return (
    <PageShell title={paper?.test.title ?? t('tests.mine')}>
      <p>
        <Link href="/online-tests/mine">{t('tests.mine')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{paper ? paper.test.title : t('tests.mine')}</h1>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {saved && <Alert tone="success">{saved}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {notStarted && (
        <Card title={t('tests.ready')}>
          <p>{t('tests.readyHint')}</p>
          <Button disabled={busy} onClick={() => void start()}>
            {t('tests.start')}
          </Button>
        </Card>
      )}

      {paper && (
        <>
          <Card title={t('tests.summary')}>
            <p>
              {paper.test.subjectName} · {paper.test.groupName}
            </p>
            {paper.test.instructions && (
              <p style={{ whiteSpace: 'pre-wrap' }}>{paper.test.instructions}</p>
            )}
            {paper.test.negativeMarking > 0 && (
              <p>{t('tests.negativeIs', { n: num(paper.test.negativeMarking) })}</p>
            )}
            {inProgress ? (
              <p>
                {/* Read out on demand, not every second. */}
                <strong>{t('tests.timeLeft')}:</strong>{' '}
                <span aria-hidden="true">{clock(left)}</span>
                <span className="eds-sr-only">
                  {t('tests.dueAt', { at: dateTime(paper.attempt.deadlineAt) })}
                </span>{' '}
                · {t('tests.answered', { n: answered, total: paper.questions.length })}
              </p>
            ) : (
              <p>
                {t('tests.submittedOn', { at: dateTime(paper.attempt.submittedAt) })}
                {paper.attempt.score !== null &&
                  ` · ${t('tests.yourScore', { score: num(paper.attempt.score), max: num(paper.attempt.maxScore) })}`}
                {paper.attempt.scoreHiddenUntilClose && ` · ${t('tests.scoreAfterClose')}`}
                {paper.attempt.summary &&
                  ` · ${t('tests.summaryIs', { correct: paper.attempt.summary.correct, wrong: paper.attempt.summary.wrong, blank: paper.attempt.summary.blank })}`}
              </p>
            )}
          </Card>

          {paper.questions.map((q) => {
            const chosen = answers[q.id] ?? [];
            return (
              <Card key={q.id} title={t('tests.questionN', { n: q.number })}>
                <fieldset disabled={!inProgress} style={{ border: 0, padding: 0, margin: 0 }}>
                  <legend style={{ marginBottom: 8 }}>
                    {q.text}{' '}
                    <small>
                      ({t('bank.marksIs', { n: num(q.marks) })}
                      {q.multiple ? ` · ${t('tests.chooseAll')}` : ''})
                    </small>
                  </legend>
                  {q.options.map((o) => {
                    const right = q.correct?.includes(o.id);
                    return (
                      <label key={o.id} style={{ display: 'block', marginBottom: 6 }}>
                        <input
                          type={q.multiple ? 'checkbox' : 'radio'}
                          name={`q-${q.id}`}
                          checked={chosen.includes(o.id)}
                          onChange={(e) =>
                            void answer(
                              q.id,
                              q.multiple
                                ? e.target.checked
                                  ? [...chosen, o.id]
                                  : chosen.filter((x) => x !== o.id)
                                : [o.id],
                            )
                          }
                        />{' '}
                        {o.text}
                        {q.correct && right && <strong> — {t('tests.correctAnswer')}</strong>}
                      </label>
                    );
                  })}
                  {q.multiple || !inProgress || !chosen.length ? null : (
                    <Button variant="secondary" onClick={() => void answer(q.id, [])}>
                      {t('tests.clear')}
                      <span className="eds-sr-only"> {t('tests.questionN', { n: q.number })}</span>
                    </Button>
                  )}
                </fieldset>
              </Card>
            );
          })}

          {inProgress && (
            <Button
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    t('tests.confirmSubmit', { n: answered, total: paper.questions.length }),
                  )
                )
                  void submit();
              }}
            >
              {t('tests.submit')}
            </Button>
          )}
        </>
      )}
    </PageShell>
  );
}
