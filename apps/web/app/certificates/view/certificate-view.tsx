'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import type { Block } from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, TextField } from '@edusaas/ui';
import { CertificateBlocks } from '../../../components/certificate-blocks';
import { ScanQr } from '../../../components/scan-qr';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Certificate {
  id: string;
  kind: 'id_card' | 'bonafide' | 'transfer_certificate';
  serial: string;
  title: string;
  studentId: string;
  blocks: Block[];
  issuedAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
  /** ID cards: the code attendance scan mode reads. */
  scanCode: string | null;
}

/**
 * Print view (ADR 0007 §8): A4 for certificates, CR80 (85.6 × 54 mm) for ID cards.
 * Everything but the document is hidden when printing.
 */
export function CertificateView() {
  use(browser('Certificates belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const cert = useResource<Certificate>(tenant, info && id ? `/v1/certificates/${id}` : null);
  const [reason, setReason] = useState('');
  const [revoking, setRevoking] = useState(false);
  const { error, busy, run } = useAction();

  if (!tenant) return null;
  const c = cert.data;
  const card = c?.kind === 'id_card';
  const revoke = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/certificates/${c!.id}/revoke`, { method: 'POST', body: { reason } }),
      undefined,
      () => {
        setRevoking(false);
        return cert.reload();
      },
    );
  };

  return (
    <main style={{ padding: 24, maxWidth: 960, margin: '0 auto' }}>
      <style>{`
        @page { size: ${card ? '85.6mm 54mm' : 'A4'}; margin: ${card ? '0' : '18mm'}; }
        @media print {
          .no-print { display: none !important; }
          body { background: #fff !important; }
          main { padding: 0 !important; max-width: none !important; }
          .sheet { border: none !important; box-shadow: none !important; margin: 0 !important; }
        }
      `}</style>
      <div className="no-print">
        <p>
          {c && <Link href={`/students/view?id=${c.studentId}`}>{t('cert.backToStudent')}</Link>}
        </p>
        {(tenantError || cert.error || error) && (
          <Alert tone="error">{tenantError ?? cert.error ?? error}</Alert>
        )}
        {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
        {id && !c && !cert.error && <p>{t('common.loading')}</p>}
        {c && (
          <>
            <h1 style={{ fontSize: 22 }}>
              {c.title} · {c.serial}
            </h1>
            <p>{t('cert.issuedOn', { date: new Date(c.issuedAt).toLocaleDateString() })}</p>
            {c.revokedAt && (
              <Alert tone="warning">
                {t('cert.revokedOn', {
                  date: new Date(c.revokedAt).toLocaleDateString(),
                  reason: c.revokeReason ?? '',
                })}
              </Alert>
            )}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
              {!c.revokedAt && <Button onClick={() => window.print()}>{t('cert.print')}</Button>}
              {!c.revokedAt && can('documents.issue') && !revoking && (
                <Button variant="danger" onClick={() => setRevoking(true)}>
                  {t('cert.revoke')}
                </Button>
              )}
            </div>
            {revoking && (
              <form onSubmit={revoke} style={{ marginBottom: 16 }}>
                <TextField
                  label={t('cert.revokeReason')}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  required
                />
                <div style={{ display: 'flex', gap: 12 }}>
                  <Button type="submit" variant="danger" disabled={busy}>
                    {t('cert.revoke')}
                  </Button>
                  <Button variant="secondary" onClick={() => setRevoking(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
      {c && (
        <article
          className="sheet"
          aria-label={c.title}
          style={{
            background: '#fff',
            color: '#111',
            border: '1px solid #ccc',
            position: 'relative',
            ...(card
              ? {
                  width: '85.6mm',
                  height: '54mm',
                  padding: '3mm',
                  fontSize: '7.5pt',
                  overflow: 'hidden',
                  borderRadius: '3mm',
                  boxSizing: 'border-box',
                }
              : {
                  width: '210mm',
                  maxWidth: '100%',
                  minHeight: '297mm',
                  padding: '18mm',
                  boxSizing: 'border-box',
                  fontSize: '12pt',
                }),
          }}
        >
          {c.revokedAt && (
            <div
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: card ? '2mm' : '10mm',
                right: card ? '2mm' : '10mm',
                border: '3px solid #b00020',
                color: '#b00020',
                background: '#fff',
                padding: card ? '0 4px' : '4px 16px',
                fontSize: card ? 12 : 32,
                fontWeight: 700,
                textTransform: 'uppercase',
                transform: 'rotate(-8deg)',
              }}
            >
              {t('cert.revoked')}
            </div>
          )}
          <CertificateBlocks blocks={c.blocks} compact={card} />
          {c.scanCode && (
            <div style={{ position: 'absolute', right: '3mm', bottom: '3mm', lineHeight: 0 }}>
              <ScanQr code={c.scanCode} size={60} />
            </div>
          )}
        </article>
      )}
    </main>
  );
}
