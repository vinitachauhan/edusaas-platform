'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { when } from '../../lib/comms';
import {
  type Lesson,
  type LiveSession,
  type LiveSettings,
  type QualitySummary,
  type RecordingRow,
  type StorageReport,
  sizeOf,
} from '../../lib/live';
import { useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

const ms = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${v} ms`);

/** Live classes (ADR 0012): today's lessons, recordings and, for managers, storage and quality. */
export function LiveView() {
  use(browser('Live classes belong to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const joins = !!info && can('live_classes.join') && hasModule('live_classes');
  const watches = !!info && can('recordings.view') && hasModule('live_classes');
  const manages = !!info && can('live_classes.manage') && hasModule('live_classes');
  const today = useResource<{ date: string; lessons: Lesson[] }>(
    tenant,
    joins ? '/v1/live/today' : null,
  );
  const recordings = useResource<{ recordings: RecordingRow[] }>(
    tenant,
    watches ? '/v1/live/recordings' : null,
  );
  const storage = useResource<StorageReport>(tenant, manages ? '/v1/live/storage' : null);
  const quality = useResource<QualitySummary>(tenant, manages ? '/v1/live/quality?days=30' : null);
  const hostsAny = !!today.data?.lessons.some((l) => l.canHost);
  const settings = useResource<LiveSettings>(
    tenant,
    hostsAny || manages ? '/v1/live/settings' : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const start = (slotId: string, record: boolean) =>
    void run(
      () =>
        regionApi<LiveSession>(tenant, '/v1/live/sessions', {
          method: 'POST',
          body: { slotId, record },
        }),
      undefined,
      (s) => router.push(`/live/room?id=${s.id}`),
    );

  const stateLabel = (r: RecordingRow) => t(`live.state.${r.state}` as 'live.state.ready');

  return (
    <PageShell title={t('live.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('live.title')}</h1>
      {(tenantError || today.error || recordings.error) && (
        <Alert tone="error">{tenantError ?? today.error ?? recordings.error}</Alert>
      )}
      {info && !joins && !watches && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {joins && (
        <Card title={t('live.today')}>
          {today.data && !today.data.lessons.length && <p>{t('live.noLessons')}</p>}
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {today.data?.lessons.map((l) => (
              <LessonRow
                key={`${l.slotId}:${settings.data ? 1 : 0}`}
                lesson={l}
                recordDefault={settings.data?.recordByDefault ?? true}
                busy={busy}
                onStart={start}
              />
            ))}
          </ul>
        </Card>
      )}

      {watches && (
        <Card title={t('live.recordings')}>
          {recordings.data && !recordings.data.recordings.length && <p>{t('live.noRecordings')}</p>}
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {recordings.data?.recordings.map((r) => (
              <li
                key={r.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <Link href={`/live/watch?id=${r.id}`} style={{ fontWeight: 600 }}>
                  {r.subjectName ?? t('live.class')} · {r.groupName}
                </Link>
                <br />
                <small>
                  {when(r.startedAt)} · {stateLabel(r)}
                  {r.daysLeft !== null && ` · ${t('live.daysLeft', { days: r.daysLeft })}`}
                </small>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {manages && storage.data && <StorageCard report={storage.data} />}
      {manages && quality.data && <QualityCard q={quality.data} />}
      {settings.error && manages && <Alert tone="error">{settings.error}</Alert>}
      {settings.data?.canManage && <SettingsForm initial={settings.data} />}
    </PageShell>
  );
}

function LessonRow({
  lesson: l,
  recordDefault,
  busy,
  onStart,
}: {
  lesson: Lesson;
  recordDefault: boolean;
  busy: boolean;
  onStart: (slotId: string, record: boolean) => void;
}) {
  const [record, setRecord] = useState(recordDefault);
  const s = l.session;
  return (
    <li style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}>
      <strong>
        {l.startsAt}–{l.endsAt} · {l.subjectName}
      </strong>{' '}
      · {l.groupName} · {l.periodName}
      <div
        style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}
      >
        {s?.status === 'live' && (
          <Link href={`/live/room?id=${s.id}`} style={{ fontWeight: 600 }}>
            {t('live.join')}
          </Link>
        )}
        {s?.status === 'ended' && <span>{t('live.ended')}</span>}
        {l.canHost && s?.status !== 'live' && (
          <>
            <label style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={record}
                onChange={(e) => setRecord(e.target.checked)}
              />
              {t('live.record')}
            </label>
            <Button disabled={busy} onClick={() => onStart(l.slotId, record)}>
              {s ? t('live.restart') : t('live.start')}
            </Button>
          </>
        )}
        {!s && !l.canHost && <span>{t('live.notStarted')}</span>}
      </div>
    </li>
  );
}

function StorageCard({ report: r }: { report: StorageReport }) {
  const h = r.perLectureHour;
  const kinds = ['board', 'camera', 'audio', 'data', 'total'] as const;
  return (
    <Card title={t('live.storage')}>
      <p>
        {t('live.storageUsed', {
          used: sizeOf(r.usedBytes),
          quota: r.quotaBytes === null ? t('live.unlimited') : sizeOf(r.quotaBytes),
        })}
      </p>
      <p>
        {t('live.storageMedia', {
          raw: sizeOf(r.media.rawBytes),
          encoded: sizeOf(r.media.encodedBytes),
        })}
      </p>
      <table style={{ borderCollapse: 'collapse', width: '100%' }}>
        <caption style={{ textAlign: 'left', fontWeight: 600, paddingBottom: 8 }}>
          {t('live.perHour', { hours: h.hours.toFixed(1) })}
        </caption>
        <thead>
          <tr>
            <th scope="col" style={{ textAlign: 'left' }}>
              {t('live.track')}
            </th>
            <th scope="col" style={{ textAlign: 'right' }}>
              {t('live.measured')}
            </th>
            <th scope="col" style={{ textAlign: 'right' }}>
              {t('live.target')}
            </th>
          </tr>
        </thead>
        <tbody>
          {kinds.map((k) => (
            <tr key={k} style={{ borderTop: '1px solid var(--eds-color-border)' }}>
              <th scope="row" style={{ textAlign: 'left', fontWeight: k === 'total' ? 700 : 400 }}>
                {t(`live.kind.${k}` as 'live.kind.board')}
              </th>
              <td style={{ textAlign: 'right' }}>{sizeOf(h.perHour[k])}</td>
              <td style={{ textAlign: 'right' }}>{sizeOf(h.target[k])}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        {h.withinTarget === null
          ? t('live.noMeasure')
          : h.withinTarget
            ? t('live.withinTarget')
            : t('live.overTarget')}
      </p>
    </Card>
  );
}

function QualityCard({ q }: { q: QualitySummary }) {
  return (
    <Card title={t('live.quality', { days: q.days ?? 30 })}>
      <ul>
        <li>{t('live.qClasses', { classes: q.classes ?? 0, samples: q.samples })}</li>
        <li>
          {t('live.qJoin', {
            p50: ms(q.joinMsP50),
            p95: ms(q.joinMsP95),
            target: ms(q.joinTargetMs),
          })}{' '}
          {q.joinWithinTarget === false && <strong>{t('live.qJoinSlow')}</strong>}
        </li>
        <li>
          {t('live.qLoss', {
            avg: q.packetLossAvg === null ? '–' : `${q.packetLossAvg.toFixed(1)}%`,
            p95: q.packetLossP95 === null ? '–' : `${q.packetLossP95}%`,
          })}
        </li>
        <li>
          {t('live.qBitrate', {
            kbps: q.bitrateKbpsAvg === null ? '–' : Math.round(q.bitrateKbpsAvg),
            rtt: ms(q.rttMsP95),
          })}
        </li>
      </ul>
    </Card>
  );
}

function SettingsForm({ initial }: { initial: LiveSettings }) {
  const { tenant } = useTenant();
  const [v, setV] = useState(initial);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const save = (e: FormEvent) => {
    e.preventDefault();
    const { canManage, ...body } = v;
    void canManage;
    void run(
      () => regionApi(tenant, '/v1/live/settings', { method: 'PUT', body }),
      t('live.settingsSaved'),
    );
  };
  const num = (k: 'minPresencePercent' | 'lateAfterMinutes' | 'audioKbps') => (s: string) =>
    setV({ ...v, [k]: Number(s) });
  return (
    <Card title={t('live.settings')}>
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={save}>
        <label style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={v.recordByDefault}
            onChange={(e) => setV({ ...v, recordByDefault: e.target.checked })}
          />
          {t('live.recordByDefault')}
        </label>
        <label style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={v.autoAttendance}
            onChange={(e) => setV({ ...v, autoAttendance: e.target.checked })}
          />
          {t('live.autoAttendance')}
        </label>
        <TextField
          label={t('live.minPresence')}
          type="number"
          min={10}
          max={100}
          value={String(v.minPresencePercent)}
          onChange={(e) => num('minPresencePercent')(e.target.value)}
        />
        <TextField
          label={t('live.lateAfter')}
          type="number"
          min={0}
          max={120}
          value={String(v.lateAfterMinutes)}
          onChange={(e) => num('lateAfterMinutes')(e.target.value)}
        />
        <TextField
          label={t('live.audioKbps')}
          hint={t('live.audioKbpsHint')}
          type="number"
          min={32}
          max={48}
          value={String(v.audioKbps)}
          onChange={(e) => num('audioKbps')(e.target.value)}
        />
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
      </form>
    </Card>
  );
}
