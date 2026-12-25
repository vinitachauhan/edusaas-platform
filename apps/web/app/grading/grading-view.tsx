'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { dateTime, type GradeBand, type GradingRules } from '../../lib/assessment';
import { useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Template {
  key: string;
  name: string;
  board: string;
  description: string;
  rules: GradingRules;
}

interface Scheme {
  id: string;
  name: string;
  templateKey: string | null;
  archived: boolean;
  latest: {
    id: string;
    version: number;
    rules: GradingRules;
    note: string | null;
    createdAt: string;
  };
  versions: { id: string; version: number; createdAt: string }[];
}

interface CardOptions {
  title: string;
  showAssessments: boolean;
  showRank: boolean;
  showPercentile: boolean;
  showAttendance: boolean;
  showRemarks: boolean;
  showGradeScale: boolean;
  footer: string;
  classSignatureLabel: string;
  principalSignatureLabel: string;
}

const SWITCHES = [
  'showAssessments',
  'showRank',
  'showPercentile',
  'showAttendance',
  'showRemarks',
  'showGradeScale',
] as const;

const inputStyle = { font: 'inherit', minHeight: 44, padding: '4px 8px', width: '100%' } as const;

/** Grading schemes with versions, report-card templates and the fee-dues hold (ADR 0009 §3, §5, §6). */
export function GradingView() {
  use(browser('Grading schemes belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('assessments.view');
  const manage = can('grading.manage');
  const templates = useResource<{ templates: Template[] }>(
    tenant,
    allowed ? '/v1/grading/templates' : null,
  );
  const schemes = useResource<{ schemes: Scheme[] }>(
    tenant,
    allowed ? '/v1/grading/schemes' : null,
  );
  const cards = useResource<{
    defaults: CardOptions;
    templates: { id: string; name: string; options: CardOptions }[];
  }>(tenant, allowed ? '/v1/report-card-templates' : null);
  const settings = useResource<{ holdForFeeDues: boolean }>(
    tenant,
    allowed ? '/v1/results/settings' : null,
  );
  const { notice, error, busy, run } = useAction();
  const [name, setName] = useState('');
  const [templateKey, setTemplateKey] = useState('cbse');
  const [editing, setEditing] = useState<{
    schemeId: string;
    rules: GradingRules;
    note: string;
  } | null>(null);
  const [cardName, setCardName] = useState('');
  const [cardEdits, setCardEdits] = useState<Record<string, CardOptions>>({});
  if (!tenant) return null;

  const create = () =>
    run(
      () =>
        regionApi(tenant, '/v1/grading/schemes', { method: 'POST', body: { name, templateKey } }),
      t('grading.created'),
      () => {
        setName('');
        return schemes.reload();
      },
    );
  const saveVersion = () =>
    editing &&
    run(
      () =>
        regionApi(tenant, `/v1/grading/schemes/${editing.schemeId}/versions`, {
          method: 'POST',
          body: { rules: editing.rules, note: editing.note || null },
        }),
      t('grading.versionSaved'),
      () => {
        setEditing(null);
        return schemes.reload();
      },
    );
  const setBand = (i: number, patch: Partial<GradeBand>) =>
    editing &&
    setEditing({
      ...editing,
      rules: {
        ...editing.rules,
        bands: editing.rules.bands.map((b, j) => (j === i ? { ...b, ...patch } : b)),
      },
    });
  const toNumber = (v: string) => (v.trim() === '' ? null : Number(v));

  return (
    <PageShell title={t('grading.title')}>
      <p>
        <Link href="/assessments">{t('assessment.title')}</Link> ·{' '}
        <Link href="/results">{t('results.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('grading.title')}</h1>
      <p>{t('grading.intro')}</p>
      {(tenantError || schemes.error) && <Alert tone="error">{tenantError ?? schemes.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {manage && templates.data && (
        <Card title={t('grading.new')}>
          <TextField
            label={t('grading.name')}
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
          <SelectField
            label={t('grading.template')}
            value={templateKey}
            onChange={(e) => setTemplateKey(e.target.value)}
            options={templates.data.templates.map((x) => ({ value: x.key, label: x.name }))}
            hint={templates.data.templates.find((x) => x.key === templateKey)?.description}
          />
          <p style={{ color: 'var(--eds-color-text-muted)' }}>{t('grading.templateNote')}</p>
          <Button disabled={busy || !name.trim()} onClick={() => void create()}>
            {t('grading.create')}
          </Button>
        </Card>
      )}

      {schemes.data && !schemes.data.schemes.length && <p>{t('grading.none')}</p>}
      {schemes.data?.schemes.map((s) => {
        const r = editing?.schemeId === s.id ? editing.rules : s.latest.rules;
        const isEditing = editing?.schemeId === s.id;
        return (
          <Card key={s.id} title={`${s.name} · ${t('grading.version', { n: s.latest.version })}`}>
            <p>
              {t(`grading.aggregate.${r.aggregate}`)}
              {r.passPercent !== null && ` · ${t('grading.passAt', { n: r.passPercent })}`}
              {s.latest.note && ` · ${s.latest.note}`}
            </p>
            <table className="eds-table">
              <caption className="eds-sr-only">{t('grading.bandsOf', { name: s.name })}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('grading.min')}</th>
                  <th scope="col">{t('grading.grade')}</th>
                  <th scope="col">{t('grading.points')}</th>
                  <th scope="col">{t('grading.label')}</th>
                </tr>
              </thead>
              <tbody>
                {r.bands.map((b, i) =>
                  isEditing ? (
                    <tr key={i}>
                      <td>
                        <input
                          type="number"
                          aria-label={t('grading.minFor', { n: i + 1 })}
                          value={b.min}
                          min={0}
                          max={100}
                          step="0.01"
                          style={inputStyle}
                          onChange={(e) => setBand(i, { min: Number(e.target.value) })}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={t('grading.gradeFor', { n: i + 1 })}
                          value={b.grade}
                          maxLength={20}
                          style={inputStyle}
                          onChange={(e) => setBand(i, { grade: e.target.value })}
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          aria-label={t('grading.pointsFor', { n: i + 1 })}
                          value={b.points ?? ''}
                          min={0}
                          step="0.1"
                          style={inputStyle}
                          onChange={(e) => setBand(i, { points: toNumber(e.target.value) })}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={t('grading.labelFor', { n: i + 1 })}
                          value={b.label ?? ''}
                          maxLength={60}
                          style={inputStyle}
                          onChange={(e) => setBand(i, { label: e.target.value || undefined })}
                        />
                      </td>
                    </tr>
                  ) : (
                    <tr key={i}>
                      <td>{b.min}</td>
                      <td>{b.grade}</td>
                      <td>{b.points ?? '—'}</td>
                      <td>{b.label ?? ''}</td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
            <p style={{ color: 'var(--eds-color-text-muted)' }}>
              {t('grading.versions')}{' '}
              {s.versions.map((v) => `v${v.version} (${dateTime(v.createdAt)})`).join(' · ')}
            </p>
            {manage && !isEditing && (
              <Button
                variant="secondary"
                onClick={() =>
                  setEditing({ schemeId: s.id, rules: structuredClone(s.latest.rules), note: '' })
                }
              >
                {t('grading.edit')}
                <span className="eds-sr-only"> {s.name}</span>
              </Button>
            )}
            {isEditing && (
              <div style={{ marginTop: 12 }}>
                <TextField
                  label={t('grading.passPercent')}
                  type="number"
                  min={0}
                  max={100}
                  value={editing.rules.passPercent ?? ''}
                  onChange={(e) =>
                    setEditing({
                      ...editing,
                      rules: { ...editing.rules, passPercent: toNumber(e.target.value) },
                    })
                  }
                />
                <TextField
                  label={t('grading.note')}
                  value={editing.note}
                  maxLength={200}
                  onChange={(e) => setEditing({ ...editing, note: e.target.value })}
                />
                <Alert tone="info">{t('grading.versionWarning')}</Alert>
                <div style={{ display: 'flex', gap: 12 }}>
                  <Button disabled={busy} onClick={() => void saveVersion()}>
                    {t('grading.saveVersion')}
                  </Button>
                  <Button variant="secondary" onClick={() => setEditing(null)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </div>
            )}
          </Card>
        );
      })}

      {settings.data && (
        <Card title={t('grading.settings')}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={settings.data.holdForFeeDues}
              disabled={!manage || busy}
              onChange={(e) =>
                void run(
                  () =>
                    regionApi(tenant, '/v1/results/settings', {
                      method: 'PATCH',
                      body: { holdForFeeDues: e.target.checked },
                    }),
                  t('grading.settingsSaved'),
                  settings.reload,
                )
              }
              style={{ width: 22, height: 22 }}
            />
            {t('grading.holdForFeeDues')}
          </label>
          <p style={{ color: 'var(--eds-color-text-muted)' }}>{t('grading.holdHint')}</p>
        </Card>
      )}

      {cards.data && (
        <Card title={t('grading.cards')}>
          <p>{t('grading.cardsIntro')}</p>
          {cards.data.templates.map((c) => {
            const o = cardEdits[c.id] ?? c.options;
            return (
              <fieldset
                key={c.id}
                style={{
                  border: '1px solid var(--eds-color-border)',
                  marginBottom: 16,
                  padding: 12,
                }}
              >
                <legend style={{ fontWeight: 600 }}>{c.name}</legend>
                <TextField
                  label={t('grading.cardTitle')}
                  value={o.title}
                  maxLength={80}
                  disabled={!manage}
                  onChange={(e) =>
                    setCardEdits({ ...cardEdits, [c.id]: { ...o, title: e.target.value } })
                  }
                />
                {SWITCHES.map((k) => (
                  <label
                    key={k}
                    style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 32 }}
                  >
                    <input
                      type="checkbox"
                      checked={o[k]}
                      disabled={!manage}
                      onChange={(e) =>
                        setCardEdits({ ...cardEdits, [c.id]: { ...o, [k]: e.target.checked } })
                      }
                    />
                    {t(`grading.card.${k}`)}
                  </label>
                ))}
                <TextField
                  label={t('grading.cardFooter')}
                  value={o.footer}
                  maxLength={300}
                  disabled={!manage}
                  onChange={(e) =>
                    setCardEdits({ ...cardEdits, [c.id]: { ...o, footer: e.target.value } })
                  }
                />
                {manage && cardEdits[c.id] && (
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          regionApi(tenant, `/v1/report-card-templates/${c.id}`, {
                            method: 'PATCH',
                            body: { options: o },
                          }),
                        t('grading.cardSaved'),
                        () => {
                          const next = { ...cardEdits };
                          delete next[c.id];
                          setCardEdits(next);
                          return cards.reload();
                        },
                      )
                    }
                  >
                    {t('common.save')}
                    <span className="eds-sr-only"> {c.name}</span>
                  </Button>
                )}
              </fieldset>
            );
          })}
          {manage && (
            <div style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}>
              <TextField
                label={t('grading.cardName')}
                value={cardName}
                maxLength={80}
                onChange={(e) => setCardName(e.target.value)}
              />
              <Button
                disabled={busy || !cardName.trim()}
                onClick={() =>
                  void run(
                    () =>
                      regionApi(tenant, '/v1/report-card-templates', {
                        method: 'POST',
                        body: { name: cardName },
                      }),
                    t('grading.cardCreated'),
                    () => {
                      setCardName('');
                      return cards.reload();
                    },
                  )
                }
              >
                {t('grading.cardCreate')}
              </Button>
            </div>
          )}
        </Card>
      )}
    </PageShell>
  );
}
