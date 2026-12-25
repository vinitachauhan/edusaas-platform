'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import {
  type Audience,
  AUDIENCES,
  audienceLabel,
  type Channel,
  channelLabel,
  type FileInfo,
  placeFrom,
  placeOptions,
  uploadFor,
  when,
} from '../../lib/comms';
import { useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

export interface Notice {
  id: string;
  kind: 'notice' | 'post';
  branchId: string | null;
  groupId: string | null;
  place: string;
  audience: Audience[];
  title: string | null;
  body: string;
  pinned: boolean;
  channels: Channel[];
  status: string;
  author: string;
  publishedAt: string;
  read: boolean;
  file: FileInfo | null;
  canManage: boolean;
  canHide: boolean;
  recipients?: number;
  readCount?: number | null;
}

interface Preview {
  place: string;
  staff: number;
  students: number;
  parents: number;
  withPhone: number;
  smsCreditsPerMessage: number;
  smsCredits: number;
  whatsappCredits: number;
  balances: { sms: number; whatsapp: number };
  paidChannelsAllowed: boolean;
}

const CHANNELS: Channel[] = ['push', 'email', 'sms', 'whatsapp'];

/** Notices and circulars (ADR 0011 §2): what reaches me, and composing with a preview. */
export function NoticesView() {
  use(browser('Notices belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('notices.view');
  const canPost = !!info && can('notices.post');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const list = useResource<{ unread: number; notices: Notice[] }>(
    tenant,
    allowed ? `/v1/notices${unreadOnly ? '?unread=true' : ''}` : null,
  );
  const { structure } = useStructure(tenant, canPost);
  const [place, setPlace] = useState('');
  const [audience, setAudience] = useState<Audience[]>([]);
  const [channels, setChannels] = useState<Channel[]>(['push']);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [pinned, setPinned] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const payload = () => ({
    ...placeFrom(place),
    audience,
    title,
    body,
    pinned,
    channels: ['in_app', ...channels],
  });
  const toggle = <T,>(list: T[], v: T) =>
    list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
  const check = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () => regionApi<Preview>(tenant, '/v1/notices/preview', { method: 'POST', body: payload() }),
      undefined,
      setPreview,
    );
  };
  const send = () =>
    run(
      async () => {
        const fileId = file ? (await uploadFor(tenant, 'notice', file)).fileId : undefined;
        return regionApi(tenant, '/v1/notices', { method: 'POST', body: { ...payload(), fileId } });
      },
      t('notices.sent'),
      async () => {
        setPreview(null);
        setTitle('');
        setBody('');
        setFile(null);
        await list.reload();
      },
    );

  return (
    <PageShell title={t('notices.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('notices.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {canPost && (
        <Card title={t('notices.compose')}>
          <form onSubmit={check}>
            <SelectField
              label={t('comms.place')}
              value={place}
              onChange={(e) => setPlace(e.target.value)}
              options={placeOptions(structure)}
            />
            <fieldset style={{ border: 0, padding: 0, marginBottom: 16 }}>
              <legend style={{ fontWeight: 600 }}>{t('comms.audience')}</legend>
              <p style={{ margin: '4px 0', fontSize: 14 }}>{t('comms.audienceHint')}</p>
              {AUDIENCES.map((a) => (
                <label
                  key={a}
                  style={{
                    marginRight: 16,
                    display: 'inline-flex',
                    gap: 6,
                    minHeight: 44,
                    alignItems: 'center',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={audience.includes(a)}
                    onChange={() => setAudience(toggle(audience, a))}
                  />
                  {audienceLabel(a)}
                </label>
              ))}
            </fieldset>
            <TextField
              label={t('notices.titleField')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
            />
            <TextAreaField
              label={t('notices.body')}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              required
              maxLength={5000}
              rows={6}
            />
            <fieldset style={{ border: 0, padding: 0, marginBottom: 16 }}>
              <legend style={{ fontWeight: 600 }}>{t('comms.channels')}</legend>
              <p style={{ margin: '4px 0', fontSize: 14 }}>{t('comms.channelsHint')}</p>
              {CHANNELS.map((c) => (
                <label
                  key={c}
                  style={{
                    marginRight: 16,
                    display: 'inline-flex',
                    gap: 6,
                    minHeight: 44,
                    alignItems: 'center',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={channels.includes(c)}
                    onChange={() => setChannels(toggle(channels, c))}
                  />
                  {channelLabel(c)}
                </label>
              ))}
            </fieldset>
            <label
              style={{
                display: 'inline-flex',
                gap: 6,
                minHeight: 44,
                alignItems: 'center',
                marginBottom: 16,
              }}
            >
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
              />
              {t('notices.pin')}
            </label>
            <div style={{ marginBottom: 16 }}>
              <label style={{ fontWeight: 600, display: 'block' }}>
                {t('comms.attach')}
                <input
                  type="file"
                  accept="application/pdf,image/png,image/jpeg,image/webp"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  style={{ display: 'block', marginTop: 4 }}
                />
              </label>
            </div>
            <Button type="submit" variant="secondary" disabled={busy}>
              {t('notices.preview')}
            </Button>
          </form>
          {preview && (
            <section aria-labelledby="notice-preview" style={{ marginTop: 16 }}>
              <h3 id="notice-preview" style={{ fontSize: 17 }}>
                {t('notices.previewFor', { place: preview.place })}
              </h3>
              <p>
                {t('notices.reach', {
                  staff: preview.staff,
                  students: preview.students,
                  parents: preview.parents,
                })}
              </p>
              {(channels.includes('sms') || channels.includes('whatsapp')) &&
                (preview.paidChannelsAllowed ? (
                  <p>
                    {channels.includes('sms') &&
                      t('notices.smsCost', {
                        phones: preview.withPhone,
                        credits: preview.smsCredits,
                        per: preview.smsCreditsPerMessage,
                        balance: preview.balances.sms,
                      })}{' '}
                    {channels.includes('whatsapp') &&
                      t('notices.waCost', {
                        credits: preview.whatsappCredits,
                        balance: preview.balances.whatsapp,
                      })}
                  </p>
                ) : (
                  <Alert tone="warning">{t('notices.paidNotAllowed')}</Alert>
                ))}
              <Button disabled={busy} onClick={() => void send()}>
                {t('notices.send')}
              </Button>
            </section>
          )}
        </Card>
      )}

      {allowed && (
        <>
          <label style={{ display: 'inline-flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(e) => setUnreadOnly(e.target.checked)}
            />
            {t('notices.unreadOnly')}
          </label>
          {list.data && (
            <p aria-live="polite">{t('notices.unread', { count: list.data.unread })}</p>
          )}
          {list.data && !list.data.notices.length && <p>{t('notices.none')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {list.data?.notices.map((n) => (
              <li
                key={n.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                {!n.read && <strong>{t('notes.new')} </strong>}
                {n.pinned && <span>{t('notices.pinned')} · </span>}
                <Link href={`/notices/view?id=${n.id}`}>{n.title ?? n.body.slice(0, 80)}</Link>
                <br />
                <small>
                  {n.place} · {n.author} · {when(n.publishedAt)}
                  {n.status !== 'published' && ` · ${t('notices.withdrawn')}`}
                </small>
              </li>
            ))}
          </ul>
          {can('notices.view') && (
            <p>
              <Link href="/notices/feed">{t('feed.title')}</Link>
            </p>
          )}
        </>
      )}
    </PageShell>
  );
}
